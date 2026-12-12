//! End-to-end tests against Docker Postgres/MySQL + local SQLite.
//! Requires containers from the repo docs (see scripts/e2e-docker.sh) and
//! wrapper CLIs in `.e2e-bin/` (docker exec shims for pg_dump etc).
#![cfg(test)]

use crate::backup::*;
use crate::commands;
use crate::db::*;
use crate::state::*;
use std::path::PathBuf;
use std::time::Duration;
use tauri::test::{mock_builder, mock_context, noop_assets};
use tauri::{Listener, Manager};

const OUT_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../.e2e-out");
const BIN_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../.e2e-bin");

fn out_path(name: &str) -> String {
    PathBuf::from(OUT_DIR)
        .join(name)
        .to_string_lossy()
        .to_string()
}

fn bin_path(name: &str) -> String {
    let p = PathBuf::from(BIN_DIR).join(name);
    // Settings expect a path; .cmd works with Command::new on Windows.
    p.to_string_lossy().to_string()
}

fn e2e_settings() -> Settings {
    Settings {
        pg_dump: bin_path("pg_dump.cmd"),
        pg_restore: bin_path("pg_restore.cmd"),
        mysqldump: bin_path("mysqldump.cmd"),
        mysql: bin_path("mysql.cmd"),
        sqlite3: "sqlite3".into(),
    }
}

/// Build a mock app with the same state registration as production.
async fn test_app() -> tauri::App<tauri::test::MockRuntime> {
    let dir = PathBuf::from(OUT_DIR).join("cfg");
    std::fs::create_dir_all(&dir).ok();
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    app.manage(SharedState::new(AppState {
        manager: tokio::sync::RwLock::new(ConnectionManager::default()),
        jobs: Default::default(),
        settings: tokio::sync::RwLock::new(e2e_settings()),
        config_dir: tokio::sync::RwLock::new(Some(dir)),
    }));
    app
}

fn pg_cfg(id: &str) -> ConnectionConfig {
    ConnectionConfig {
        id: id.into(),
        name: format!("pg-{id}"),
        db_type: "postgres".into(),
        host: "127.0.0.1".into(),
        port: Some(15432),
        username: "testuser".into(),
        database: "testdb".into(),
        path: String::new(),
        ssl_mode: "prefer".into(),
        password: Some("testpass".into()),
    }
}

fn my_cfg(id: &str) -> ConnectionConfig {
    ConnectionConfig {
        id: id.into(),
        name: format!("my-{id}"),
        db_type: "mysql".into(),
        host: "127.0.0.1".into(),
        port: Some(13306),
        username: "testuser".into(),
        database: "testdb".into(),
        path: String::new(),
        ssl_mode: String::new(),
        password: Some("testpass".into()),
    }
}

fn sl_cfg(id: &str) -> ConnectionConfig {
    ConnectionConfig {
        id: id.into(),
        name: format!("sl-{id}"),
        db_type: "sqlite".into(),
        host: String::new(),
        port: None,
        username: String::new(),
        database: String::new(),
        path: out_path(&format!("{id}.sqlite")),
        ssl_mode: String::new(),
        password: None,
    }
}

async fn wait_job(app: &tauri::App<tauri::test::MockRuntime>, job_id: &str, timeout_s: u64) -> JobExit {
    let (tx, rx) = tokio::sync::oneshot::channel::<JobExit>();
    let tx = std::sync::Mutex::new(Some(tx));
    let jid = job_id.to_string();
    let _l = app.listen("job-exit", move |e| {
        let Ok(exit) = serde_json::from_str::<JobExit>(e.payload()) else {
            return;
        };
        if exit.job_id == jid {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(exit);
            }
        }
    });
    tokio::time::timeout(Duration::from_secs(timeout_s), rx)
        .await
        .expect("job-exit timeout")
        .expect("job-exit channel closed")
}

/// Regression: state must be registered as SharedState (Arc<AppState>),
/// otherwise every command fails with "state not managed for field `state`".
#[tokio::test]
async fn state_is_managed_as_shared_state() {
    let app = test_app().await;
    let state = app.state::<SharedState>();
    // Would panic if AppState (non-Arc) was managed instead.
    let mgr = state.manager.read().await;
    assert!(mgr.configs.is_empty());
    // And the command layer can take State<'_, SharedState>.
    drop(mgr);
    let list = commands::list_connections(state).await.expect("list_connections");
    assert!(list.is_empty());
}

#[tokio::test]
async fn e2e_postgres_connect_query_backup_restore() {
    let app = test_app().await;
    let cfg = pg_cfg("pg1");

    commands::test_connection(app.state::<SharedState>(), cfg.clone())
        .await
        .expect("test_connection pg");
    commands::save_connection(app.state::<SharedState>(), cfg.clone())
        .await
        .expect("save pg");
    commands::connect(app.state::<SharedState>(), cfg.id.clone())
        .await
        .expect("connect pg");

    let dbs = commands::list_databases(app.state::<SharedState>(), cfg.id.clone())
        .await
        .expect("list_databases");
    assert!(dbs.iter().any(|d| d == "testdb"), "dbs={dbs:?}");

    let schemas = commands::list_schemas(
        app.state::<SharedState>(),
        cfg.id.clone(),
        Some("testdb".into()),
    )
    .await
    .expect("list_schemas");
    assert!(schemas.iter().any(|s| s.name == "app"), "schemas={schemas:?}");

    let tables = commands::list_tables(
        app.state::<SharedState>(),
        cfg.id.clone(),
        Some("testdb".into()),
        Some("app".into()),
    )
    .await
    .expect("list_tables");
    assert!(tables.iter().any(|t| t.name == "users"), "tables={tables:?}");

    let meta = commands::get_table_metadata(
        app.state::<SharedState>(),
        cfg.id.clone(),
        Some("testdb".into()),
        Some("app".into()),
        "users".into(),
    )
    .await
    .expect("meta");
    assert!(meta.iter().any(|c| c.name == "id" && c.primary_key), "meta={meta:?}");
    assert!(meta.iter().any(|c| c.name == "email" && !c.primary_key), "meta={meta:?}");

    let q = QueryRequest {
        connection_id: cfg.id.clone(),
        database: Some("testdb".into()),
        schema: Some("app".into()),
        table: "users".into(),
        page: 1,
        page_size: Some(2),
        sort: vec![SortCol {
            column: "email".into(),
            desc: false,
        }],
        filter: "active = true".into(),
        fk: None,
    };
    let res = commands::query_table_data(app.state::<SharedState>(), q)
        .await
        .expect("query");
    assert!(!res.rows.is_empty(), "expected filtered rows");
    assert!(res.columns.iter().any(|c| c.name == "email"));

    // Backup via docker-shimmed pg_dump → shared volume path rewrite in wrapper
    let dump = out_path("pg_backup.sql");
    let _ = std::fs::remove_file(&dump);
    // Wrapper rewrites host .e2e-out paths to /e2e/ inside container — pass host path;
    // actually pg_dump -f runs inside container, so output_path must be /e2e/pg_backup.sql
    let dump_in_container = "/e2e/pg_backup.sql";
    let dump_on_host = out_path("pg_backup.sql");
    let _ = std::fs::remove_file(&dump_on_host);

    let spec = BackupJobSpec::PgDump(PgDumpOptions {
        host: "127.0.0.1".into(),
        port: 15432,
        username: "testuser".into(),
        database: "testdb".into(),
        format: "plain".into(),
        schemas: vec!["app".into()],
        no_owner: true,
        no_privileges: true,
        output_path: dump_in_container.into(),
        ..Default::default()
    });
    let started = commands::start_backup_restore_job(
        app.handle().clone(),
        app.state::<SharedState>(),
        "testpass".into(),
        spec,
    )
    .await
    .expect("start pg_dump");
    let exit = wait_job(&app, &started.job_id, 120).await;
    assert!(exit.success, "pg_dump failed: {exit:?}");
    let dumped = std::fs::read_to_string(&dump_on_host).expect("dump file on host volume");
    assert!(dumped.contains("CREATE TABLE"), "dump missing DDL");

    // Drop table via SQL, then restore
    {
        let st = app.state::<SharedState>();
        let mgr = st.manager.read().await;
        let pool = mgr.pools.get(&cfg.id).expect("pool");
        if let DbPool::Postgres(p) = pool {
            sqlx::query("DROP TABLE IF EXISTS app.users CASCADE")
                .execute(p)
                .await
                .expect("drop");
        }
    }
    // re-check gone
    let tables_after = commands::list_tables(
        app.state::<SharedState>(),
        cfg.id.clone(),
        Some("testdb".into()),
        Some("app".into()),
    )
    .await
    .expect("tables after drop");
    assert!(!tables_after.iter().any(|t| t.name == "users"));

    // plain dump already verified DDL on disk; re-dump as custom for a real pg_restore round-trip
    let dump_c = "/e2e/pg_backup.dump";
    let dump_c_host = out_path("pg_backup.dump");
    let _ = std::fs::remove_file(&dump_c_host);
    let spec_c = BackupJobSpec::PgDump(PgDumpOptions {
        host: "127.0.0.1".into(),
        port: 15432,
        username: "testuser".into(),
        database: "testdb".into(),
        format: "custom".into(),
        schemas: vec!["app".into()],
        tables: vec!["users".into()],
        no_owner: true,
        output_path: dump_c.into(),
        ..Default::default()
    });
    // table was dropped — dump schema-only from remaining is empty; recreate by restoring plain first.
    // Instead: recreate table with SQL then dump custom.
    {
        let st = app.state::<SharedState>();
        let mgr = st.manager.read().await;
        let pool = mgr.pools.get(&cfg.id).expect("pool");
        if let DbPool::Postgres(p) = pool {
            sqlx::query(
                "CREATE TABLE IF NOT EXISTS app.users (
                    id SERIAL PRIMARY KEY,
                    email TEXT NOT NULL UNIQUE,
                    score DOUBLE PRECISION,
                    active BOOLEAN NOT NULL DEFAULT true,
                    meta JSONB,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )",
            )
            .execute(p)
            .await
            .expect("recreate");
            sqlx::query(
                "INSERT INTO app.users (email, score, active, meta) VALUES
                 ('r1@example.com', 9.9, true, NULL)
                 ON CONFLICT DO NOTHING",
            )
            .execute(p)
            .await
            .expect("seed");
        }
    }
    let started_c = commands::start_backup_restore_job(
        app.handle().clone(),
        app.state::<SharedState>(),
        "testpass".into(),
        spec_c,
    )
    .await
    .expect("start custom dump");
    let exit_c = wait_job(&app, &started_c.job_id, 120).await;
    assert!(exit_c.success, "custom dump failed: {exit_c:?}");
    assert!(std::path::Path::new(&dump_c_host).exists(), "custom dump missing");

    // Drop again and pg_restore custom
    {
        let st = app.state::<SharedState>();
        let mgr = st.manager.read().await;
        let pool = mgr.pools.get(&cfg.id).expect("pool");
        if let DbPool::Postgres(p) = pool {
            sqlx::query("DROP TABLE IF EXISTS app.users CASCADE")
                .execute(p)
                .await
                .expect("drop2");
        }
    }
    let restore = BackupJobSpec::PgRestore(PgRestoreOptions {
        host: "127.0.0.1".into(),
        port: 15432,
        username: "testuser".into(),
        database: "testdb".into(),
        format: "custom".into(),
        clean: true,
        if_exists: true,
        schemas: vec!["app".into()],
        input_path: dump_c.into(),
        ..Default::default()
    });
    let started_r = commands::start_backup_restore_job(
        app.handle().clone(),
        app.state::<SharedState>(),
        "testpass".into(),
        restore,
    )
    .await
    .expect("start restore");
    let exit_r = wait_job(&app, &started_r.job_id, 120).await;
    assert!(exit_r.success, "pg_restore failed: {exit_r:?}");

    let tables_back = commands::list_tables(
        app.state::<SharedState>(),
        cfg.id.clone(),
        Some("testdb".into()),
        Some("app".into()),
    )
    .await
    .expect("tables back");
    assert!(tables_back.iter().any(|t| t.name == "users"), "restore lost table");

    commands::disconnect(app.state::<SharedState>(), cfg.id.clone())
        .await
        .ok();
}

/// Regression: PostgreSQL's information_schema.referential_constraints has no
/// table_name column (that's MySQL's schema) — FK metadata must scope through
/// key_column_usage, or opening any table fails with
/// "column rc.table_name does not exist".
#[tokio::test]
async fn e2e_postgres_table_metadata_fk() {
    let pool = build_pool(&pg_cfg("pg-fk")).await.expect("pool");
    let DbPool::Postgres(p) = &pool else {
        panic!("expected postgres pool");
    };
    let _ = sqlx::query("DROP TABLE IF EXISTS app.e2e_fk_probe")
        .execute(p)
        .await;
    sqlx::query(
        "CREATE TABLE app.e2e_fk_probe (id int PRIMARY KEY, user_id int REFERENCES app.users(id))",
    )
    .execute(p)
    .await
    .expect("create probe");
    let cols = get_table_metadata(&pool, Some("testdb"), Some("app"), "e2e_fk_probe")
        .await
        .expect("metadata");
    let fk = cols
        .iter()
        .find(|c| c.name == "user_id")
        .and_then(|c| c.fk.as_ref())
        .expect("user_id FK metadata");
    assert_eq!(fk.table, "users");
    assert_eq!(fk.schema.as_deref(), Some("app"));
    assert_eq!(fk.local_columns, vec!["user_id".to_string()]);
    assert_eq!(fk.ref_columns, vec!["id".to_string()]);
    let _ = sqlx::query("DROP TABLE app.e2e_fk_probe")
        .execute(p)
        .await;
}

#[tokio::test]
async fn e2e_postgres_numeric_cell_decodes() {
    let pool = build_pool(&pg_cfg("pg-num")).await.expect("pool");
    let DbPool::Postgres(p) = &pool else {
        panic!("expected postgres pool");
    };
    let _ = sqlx::query("DROP TABLE IF EXISTS app.e2e_num_probe")
        .execute(p)
        .await;
    sqlx::query("CREATE TABLE app.e2e_num_probe (id int PRIMARY KEY, amount numeric)")
        .execute(p)
        .await
        .expect("create probe");
    sqlx::query("INSERT INTO app.e2e_num_probe (id, amount) VALUES (1, 10.5)")
        .execute(p)
        .await
        .expect("insert");
    let res = query_data(
        &pool,
        &QueryRequest {
            connection_id: "x".into(),
            database: Some("testdb".into()),
            schema: Some("app".into()),
            table: "e2e_num_probe".into(),
            page: 1,
            page_size: Some(10),
            sort: vec![],
            filter: String::new(),
            fk: None,
        },
    )
    .await
    .expect("query");
    let cell = &res.rows[0][1];
    assert_eq!(
        cell.get("kind").and_then(|k| k.as_str()),
        Some("decimal"),
        "numeric must decode as decimal, got {cell}"
    );
    assert_eq!(
        cell.get("v").and_then(|v| v.as_str()),
        Some("10.5"),
        "got {cell}"
    );
    let _ = sqlx::query("DROP TABLE app.e2e_num_probe")
        .execute(p)
        .await;
}

fn jmap(pairs: Vec<(&str, serde_json::Value)>) -> serde_json::Map<String, serde_json::Value> {
    pairs.into_iter().map(|(k, v)| (k.into(), v)).collect()
}

/// PG binds carry concrete OIDs: a uuid/timestamptz column bound as text fails
/// ("uuid = text"). write_rows must cast string binds to the column type.
#[tokio::test]
async fn e2e_postgres_write_typed_columns() {
    use crate::write::{write_rows, RowOp, WriteRowsRequest};

    let pool = build_pool(&pg_cfg("pg-write")).await.expect("pool");
    let DbPool::Postgres(p) = &pool else {
        panic!("expected postgres pool");
    };
    let _ = sqlx::query("DROP TABLE IF EXISTS app.e2e_write_probe")
        .execute(p)
        .await;
    sqlx::query(
        "CREATE TABLE app.e2e_write_probe (\
         id uuid PRIMARY KEY,\
         ts timestamptz NOT NULL,\
         note text)",
    )
    .execute(p)
    .await
    .expect("create probe");

    let id = "11111111-2222-3333-4444-555555555555";
    let req = |ops: Vec<RowOp>| WriteRowsRequest {
        connection_id: "x".into(),
        database: Some("testdb".into()),
        schema: Some("app".into()),
        table: "e2e_write_probe".into(),
        dry_run: false,
        ops,
    };

    write_rows(
        &pool,
        &req(vec![RowOp::Insert {
            values: jmap(vec![
                ("id", serde_json::json!(id)),
                ("ts", serde_json::json!("2026-01-02 03:04:05+00")),
                ("note", serde_json::json!("hello")),
            ]),
        }]),
    )
    .await
    .expect("insert with uuid/timestamptz strings");

    write_rows(
        &pool,
        &req(vec![RowOp::Update {
            where_: jmap(vec![("id", serde_json::json!(id))]),
            set: jmap(vec![("note", serde_json::json!("updated"))]),
        }]),
    )
    .await
    .expect("update keyed by uuid");

    let (note,): (String,) = sqlx::query_as(
        "SELECT note FROM app.e2e_write_probe WHERE id = $1::uuid AND ts = $2::timestamptz",
    )
    .bind(id)
    .bind("2026-01-02 03:04:05+00")
    .fetch_one(p)
    .await
    .expect("verify");
    assert_eq!(note, "updated");

    let _ = sqlx::query("DROP TABLE app.e2e_write_probe")
        .execute(p)
        .await;
}

#[tokio::test]
async fn e2e_mysql_connect_query_backup_restore() {
    let app = test_app().await;
    let cfg = my_cfg("my1");

    commands::test_connection(app.state::<SharedState>(), cfg.clone())
        .await
        .expect("test_connection my");
    commands::save_connection(app.state::<SharedState>(), cfg.clone())
        .await
        .expect("save my");
    commands::connect(app.state::<SharedState>(), cfg.id.clone())
        .await
        .expect("connect my");

    let dbs = commands::list_databases(app.state::<SharedState>(), cfg.id.clone())
        .await
        .expect("list_databases");
    assert!(dbs.iter().any(|d| d == "testdb"), "dbs={dbs:?}");

    let tables = commands::list_tables(
        app.state::<SharedState>(),
        cfg.id.clone(),
        Some("testdb".into()),
        None,
    )
    .await
    .expect("list_tables");
    assert!(tables.iter().any(|t| t.name == "users"), "tables={tables:?}");

    let meta = commands::get_table_metadata(
        app.state::<SharedState>(),
        cfg.id.clone(),
        Some("testdb".into()),
        None,
        "users".into(),
    )
    .await
    .expect("meta");
    assert!(meta.iter().any(|c| c.name == "email"), "meta={meta:?}");

    let q = QueryRequest {
        connection_id: cfg.id.clone(),
        database: Some("testdb".into()),
        schema: None,
        table: "users".into(),
        page: 1,
        page_size: Some(10),
        sort: vec![SortCol {
            column: "id".into(),
            desc: true,
        }],
        filter: String::new(),
        fk: None,
    };
    let res = commands::query_table_data(app.state::<SharedState>(), q)
        .await
        .expect("query");
    assert!(res.rows.len() >= 3, "rows={}", res.rows.len());

    // mysqldump --result-file runs inside container → use /e2e path
    let dump_c = "/e2e/my_backup.sql";
    let dump_host = out_path("my_backup.sql");
    let _ = std::fs::remove_file(&dump_host);

    let spec = BackupJobSpec::MysqlDump(MysqlDumpOptions {
        host: "127.0.0.1".into(),
        port: 13306,
        username: "testuser".into(),
        database: "testdb".into(),
        tables: vec!["users".into()],
        no_tablespaces: true, // avoid PROCESS privilege noise
        extended_insert: Some(true),
        output_path: dump_c.into(),
        ..Default::default()
    });
    let started = commands::start_backup_restore_job(
        app.handle().clone(),
        app.state::<SharedState>(),
        "testpass".into(),
        spec,
    )
    .await
    .expect("start mysqldump");
    let exit = wait_job(&app, &started.job_id, 120).await;
    assert!(exit.success, "mysqldump failed: {exit:?}");
    let dumped = std::fs::read_to_string(&dump_host).expect("mysql dump on host");
    assert!(dumped.contains("CREATE TABLE"), "dump missing DDL: {}", &dumped[..dumped.len().min(200)]);

    // Drop and restore via mysql stdin (host file piped by backend)
    {
        let st = app.state::<SharedState>();
        let mgr = st.manager.read().await;
        let pool = mgr.pools.get(&cfg.id).expect("pool");
        if let DbPool::MySql(p) = pool {
            sqlx::query("DROP TABLE IF EXISTS users").execute(p).await.expect("drop");
        }
    }
    let tables_after = commands::list_tables(
        app.state::<SharedState>(),
        cfg.id.clone(),
        Some("testdb".into()),
        None,
    )
    .await
    .expect("tables after drop");
    assert!(!tables_after.iter().any(|t| t.name == "users"));

    // mysql restore reads input_path on HOST and pipes stdin — good
    let restore = BackupJobSpec::MysqlRestore(MysqlRestoreOptions {
        host: "127.0.0.1".into(),
        port: 13306,
        username: "testuser".into(),
        database: "testdb".into(),
        input_path: dump_host.clone(),
        ..Default::default()
    });
    let started_r = commands::start_backup_restore_job(
        app.handle().clone(),
        app.state::<SharedState>(),
        "testpass".into(),
        restore,
    )
    .await
    .expect("start mysql restore");
    let exit_r = wait_job(&app, &started_r.job_id, 120).await;
    assert!(exit_r.success, "mysql restore failed: {exit_r:?}");

    let tables_back = commands::list_tables(
        app.state::<SharedState>(),
        cfg.id.clone(),
        Some("testdb".into()),
        None,
    )
    .await
    .expect("tables back");
    assert!(tables_back.iter().any(|t| t.name == "users"), "restore lost table");

    commands::disconnect(app.state::<SharedState>(), cfg.id.clone())
        .await
        .ok();
}

#[tokio::test]
async fn e2e_sqlite_connect_query_backup() {
    let app = test_app().await;
    let cfg = sl_cfg("sl1");
    let _ = std::fs::remove_file(&cfg.path);

    commands::test_connection(app.state::<SharedState>(), cfg.clone())
        .await
        .expect("test_connection sl");
    commands::save_connection(app.state::<SharedState>(), cfg.clone())
        .await
        .expect("save sl");
    commands::connect(app.state::<SharedState>(), cfg.id.clone())
        .await
        .expect("connect sl");

    // DDL + seed through the pool (viewer has no SQL runner; set up schema directly)
    {
        let st = app.state::<SharedState>();
        let mgr = st.manager.read().await;
        let pool = mgr.pools.get(&cfg.id).expect("pool");
        if let DbPool::Sqlite(p) = pool {
            sqlx::query(
                "CREATE TABLE IF NOT EXISTS items (
                    id INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    qty REAL,
                    ok INTEGER
                )",
            )
            .execute(p)
            .await
            .expect("ddl");
            sqlx::query("DELETE FROM items").execute(p).await.expect("clear");
            sqlx::query("INSERT INTO items (id, name, qty, ok) VALUES (1, 'alpha', 1.5, 1), (2, 'beta', NULL, 0), (3, 'gamma', 3.25, 1)")
                .execute(p)
                .await
                .expect("seed");
        }
    }

    let tables = commands::list_tables(
        app.state::<SharedState>(),
        cfg.id.clone(),
        None,
        None,
    )
    .await
    .expect("list_tables");
    assert!(tables.iter().any(|t| t.name == "items"), "tables={tables:?}");

    let meta = commands::get_table_metadata(
        app.state::<SharedState>(),
        cfg.id.clone(),
        None,
        None,
        "items".into(),
    )
    .await
    .expect("meta");
    assert!(meta.iter().any(|c| c.name == "id" && c.primary_key), "meta={meta:?}");
    assert!(meta.iter().any(|c| c.name == "name" && !c.primary_key), "meta={meta:?}");

    let q = QueryRequest {
        connection_id: cfg.id.clone(),
        database: None,
        schema: None,
        table: "items".into(),
        page: 1,
        page_size: Some(0), // all rows
        sort: vec![SortCol {
            column: "id".into(),
            desc: false,
        }],
        filter: "ok = 1".into(),
        fk: None,
    };
    let res = commands::query_table_data(app.state::<SharedState>(), q)
        .await
        .expect("query");
    assert_eq!(res.rows.len(), 2, "filtered rows");

    // Native sqlite backup
    let backup_out = out_path("sl_backup.sqlite");
    let _ = std::fs::remove_file(&backup_out);
    let spec = BackupJobSpec::SqliteBackup(SqliteBackupOptions {
        source_path: cfg.path.clone(),
        output_path: backup_out.clone(),
    });
    let started = commands::start_backup_restore_job(
        app.handle().clone(),
        app.state::<SharedState>(),
        String::new(),
        spec,
    )
    .await
    .expect("start sqlite backup");
    let exit = wait_job(&app, &started.job_id, 60).await;
    assert!(exit.success, "sqlite backup failed: {exit:?}");
    assert!(std::path::Path::new(&backup_out).exists(), "backup file missing");
    let sz = std::fs::metadata(&backup_out).unwrap().len();
    assert!(sz > 0, "backup empty");

    // Open backup and verify rows survived
    let verify = ConnectionConfig {
        id: "sl-verify".into(),
        name: "verify".into(),
        db_type: "sqlite".into(),
        host: String::new(),
        port: None,
        username: String::new(),
        database: String::new(),
        path: backup_out.clone(),
        ssl_mode: String::new(),
        password: None,
    };
    commands::save_connection(app.state::<SharedState>(), verify.clone())
        .await
        .expect("save verify");
    commands::connect(app.state::<SharedState>(), verify.id.clone())
        .await
        .expect("connect verify");
    let q2 = QueryRequest {
        connection_id: verify.id.clone(),
        database: None,
        schema: None,
        table: "items".into(),
        page: 1,
        page_size: None,
        sort: vec![],
        filter: String::new(),
        fk: None,
    };
    let res2 = commands::query_table_data(app.state::<SharedState>(), q2)
        .await
        .expect("query backup");
    assert_eq!(res2.rows.len(), 3, "backup should hold all rows");

    commands::disconnect(app.state::<SharedState>(), cfg.id.clone()).await.ok();
    commands::disconnect(app.state::<SharedState>(), verify.id.clone()).await.ok();
}

/// Preview must not leak passwords.
#[tokio::test]
async fn preview_masks_password() {
    let app = test_app().await;
    let spec = BackupJobSpec::PgDump(PgDumpOptions {
        host: "127.0.0.1".into(),
        port: 5432,
        username: "u".into(),
        database: "db".into(),
        format: "custom".into(),
        output_path: "/tmp/x.dump".into(),
        ..Default::default()
    });
    let preview = commands::preview_backup_command(
        app.state::<SharedState>(),
        "supersecret".into(),
        spec,
    )
    .await
    .expect("preview");
    assert!(!preview.contains("supersecret"), "preview leaked password: {preview}");
    assert!(preview.contains("***"), "expected masked password marker: {preview}");
}
