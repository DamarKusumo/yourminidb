use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};

pub type SharedState = Arc<AppState>;

#[derive(Default)]
pub struct AppState {
    pub manager: RwLock<ConnectionManager>,
    pub jobs: Mutex<JobManager>,
    pub settings: RwLock<Settings>,
    pub config_dir: RwLock<Option<PathBuf>>,
}

#[derive(Default)]
pub struct ConnectionManager {
    pub pools: HashMap<String, DbPool>,
    pub configs: HashMap<String, ConnectionConfig>,
}

#[derive(Default)]
pub struct JobManager {
    pub children: HashMap<String, tokio::process::Child>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Settings {
    #[serde(default)]
    pub pg_dump: String,
    #[serde(default)]
    pub pg_restore: String,
    #[serde(default)]
    pub mysqldump: String,
    #[serde(default)]
    pub mysql: String,
    #[serde(default)]
    pub sqlite3: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionConfig {
    pub id: String,
    pub name: String,
    /// "postgres" | "mysql" | "sqlite"
    pub db_type: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub database: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub ssl_mode: String,
    /// Never persisted to disk; held only in memory after load/keyring.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedConnection {
    #[serde(flatten)]
    pub config: ConnectionConfig,
    #[serde(default)]
    pub has_password: bool,
}

pub enum DbPool {
    Postgres(sqlx::postgres::PgPool),
    MySql(sqlx::mysql::MySqlPool),
    Sqlite(sqlx::sqlite::SqlitePool),
}

impl DbPool {
    pub fn dialect(&self) -> Dialect {
        match self {
            DbPool::Postgres(_) => Dialect::Postgres,
            DbPool::MySql(_) => Dialect::MySql,
            DbPool::Sqlite(_) => Dialect::Sqlite,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    Postgres,
    MySql,
    Sqlite,
}

pub fn quote_ident(name: &str, d: Dialect) -> String {
    match d {
        Dialect::Postgres | Dialect::Sqlite => format!("\"{}\"", name.replace('"', "\"\"")),
        Dialect::MySql => format!("`{}`", name.replace('`', "``")),
    }
}

// ---- keyring helpers ----

const KEYRING_SERVICE: &str = "yourminidb";

pub fn keyring_entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, id).map_err(|e| e.to_string())
}

pub fn store_password(id: &str, password: &str) -> Result<(), String> {
    if password.is_empty() {
        let _ = keyring_entry(id)?.delete_credential();
        return Ok(());
    }
    keyring_entry(id)?.set_password(password).map_err(|e| e.to_string())
}

pub fn load_password(id: &str) -> Option<String> {
    keyring_entry(id).ok()?.get_password().ok()
}

pub fn delete_password(id: &str) {
    if let Ok(e) = keyring_entry(id) {
        let _ = e.delete_credential();
    }
}

// ---- config persistence ----

#[derive(Serialize, Deserialize, Default)]
pub struct DiskConfig {
    #[serde(default)]
    pub connections: Vec<ConnectionConfig>,
    #[serde(default)]
    pub settings: Settings,
}

pub fn config_file(dir: &PathBuf) -> PathBuf {
    dir.join("config.json")
}

pub fn load_disk_config(dir: &PathBuf) -> DiskConfig {
    std::fs::read_to_string(config_file(dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression: without keyring's `windows-native` feature the crate silently
    /// falls back to its in-memory mock store on Windows — saves succeed but the
    /// password is gone after restart. This only compiles when the native
    /// backend (keyring::windows) is built in; the mock has no such module.
    #[cfg(target_os = "windows")]
    #[test]
    fn keyring_uses_windows_native_backend() {
        let _ = keyring::windows::default_credential_builder();
    }
}
