use crate::backup::{JobExit, JobLog, StartedJob};
use crate::state::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MappingEntry {
    pub file_index: usize,
    pub column: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportCsvRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub schema: Option<String>,
    pub table: String,
    pub file_path: String,
    /// Exactly 1 char, default ","
    pub delimiter: String,
    pub has_header: bool,
    pub mapping: Vec<MappingEntry>,
}

const BATCH: usize = 500;

// ---- cancel flags (mirrors backup::sqlite_cancels) ----

static IMPORT_CANCELS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn import_cancels() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    IMPORT_CANCELS.get_or_init(Default::default)
}

pub(crate) fn try_cancel_import(job_id: &str) -> bool {
    let m = import_cancels().lock().unwrap();
    match m.get(job_id) {
        Some(flag) => {
            flag.store(true, Ordering::SeqCst);
            true
        }
        None => false,
    }
}

// ---- core import ----

fn table_ref(req: &ImportCsvRequest, d: Dialect) -> Result<String, String> {
    if req.table.is_empty() {
        return Err("Table name is required".into());
    }
    if req.mapping.is_empty() {
        return Err("Column mapping is required".into());
    }
    if req.delimiter.len() != 1 {
        return Err("Delimiter must be exactly 1 character".into());
    }
    let schema_part = match (d, req.schema.as_deref().filter(|s| !s.is_empty())) {
        (Dialect::Postgres, Some(s)) => format!("{}.", quote_ident(s, d)),
        (Dialect::MySql, _) => match req.database.as_deref().filter(|x| !x.is_empty()) {
            Some(db) => format!("{}.", quote_ident(db, d)),
            None => String::new(),
        },
        _ => String::new(),
    };
    Ok(format!("{schema_part}{}", quote_ident(&req.table, d)))
}

/// Map one CSV record to bound values via the column mapping.
fn map_record(req: &ImportCsvRequest, row_no: u64, rec: &csv::StringRecord) -> Result<Vec<String>, String> {
    let mut vals = Vec::with_capacity(req.mapping.len());
    for m in &req.mapping {
        let v = rec
            .get(m.file_index)
            .ok_or_else(|| format!("row {row_no}: missing field {}", m.file_index))?;
        vals.push(v.to_string());
    }
    Ok(vals)
}

/// Read ONLY the first CSV record (streaming — never loads the whole file)
/// and return its fields as column names for the mapping UI.
/// `has_header=false` → no names to peek, returns empty.
pub fn peek_csv(file_path: &str, delimiter: &str, has_header: bool) -> Result<Vec<String>, String> {
    if !has_header {
        return Ok(Vec::new());
    }
    if delimiter.len() != 1 {
        return Err("Delimiter must be exactly 1 character".into());
    }
    let file = std::fs::File::open(file_path).map_err(|e| format!("open {file_path}: {e}"))?;
    let mut rdr = csv::ReaderBuilder::new()
        .has_headers(false)
        .delimiter(delimiter.as_bytes()[0])
        .from_reader(file);
    match rdr.records().next() {
        Some(Ok(rec)) => Ok(rec.iter().map(|s| s.to_string()).collect()),
        Some(Err(e)) => Err(format!("peek {file_path}: {e}")),
        None => Ok(Vec::new()),
    }
}

/// Run the import to completion: one transaction, commit on success,
/// rollback (drop) on any error or cancel. Returns rows inserted.
#[cfg(test)]
pub(crate) async fn run_import(
    pool: &DbPool,
    req: &ImportCsvRequest,
    cancel: &Arc<AtomicBool>,
) -> Result<u64, String> {
    run_import_inner(pool, req, cancel, |_| {}).await
}

pub(crate) async fn run_import_inner(
    pool: &DbPool,
    req: &ImportCsvRequest,
    cancel: &Arc<AtomicBool>,
    mut on_batch: impl FnMut(u64),
) -> Result<u64, String> {
    let d = pool.dialect();
    let table_ref = table_ref(req, d)?;

    // Macro (not a generic fn) because sqlx's QueryBuilder::execute cannot be
    // called through generic Database bounds — region inference fails on the
    // builder borrow; expanding per engine keeps the types concrete.
    macro_rules! import_via {
        ($pool:expr) => {{
            let file = std::fs::File::open(&req.file_path)
                .map_err(|e| format!("open {}: {e}", req.file_path))?;
            let mut rdr = csv::ReaderBuilder::new()
                .has_headers(false)
                .delimiter(req.delimiter.as_bytes()[0])
                .from_reader(file);
            let cols: Vec<String> = req
                .mapping
                .iter()
                .map(|m| quote_ident(&m.column, d))
                .collect();

            let mut tx = $pool.begin().await.map_err(|e| e.to_string())?;

            let mut recs = rdr.records();
            let mut row_no: u64 = 0;
            if req.has_header {
                row_no = 1;
                if let Some(Err(e)) = recs.next() {
                    return Err(format!("row {row_no}: {e}"));
                }
            }

            let mut total: u64 = 0;
            let mut batch: Vec<Vec<String>> = Vec::new();
            let mut batch_start: u64 = 0;
            'outer: loop {
                while batch.len() < BATCH {
                    match recs.next() {
                        Some(Ok(rec)) => {
                            row_no += 1;
                            if batch.is_empty() {
                                batch_start = row_no;
                            }
                            batch.push(map_record(req, row_no, &rec)?);
                        }
                        Some(Err(e)) => return Err(format!("row {}: {e}", row_no + 1)),
                        None => {
                            if batch.is_empty() {
                                break 'outer;
                            }
                            break; // flush the partial batch below
                        }
                    }
                }
                let mut qb = sqlx::QueryBuilder::new(format!(
                    "INSERT INTO {table_ref} ({}) ",
                    cols.join(", ")
                ));
                qb.push_values(batch.iter(), |mut row, vals| {
                    for v in vals {
                        row.push_bind(v.clone());
                    }
                });
                qb.build()
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| {
                        // A batch SQL failure blames the rows in it; single-row
                        // batches get the exact pinned `row {n}` format.
                        if batch_start == row_no {
                            format!("row {row_no}: {e}")
                        } else {
                            format!("rows {batch_start}-{row_no}: {e}")
                        }
                    })?;
                total += batch.len() as u64;
                batch.clear();
                on_batch(total);
                if cancel.load(Ordering::SeqCst) {
                    return Err("cancelled".into());
                }
            }
            tx.commit().await.map_err(|e| e.to_string())?;
            Ok(total)
        }};
    }
    match pool {
        DbPool::Postgres(p) => import_via!(p),
        DbPool::MySql(p) => import_via!(p),
        DbPool::Sqlite(p) => import_via!(p),
    }
}

// ---- job command ----

pub async fn start_import_csv<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: SharedState,
    req: ImportCsvRequest,
) -> Result<StartedJob, String> {
    let pool = {
        let mgr = state.manager.read().await;
        match mgr.pools.get(&req.connection_id) {
            Some(DbPool::Postgres(p)) => DbPool::Postgres(p.clone()),
            Some(DbPool::MySql(p)) => DbPool::MySql(p.clone()),
            Some(DbPool::Sqlite(p)) => DbPool::Sqlite(p.clone()),
            None => return Err(format!("Not connected: {}", req.connection_id)),
        }
    };

    let job_id = uuid::Uuid::new_v4().to_string();
    let cancel = Arc::new(AtomicBool::new(false));
    import_cancels().lock().unwrap().insert(job_id.clone(), cancel.clone());

    let file = req.file_path.clone();
    let db = req
        .database
        .clone()
        .or_else(|| req.schema.clone())
        .unwrap_or_default();
    let table = req.table.clone();
    let preview = format!("import CSV {file} -> {db}.{table}");

    let jid = job_id.clone();
    let app2 = app.clone();
    let req2 = req.clone();
    tokio::spawn(async move {
        let _ = app2.emit(
            "job-log",
            JobLog {
                job_id: jid.clone(),
                stream: "system".into(),
                line: format!("Starting CSV import: {file} -> {table}"),
            },
        );
        let app3 = app2.clone();
        let jid3 = jid.clone();
        let result = run_import_inner(&pool, &req2, &cancel, move |count| {
            let _ = app3.emit(
                "job-log",
                JobLog {
                    job_id: jid3.clone(),
                    stream: "system".into(),
                    line: format!("imported {count} rows"),
                },
            );
        })
        .await;
        import_cancels().lock().unwrap().remove(&jid);
        let (success, msg) = match &result {
            Ok(n) => (true, format!("CSV import completed: {n} rows")),
            Err(e) if e == "cancelled" => (false, "CSV import cancelled".into()),
            Err(e) => (false, format!("CSV import failed: {e}")),
        };
        let _ = app2.emit(
            "job-log",
            JobLog {
                job_id: jid.clone(),
                stream: "system".into(),
                line: msg,
            },
        );
        let _ = app2.emit(
            "job-exit",
            JobExit {
                job_id: jid,
                code: if success { Some(0) } else { Some(1) },
                success,
            },
        );
    });

    Ok(StartedJob { job_id, preview })
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn mem_sqlite() -> DbPool {
        let p = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        // CHECK: sqlite's TEXT affinity would otherwise accept 'bad' for INTEGER
        sqlx::query("CREATE TABLE t (id INTEGER CHECK(typeof(id)='integer'), name TEXT)")
            .execute(&p).await.unwrap();
        DbPool::Sqlite(p)
    }

    fn req(path: &str) -> ImportCsvRequest {
        ImportCsvRequest {
            connection_id: "c".into(), database: None, schema: None,
            table: "t".into(), file_path: path.into(),
            delimiter: ",".into(), has_header: true,
            mapping: vec![
                MappingEntry { file_index: 0, column: "id".into() },
                MappingEntry { file_index: 1, column: "name".into() },
            ],
        }
    }

    fn temp_csv(content: &str) -> String {
        let path = std::env::temp_dir().join(format!("ymdb_import_{}.csv", uuid::Uuid::new_v4()));
        std::fs::write(&path, content).unwrap();
        path.display().to_string()
    }

    #[test]
    fn peek_csv_returns_first_record_fields() {
        let path = temp_csv("id,name\n1,alice\n2,bob\n");
        assert_eq!(peek_csv(&path, ",", true).unwrap(), vec!["id", "name"]);
        // No header → nothing to peek
        assert!(peek_csv(&path, ",", false).unwrap().is_empty());
        // Missing file → Err
        let missing = std::env::temp_dir().join("ymdb_peek_missing.csv");
        let _ = std::fs::remove_file(&missing);
        assert!(peek_csv(&missing.display().to_string(), ",", true).is_err());
    }

    #[tokio::test]
    async fn import_csv_inserts_mapped_rows() {
        let pool = mem_sqlite().await;
        let f = temp_csv("id,name\n1,alice\n2,bob\n");
        run_import(&pool, &req(&f), &std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)))
            .await.unwrap();
        let row = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM t")
            .fetch_one(match &pool { DbPool::Sqlite(p) => p, _ => unreachable!() })
            .await.unwrap();
        assert_eq!(row, 2);
    }

    #[tokio::test]
    async fn import_csv_rolls_back_on_bad_row() {
        let pool = mem_sqlite().await;
        // row 3 violates NOT NULL target? use unparseable via extra mapped column mismatch:
        // simplest deterministic failure: SQL type error — insert text into INTEGER id
        let f = temp_csv("id,name\n1,alice\nbad,bob\n");
        let err = run_import(&pool, &req(&f), &std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)))
            .await;
        assert!(err.is_err(), "expected failure on row 3");
        let row = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM t")
            .fetch_one(match &pool { DbPool::Sqlite(p) => p, _ => unreachable!() })
            .await.unwrap();
        assert_eq!(row, 0, "transaction must roll back all rows");
    }
}
