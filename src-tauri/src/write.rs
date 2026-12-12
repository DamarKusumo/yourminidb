//! Row write operations (insert/update/delete) — SQL preview + transactional apply.

use crate::state::{quote_ident, DbPool, Dialect};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RowOp {
    Insert {
        values: serde_json::Map<String, serde_json::Value>,
    },
    Update {
        #[serde(rename = "where")]
        where_: serde_json::Map<String, serde_json::Value>,
        set: serde_json::Map<String, serde_json::Value>,
    },
    Delete {
        #[serde(rename = "where")]
        where_: serde_json::Map<String, serde_json::Value>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteRowsRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub schema: Option<String>,
    pub table: String,
    pub dry_run: bool,
    pub ops: Vec<RowOp>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteRowsResult {
    pub sql: Vec<String>,
    pub rows_affected: Vec<u64>,
    pub warnings: Vec<String>,
}

pub fn table_ref(
    database: Option<&str>,
    schema: Option<&str>,
    table: &str,
    d: Dialect,
) -> Result<String, String> {
    if table.is_empty() {
        return Err("Table name is required".into());
    }
    let schema_part = match (d, schema.filter(|s| !s.is_empty())) {
        (Dialect::Postgres, Some(s)) => format!("{}.", quote_ident(s, d)),
        (Dialect::MySql, _) => match database.filter(|x| !x.is_empty()) {
            Some(db) => format!("{}.", quote_ident(db, d)),
            None => String::new(),
        },
        _ => String::new(),
    };
    Ok(format!("{schema_part}{}", quote_ident(table, d)))
}

/// Render a JSON value as a SQL literal for the preview text.
fn lit(v: &serde_json::Value, d: Dialect) -> String {
    match v {
        serde_json::Value::Null => "NULL".into(),
        serde_json::Value::Bool(b) => match d {
            Dialect::MySql => if *b { "1" } else { "0" }.into(),
            _ => b.to_string(),
        },
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::String(s) => {
            let esc = match d {
                Dialect::MySql => s.replace('\\', "\\\\").replace('\'', "\\'"),
                _ => s.replace('\'', "''"),
            };
            format!("'{esc}'")
        }
        // json/bytes cells never reach the write path (gated); fall back safely.
        other => lit(&serde_json::Value::String(other.to_string()), d),
    }
}

/// WHERE fragment with literal values (preview only; apply builds its own binds).
fn preview_where(
    cols: &serde_json::Map<String, serde_json::Value>,
    d: Dialect,
) -> Result<String, String> {
    if cols.is_empty() {
        return Err("WHERE clause is required".into());
    }
    let parts: Vec<String> = cols
        .iter()
        .map(|(c, v)| {
            if v.is_null() {
                format!("{} IS NULL", quote_ident(c, d))
            } else {
                format!("{} = {}", quote_ident(c, d), lit(v, d))
            }
        })
        .collect();
    Ok(parts.join(" AND "))
}

/// Build the preview SQL statements (one per op). Also validates op shapes.
pub fn preview_sql(d: Dialect, table_ref: &str, ops: &[RowOp]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for op in ops {
        out.push(match op {
            RowOp::Insert { values } => {
                if values.is_empty() {
                    return Err("INSERT requires at least one value".into());
                }
                let cols: Vec<String> = values.keys().map(|c| quote_ident(c, d)).collect();
                let lits: Vec<String> = values.values().map(|v| lit(v, d)).collect();
                format!(
                    "INSERT INTO {table_ref} ({}) VALUES ({})",
                    cols.join(", "),
                    lits.join(", ")
                )
            }
            RowOp::Update { where_, set } => {
                if set.is_empty() {
                    return Err("UPDATE requires at least one SET column".into());
                }
                let sets: Vec<String> = set
                    .iter()
                    .map(|(c, v)| format!("{} = {}", quote_ident(c, d), lit(v, d)))
                    .collect();
                let w = preview_where(where_, d)?;
                format!("UPDATE {table_ref} SET {} WHERE {}", sets.join(", "), w)
            }
            RowOp::Delete { where_ } => {
                let w = preview_where(where_, d)?;
                format!("DELETE FROM {table_ref} WHERE {w}")
            }
        });
    }
    Ok(out)
}

/// PG-only cast suffix for a column type when the bound value arrives as text
/// (uuid/timestamptz/json/… have no `= text` operator and reject text assignment).
fn pg_cast(data_type: &str) -> &'static str {
    match data_type.to_ascii_lowercase().as_str() {
        "uuid" => "::uuid",
        "json" => "::json",
        "jsonb" => "::jsonb",
        "date" => "::date",
        "timestamp without time zone" => "::timestamp",
        "timestamp with time zone" => "::timestamptz",
        "time without time zone" => "::time",
        "time with time zone" => "::timetz",
        "interval" => "::interval",
        "bytea" => "::bytea",
        _ => "",
    }
}

fn cast_for(pg: bool, dtypes: &HashMap<String, String>, col: &str) -> &'static str {
    if !pg {
        return "";
    }
    dtypes.get(col).map(|d| pg_cast(d)).unwrap_or("")
}

/// Typed bind: native types per JSON kind; bool → 0/1 integer on MySQL
/// (strict mode rejects the string 'true'; spec Decisions §4).
/// `$cast` is appended after string/NULL binds (PG column-type casts).
macro_rules! bind_val {
    ($args:expr, $v:expr, $to_bool:expr, $cast:expr) => {
        match $v {
            serde_json::Value::Null => {
                $args.push_bind(Option::<String>::None);
                let c: &str = $cast;
                if !c.is_empty() {
                    $args.push(c);
                }
            }
            serde_json::Value::Bool(b) => {
                $args.push_bind(($to_bool)(*b));
            }
            serde_json::Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    $args.push_bind(i);
                } else if let Some(u) = n.as_u64() {
                    $args.push_bind(u.min(i64::MAX as u64) as i64);
                } else {
                    $args.push_bind(n.as_f64().unwrap_or(0.0));
                }
            }
            serde_json::Value::String(s) => {
                $args.push_bind(s.clone());
                let c: &str = $cast;
                if !c.is_empty() {
                    $args.push(c);
                }
            }
            other => {
                $args.push_bind(other.to_string());
                let c: &str = $cast;
                if !c.is_empty() {
                    $args.push(c);
                }
            }
        }
    };
}

/// Apply ops in ONE transaction: commit all, or roll back all (spec).
/// `dry_run` never reaches here — `write_rows` returns after preview.
pub async fn write_rows(pool: &DbPool, req: &WriteRowsRequest) -> Result<WriteRowsResult, String> {
    let d = pool.dialect();
    let tr = table_ref(
        req.database.as_deref(),
        req.schema.as_deref(),
        &req.table,
        d,
    )?;
    let sql = preview_sql(d, &tr, &req.ops)?;
    if req.dry_run {
        return Ok(WriteRowsResult {
            sql,
            rows_affected: vec![],
            warnings: vec![],
        });
    }

    // Column types only matter for PG casts; other dialects bind text natively.
    let dtypes: HashMap<String, String> = if matches!(pool, DbPool::Postgres(_)) {
        crate::db::get_table_metadata(
            pool,
            req.database.as_deref(),
            req.schema.as_deref(),
            &req.table,
        )
        .await?
        .into_iter()
        .map(|c| (c.name, c.data_type))
        .collect()
    } else {
        HashMap::new()
    };

    // Macro (not a generic fn) because sqlx QueryBuilder needs concrete DB
    // types — same constraint documented on import_via! in import.rs.
    macro_rules! apply_via {
        ($p:expr, $to_bool:expr, $pg_casts:expr) => {{
            let mut tx = $p.begin().await.map_err(|e| e.to_string())?;
            let mut rows_affected: Vec<u64> = Vec::new();
            for (i, op) in req.ops.iter().enumerate() {
                let exec = match op {
                    RowOp::Insert { values } => {
                        let col_list: String = values
                            .keys()
                            .map(|c| quote_ident(c, d))
                            .collect::<Vec<_>>()
                            .join(", ");
                        // Hand-rolled single row: push_values can't append a
                        // per-column cast after each bind.
                        let mut qb = sqlx::QueryBuilder::new(format!(
                            "INSERT INTO {tr} ({col_list}) VALUES ("
                        ));
                        for (j, (c, v)) in values.iter().enumerate() {
                            if j > 0 {
                                qb.push(", ");
                            }
                            bind_val!(qb, v, $to_bool, cast_for($pg_casts, &dtypes, c));
                        }
                        qb.push(")");
                        qb.build().execute(&mut *tx).await
                    }
                    RowOp::Update { where_, set } => {
                        // Locals declared before qb: QueryBuilder::push borrows
                        // &'a str until build(), so fragments must outlive qb.
                        let set_pref: Vec<String> = set
                            .keys()
                            .map(|c| format!("{} = ", quote_ident(c, d)))
                            .collect();
                        let w_null: Vec<String> = where_
                            .keys()
                            .map(|c| format!("{} IS NULL", quote_ident(c, d)))
                            .collect();
                        let w_eq: Vec<String> = where_
                            .keys()
                            .map(|c| format!("{} = ", quote_ident(c, d)))
                            .collect();
                        let mut qb = sqlx::QueryBuilder::new(format!("UPDATE {tr} SET "));
                        for (j, (c, v)) in set.iter().enumerate() {
                            if j > 0 {
                                qb.push(", ");
                            }
                            qb.push(set_pref[j].as_str());
                            bind_val!(qb, v, $to_bool, cast_for($pg_casts, &dtypes, c));
                        }
                        qb.push(" WHERE ");
                        for (j, (c, v)) in where_.iter().enumerate() {
                            if j > 0 {
                                qb.push(" AND ");
                            }
                            if v.is_null() {
                                qb.push(w_null[j].as_str());
                            } else {
                                qb.push(w_eq[j].as_str());
                                bind_val!(qb, v, $to_bool, cast_for($pg_casts, &dtypes, c));
                            }
                        }
                        qb.build().execute(&mut *tx).await
                    }
                    RowOp::Delete { where_ } => {
                        let w_null: Vec<String> = where_
                            .keys()
                            .map(|c| format!("{} IS NULL", quote_ident(c, d)))
                            .collect();
                        let w_eq: Vec<String> = where_
                            .keys()
                            .map(|c| format!("{} = ", quote_ident(c, d)))
                            .collect();
                        let mut qb = sqlx::QueryBuilder::new(format!("DELETE FROM {tr} WHERE "));
                        for (j, (c, v)) in where_.iter().enumerate() {
                            if j > 0 {
                                qb.push(" AND ");
                            }
                            if v.is_null() {
                                qb.push(w_null[j].as_str());
                            } else {
                                qb.push(w_eq[j].as_str());
                                bind_val!(qb, v, $to_bool, cast_for($pg_casts, &dtypes, c));
                            }
                        }
                        qb.build().execute(&mut *tx).await
                    }
                };
                let res = exec.map_err(|e| format!("op {}: {e}", i + 1))?;
                rows_affected.push(res.rows_affected());
            }
            let mut warnings = Vec::new();
            for (i, (op, ra)) in req.ops.iter().zip(rows_affected.iter()).enumerate() {
                if matches!(op, RowOp::Update { .. } | RowOp::Delete { .. }) {
                    if *ra == 0 {
                        warnings.push(format!(
                            "op {}: no rows matched (row modified or deleted elsewhere?)",
                            i + 1
                        ));
                    } else if *ra > 1 {
                        warnings.push(format!(
                            "op {}: {ra} rows affected — table may contain duplicates",
                            i + 1
                        ));
                    }
                }
            }
            tx.commit().await.map_err(|e| e.to_string())?;
            Ok(WriteRowsResult {
                sql,
                rows_affected,
                warnings,
            })
        }};
    }
    match pool {
        DbPool::Postgres(p) => apply_via!(p, |b: bool| b, true),
        DbPool::MySql(p) => apply_via!(p, |b: bool| if b { 1u8} else { 0u8 }, false),
        DbPool::Sqlite(p) => apply_via!(p, |b: bool| b, false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{DbPool, Dialect};

    fn m(pairs: Vec<(&str, serde_json::Value)>) -> serde_json::Map<String, serde_json::Value> {
        pairs.into_iter().map(|(k, v)| (k.into(), v)).collect()
    }

    #[test]
    fn preview_insert_pg_escapes_quote() {
        let ops = vec![RowOp::Insert { values: m(vec![("name", serde_json::json!("O'Brien"))]) }];
        let sql = preview_sql(Dialect::Postgres, r#""public"."t""#, &ops).unwrap();
        assert_eq!(sql, vec![r#"INSERT INTO "public"."t" ("name") VALUES ('O''Brien')"#]);
    }

    #[test]
    fn preview_mysql_escapes_backslash_and_quote() {
        let ops = vec![RowOp::Insert { values: m(vec![("name", serde_json::json!("a\\b'c"))]) }];
        let sql = preview_sql(Dialect::MySql, "`db`.`t`", &ops).unwrap();
        assert_eq!(sql, vec![r#"INSERT INTO `db`.`t` (`name`) VALUES ('a\\b\'c')"#]);
    }

    #[test]
    fn preview_mysql_bool_renders_as_int() {
        let ops = vec![RowOp::Insert { values: m(vec![("active", serde_json::json!(true))]) }];
        let sql = preview_sql(Dialect::MySql, "`t`", &ops).unwrap();
        assert!(sql[0].contains("VALUES (1)"), "{}", sql[0]);
        let sql_pg = preview_sql(Dialect::Postgres, r#""t""#, &ops).unwrap();
        assert!(sql_pg[0].contains("VALUES (true)"), "{}", sql_pg[0]);
    }

    #[test]
    fn preview_null_where_uses_is_null() {
        let ops = vec![RowOp::Delete { where_: m(vec![("note", serde_json::Value::Null)]) }];
        let sql = preview_sql(Dialect::Postgres, r#""t""#, &ops).unwrap();
        assert_eq!(sql, vec![r#"DELETE FROM "t" WHERE "note" IS NULL"#]);
    }

    #[test]
    fn preview_update_set_and_where() {
        let ops = vec![RowOp::Update {
            where_: m(vec![("id", serde_json::json!(1))]),
            set: m(vec![("total", serde_json::json!(9.5))]),
        }];
        let sql = preview_sql(Dialect::Sqlite, r#""t""#, &ops).unwrap();
        assert_eq!(sql, vec![r#"UPDATE "t" SET "total" = 9.5 WHERE "id" = 1"#]);
    }

    #[test]
    fn rejects_empty_shapes() {
        let d = Dialect::Postgres;
        assert!(preview_sql(d, r#""t""#, &[RowOp::Insert { values: m(vec![]) }]).is_err());
        assert!(preview_sql(d, r#""t""#, &[RowOp::Update {
            where_: m(vec![("id", serde_json::json!(1))]),
            set: m(vec![]),
        }]).is_err());
        assert!(preview_sql(d, r#""t""#, &[RowOp::Update {
            where_: m(vec![]),
            set: m(vec![("a", serde_json::json!(1))]),
        }]).is_err());
        assert!(preview_sql(d, r#""t""#, &[RowOp::Delete { where_: m(vec![]) }]).is_err());
    }

    #[test]
    fn table_ref_dialects() {
        assert_eq!(table_ref(None, Some("s"), "t", Dialect::Postgres).unwrap(), r#""s"."t""#);
        assert_eq!(table_ref(Some("db"), None, "t", Dialect::MySql).unwrap(), "`db`.`t`");
        assert_eq!(table_ref(None, None, "t", Dialect::Sqlite).unwrap(), r#""t""#);
    }

    // ---- apply (write_rows) ----

    async fn mem_pool() -> (sqlx::sqlite::SqlitePool, DbPool) {
        let p = sqlx::sqlite::SqlitePoolOptions::new()
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE t (id INTEGER PRIMARY KEY, total REAL, note TEXT, active INTEGER)",
        )
        .execute(&p)
        .await
        .unwrap();
        let db = DbPool::Sqlite(p.clone());
        (p, db)
    }

    fn req(table: &str, dry_run: bool, ops: Vec<RowOp>) -> WriteRowsRequest {
        WriteRowsRequest {
            connection_id: "c".into(),
            database: None,
            schema: None,
            table: table.into(),
            dry_run,
            ops,
        }
    }

    #[tokio::test]
    async fn dry_run_returns_sql_without_writing() {
        let (p, db) = mem_pool().await;
        let r = write_rows(&db, &req("t", true, vec![RowOp::Insert {
            values: m(vec![("note", serde_json::json!("x"))]),
        }]))
        .await
        .unwrap();
        assert_eq!(r.sql.len(), 1);
        assert!(r.rows_affected.is_empty());
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM t").fetch_one(&p).await.unwrap();
        assert_eq!(n, 0);
    }

    #[tokio::test]
    async fn apply_commits_batch() {
        let (p, db) = mem_pool().await;
        let ops = vec![
            RowOp::Insert { values: m(vec![("id", serde_json::json!(1)), ("total", serde_json::json!(10.5))]) },
            RowOp::Update {
                where_: m(vec![("id", serde_json::json!(1))]),
                set: m(vec![("total", serde_json::json!(20.25))]),
            },
            RowOp::Insert { values: m(vec![("id", serde_json::json!(2)), ("note", serde_json::json!("b"))]) },
            RowOp::Delete { where_: m(vec![("id", serde_json::json!(2))]) },
        ];
        let r = write_rows(&db, &req("t", false, ops)).await.unwrap();
        assert_eq!(r.rows_affected, vec![1, 1, 1, 1]);
        let total: f64 = sqlx::query_scalar("SELECT total FROM t WHERE id = 1")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(total, 20.25);
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM t").fetch_one(&p).await.unwrap();
        assert_eq!(n, 1);
    }

    #[tokio::test]
    async fn apply_rolls_back_on_failing_op() {
        let (p, db) = mem_pool().await;
        // second insert violates PRIMARY KEY → first must be rolled back
        let ops = vec![
            RowOp::Insert { values: m(vec![("id", serde_json::json!(1))]) },
            RowOp::Insert { values: m(vec![("id", serde_json::json!(1))]) },
        ];
        assert!(write_rows(&db, &req("t", false, ops)).await.is_err());
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM t").fetch_one(&p).await.unwrap();
        assert_eq!(n, 0);
    }

    #[tokio::test]
    async fn warning_on_zero_rows_affected() {
        let (_p, db) = mem_pool().await;
        let r = write_rows(&db, &req("t", false, vec![RowOp::Update {
            where_: m(vec![("id", serde_json::json!(999))]),
            set: m(vec![("note", serde_json::json!("x"))]),
        }]))
        .await
        .unwrap();
        assert_eq!(r.rows_affected, vec![0]);
        assert!(r.warnings.iter().any(|w| w.contains("no rows")), "{:?}", r.warnings);
    }

    #[tokio::test]
    async fn warning_on_duplicate_row_match() {
        let (p, db) = mem_pool().await;
        sqlx::query("CREATE TABLE dup (a TEXT, b TEXT)").execute(&p).await.unwrap();
        let ops = vec![
            RowOp::Insert { values: m(vec![("a", serde_json::json!("x")), ("b", serde_json::json!("y"))]) },
            RowOp::Insert { values: m(vec![("a", serde_json::json!("x")), ("b", serde_json::json!("y"))]) },
            RowOp::Delete { where_: m(vec![("a", serde_json::json!("x")), ("b", serde_json::json!("y"))]) },
        ];
        let r = write_rows(&db, &req("dup", false, ops)).await.unwrap();
        assert_eq!(r.rows_affected[2], 2);
        assert!(r.warnings.iter().any(|w| w.contains("2 rows affected")), "{:?}", r.warnings);
    }

    #[tokio::test]
    async fn update_with_null_where_matches() {
        let (p, db) = mem_pool().await;
        write_rows(&db, &req("t", false, vec![RowOp::Insert {
            values: m(vec![("id", serde_json::json!(1)), ("note", serde_json::Value::Null)]),
        }]))
        .await
        .unwrap();
        let r = write_rows(&db, &req("t", false, vec![RowOp::Update {
            where_: m(vec![("note", serde_json::Value::Null)]),
            set: m(vec![("note", serde_json::json!("set"))]),
        }]))
        .await
        .unwrap();
        assert_eq!(r.rows_affected, vec![1]);
        let note: String = sqlx::query_scalar("SELECT note FROM t WHERE id = 1")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(note, "set");
    }
}
