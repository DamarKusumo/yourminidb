use crate::backup::*;
use crate::db::*;
use crate::state::*;
use tauri::AppHandle;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

// ---- Connections ----

/// IPC DTO: never includes `password` (only `has_password`).
fn to_saved(c: &ConnectionConfig) -> SavedConnection {
    let mut cfg = c.clone();
    cfg.password = None;
    SavedConnection {
        config: cfg,
        has_password: c.password.is_some() || load_password(&c.id).is_some(),
    }
}

#[tauri::command]
pub async fn list_connections(
    state: tauri::State<'_, SharedState>,
) -> Result<Vec<SavedConnection>, String> {
    let mgr = state.manager.read().await;
    let mut out: Vec<SavedConnection> = mgr.configs.values().map(to_saved).collect();
    out.sort_by(|a, b| {
        a.config
            .name
            .to_lowercase()
            .cmp(&b.config.name.to_lowercase())
    });
    Ok(out)
}

#[tauri::command]
pub async fn save_connection(
    state: tauri::State<'_, SharedState>,
    config: ConnectionConfig,
) -> Result<(), String> {
    if config.name.trim().is_empty() {
        return Err("Connection name is required".into());
    }
    // Keep password in memory for this session; persist() strips it before disk write.
    let cfg = config;
    let pw = cfg.password.clone();

    {
        let mut mgr = state.manager.write().await;
        mgr.configs.insert(cfg.id.clone(), cfg.clone());
    }
    if let Some(pw) = pw {
        if !pw.is_empty() {
            store_password(&cfg.id, &pw)?;
        } else {
            delete_password(&cfg.id);
        }
    }
    persist(&state).await
}

#[tauri::command]
pub async fn delete_connection(
    state: tauri::State<'_, SharedState>,
    id: String,
) -> Result<(), String> {
    {
        let mut mgr = state.manager.write().await;
        mgr.configs.remove(&id);
        mgr.pools.remove(&id);
    }
    delete_password(&id);
    persist(&state).await
}

#[tauri::command]
pub async fn test_connection(
    _state: tauri::State<'_, SharedState>,
    config: ConnectionConfig,
) -> Result<String, String> {
    let mut cfg = config;
    if cfg.password.is_none() {
        cfg.password = load_password(&cfg.id);
    }
    let pool = build_pool(&cfg).await?;
    match &pool {
        DbPool::Postgres(p) => {
            p.acquire().await.map_err(err)?;
        }
        DbPool::MySql(p) => {
            p.acquire().await.map_err(err)?;
        }
        DbPool::Sqlite(p) => {
            p.acquire().await.map_err(err)?;
        }
    }
    match pool {
        DbPool::Postgres(p) => p.close().await,
        DbPool::MySql(p) => p.close().await,
        DbPool::Sqlite(p) => p.close().await,
    }
    Ok("Connection successful".into())
}

#[tauri::command]
pub async fn connect(state: tauri::State<'_, SharedState>, id: String) -> Result<(), String> {
    let cfg = {
        let mgr = state.manager.read().await;
        mgr.configs
            .get(&id)
            .cloned()
            .ok_or_else(|| format!("Unknown connection: {id}"))?
    };
    let mut cfg = cfg;
    if cfg.password.is_none() {
        cfg.password = load_password(&id);
    }
    let pool = build_pool(&cfg).await?;
    let mut mgr = state.manager.write().await;
    mgr.pools.insert(id, pool);
    Ok(())
}

#[tauri::command]
pub async fn disconnect(state: tauri::State<'_, SharedState>, id: String) -> Result<(), String> {
    let pool = {
        let mut mgr = state.manager.write().await;
        mgr.pools.remove(&id)
    };
    match pool {
        Some(DbPool::Postgres(p)) => p.close().await,
        Some(DbPool::MySql(p)) => p.close().await,
        Some(DbPool::Sqlite(p)) => p.close().await,
        None => {}
    }
    Ok(())
}

#[tauri::command]
pub async fn is_connected(
    state: tauri::State<'_, SharedState>,
    id: String,
) -> Result<bool, String> {
    let mgr = state.manager.read().await;
    Ok(mgr.pools.contains_key(&id))
}

// ---- Schema browsing ----

#[tauri::command]
pub async fn list_databases(
    state: tauri::State<'_, SharedState>,
    id: String,
) -> Result<Vec<String>, String> {
    let mgr = state.manager.read().await;
    let pool = mgr
        .pools
        .get(&id)
        .ok_or_else(|| format!("Not connected: {id}"))?;
    crate::db::list_databases(pool).await
}

#[tauri::command]
pub async fn list_schemas(
    state: tauri::State<'_, SharedState>,
    id: String,
    database: Option<String>,
) -> Result<Vec<SchemaMeta>, String> {
    let mgr = state.manager.read().await;
    let pool = mgr
        .pools
        .get(&id)
        .ok_or_else(|| format!("Not connected: {id}"))?;
    crate::db::list_schemas(pool, database.as_deref()).await
}

#[tauri::command]
pub async fn list_tables(
    state: tauri::State<'_, SharedState>,
    id: String,
    database: Option<String>,
    schema: Option<String>,
) -> Result<Vec<TableMeta>, String> {
    let mgr = state.manager.read().await;
    let pool = mgr
        .pools
        .get(&id)
        .ok_or_else(|| format!("Not connected: {id}"))?;
    crate::db::list_tables(pool, database.as_deref(), schema.as_deref()).await
}

#[tauri::command]
pub async fn get_table_metadata(
    state: tauri::State<'_, SharedState>,
    id: String,
    database: Option<String>,
    schema: Option<String>,
    table: String,
) -> Result<Vec<ColumnMeta>, String> {
    let mgr = state.manager.read().await;
    let pool = mgr
        .pools
        .get(&id)
        .ok_or_else(|| format!("Not connected: {id}"))?;
    crate::db::get_table_metadata(pool, database.as_deref(), schema.as_deref(), &table).await
}

#[tauri::command]
pub async fn query_table_data(
    state: tauri::State<'_, SharedState>,
    req: QueryRequest,
) -> Result<QueryResult, String> {
    let mgr = state.manager.read().await;
    let pool = mgr
        .pools
        .get(&req.connection_id)
        .ok_or_else(|| format!("Not connected: {}", req.connection_id))?;
    crate::db::query_data(pool, &req).await
}

#[tauri::command]
pub async fn write_rows(
    state: tauri::State<'_, SharedState>,
    req: crate::write::WriteRowsRequest,
) -> Result<crate::write::WriteRowsResult, String> {
    let mgr = state.manager.read().await;
    let pool = mgr
        .pools
        .get(&req.connection_id)
        .ok_or_else(|| format!("Not connected: {}", req.connection_id))?;
    crate::write::write_rows(pool, &req).await
}

#[tauri::command]
pub async fn get_database_properties(
    state: tauri::State<'_, SharedState>,
    id: String,
    database: Option<String>,
) -> Result<Vec<PropItem>, String> {
    let mgr = state.manager.read().await;
    let pool = mgr
        .pools
        .get(&id)
        .ok_or_else(|| format!("Not connected: {id}"))?;
    let mut props =
        crate::db::database_properties(pool, database.as_deref().unwrap_or_default()).await?;
    if matches!(pool, DbPool::Sqlite(_)) {
        // SQLite has no server-side metadata for the file itself.
        let path = mgr
            .configs
            .get(&id)
            .map(|c| c.path.clone())
            .unwrap_or_default();
        props.push(PropItem {
            label: "File path".into(),
            value: path,
        });
    }
    Ok(props)
}

#[tauri::command]
pub async fn get_schema_properties(
    state: tauri::State<'_, SharedState>,
    id: String,
    database: Option<String>,
    schema: String,
) -> Result<Vec<PropItem>, String> {
    // `database` is accepted for IPC parity with the frontend but unused: the
    // current connection already selects the database.
    let _ = database;
    let mgr = state.manager.read().await;
    let pool = mgr
        .pools
        .get(&id)
        .ok_or_else(|| format!("Not connected: {id}"))?;
    crate::db::schema_properties(pool, &schema).await
}

// ---- Settings ----

#[tauri::command]
pub async fn get_settings(state: tauri::State<'_, SharedState>) -> Result<Settings, String> {
    Ok(state.settings.read().await.clone())
}

#[tauri::command]
pub async fn save_settings(
    state: tauri::State<'_, SharedState>,
    settings: Settings,
) -> Result<(), String> {
    *state.settings.write().await = settings;
    persist(&state).await
}

#[tauri::command]
pub async fn detect_cli_tools(
    state: tauri::State<'_, SharedState>,
) -> Result<serde_json::Value, String> {
    let s = state.settings.read().await;
    let find = |custom: &str, name: &str| -> serde_json::Value {
        if !custom.trim().is_empty() {
            return serde_json::json!({ "path": custom, "source": "settings" });
        }
        match which::which(name) {
            Ok(p) => serde_json::json!({ "path": p.display().to_string(), "source": "path" }),
            Err(_) => serde_json::json!({ "path": null, "source": null }),
        }
    };
    Ok(serde_json::json!({
        "pg_dump": find(&s.pg_dump, "pg_dump"),
        "pg_restore": find(&s.pg_restore, "pg_restore"),
        "mysqldump": find(&s.mysqldump, "mysqldump"),
        "mysql": find(&s.mysql, "mysql"),
        "sqlite3": find(&s.sqlite3, "sqlite3"),
    }))
}

// ---- Backup / Restore ----

#[tauri::command]
pub async fn preview_backup_command(
    state: tauri::State<'_, SharedState>,
    password: String,
    spec: BackupJobSpec,
) -> Result<String, String> {
    let settings = state.settings.read().await.clone();
    preview_command(&settings, &spec, &password)
}

#[tauri::command]
pub async fn start_backup_restore_job<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, SharedState>,
    password: String,
    spec: BackupJobSpec,
) -> Result<StartedJob, String> {
    start_job(app, state.inner().clone(), password, spec).await
}

#[tauri::command]
pub async fn cancel_backup_restore_job(
    state: tauri::State<'_, SharedState>,
    job_id: String,
) -> Result<(), String> {
    cancel_job(state.inner().clone(), &job_id).await
}

// ---- CSV import ----

#[tauri::command]
pub async fn start_import_csv<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, SharedState>,
    req: crate::import::ImportCsvRequest,
) -> Result<StartedJob, String> {
    crate::import::start_import_csv(app, state.inner().clone(), req).await
}

/// First CSV record's fields for the mapping UI (streaming peek, no full read).
#[tauri::command]
pub async fn peek_csv(
    file_path: String,
    delimiter: String,
    has_header: bool,
) -> Result<Vec<String>, String> {
    crate::import::peek_csv(&file_path, &delimiter, has_header)
}

// ---- persistence ----

async fn persist(state: &SharedState) -> Result<(), String> {
    let dir = {
        let d = state.config_dir.read().await;
        d.clone()
    };
    let Some(dir) = dir else { return Ok(()) };
    let (mut connections, settings) = {
        let mgr = state.manager.read().await;
        let s = state.settings.read().await.clone();
        (mgr.configs.values().cloned().collect::<Vec<_>>(), s)
    };
    // Never write passwords to disk — they live in keyring + memory only.
    for c in &mut connections {
        c.password = None;
    }
    let cfg = crate::state::DiskConfig {
        connections,
        settings,
    };
    let json = serde_json::to_string_pretty(&cfg).map_err(err)?;
    // Create the config dir itself (not just its parent) — first save fails otherwise.
    std::fs::create_dir_all(&dir).map_err(err)?;
    std::fs::write(crate::state::config_file(&dir), json).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg_with_pw(pw: Option<&str>) -> ConnectionConfig {
        ConnectionConfig {
            id: "test-id".into(),
            name: "n".into(),
            db_type: "postgres".into(),
            host: "localhost".into(),
            port: Some(5432),
            username: "u".into(),
            database: "d".into(),
            path: String::new(),
            ssl_mode: String::new(),
            password: pw.map(String::from),
        }
    }

    #[test]
    fn list_dto_never_serializes_password() {
        let saved = to_saved(&cfg_with_pw(Some("super-secret")));
        assert!(saved.has_password);
        let json = serde_json::to_string(&saved).unwrap();
        assert!(
            !json.contains("super-secret"),
            "password leaked to IPC: {json}"
        );
        // `"password"` key must be absent (has_password is fine)
        assert!(
            !json.contains("\"password\""),
            "password field present: {json}"
        );
        assert!(json.contains("has_password"));

        let none = to_saved(&cfg_with_pw(None));
        assert!(!none.has_password);
        let json2 = serde_json::to_string(&none).unwrap();
        assert!(!json2.contains("\"password\""));
    }
}
