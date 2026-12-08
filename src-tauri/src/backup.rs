use crate::state::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

// ---- Option structs (map 1:1 to UI) ----

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PgDumpOptions {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub database: String,
    /// "custom" | "plain" | "directory" | "tar"
    pub format: String,
    pub compression: Option<u8>,
    pub jobs: Option<u32>,
    pub single_transaction: bool,
    pub quick: bool,
    /// Some(true)=--lock-tables, Some(false)=--skip-lock-tables, None=omit
    pub lock_tables: Option<bool>,
    pub schemas: Vec<String>,
    pub tables: Vec<String>,
    pub schema_only: bool,
    pub data_only: bool,
    pub clean: bool,
    pub if_exists: bool,
    pub create: bool,
    pub no_owner: bool,
    pub no_privileges: bool,
    pub no_tablespaces: bool,
    pub no_comments: bool,
    pub routines: bool,
    pub triggers: bool,
    pub events: bool,
    pub column_inserts: bool,
    pub extended_insert: Option<bool>,
    pub disable_triggers: bool,
    pub verbose: bool,
    pub extra_flags: String,
    pub output_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PgRestoreOptions {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub database: String,
    /// "custom" | "plain" | "directory" | "tar"
    pub format: String,
    pub jobs: Option<u32>,
    pub clean: bool,
    pub if_exists: bool,
    pub no_owner: bool,
    pub no_privileges: bool,
    pub schema_only: bool,
    pub data_only: bool,
    pub schemas: Vec<String>,
    pub tables: Vec<String>,
    pub verbose: bool,
    pub extra_flags: String,
    pub input_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MysqlDumpOptions {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub database: String,
    pub schemas: Vec<String>,
    pub tables: Vec<String>,
    pub single_transaction: bool,
    pub quick: bool,
    pub lock_tables: Option<bool>,
    pub schema_only: bool,
    pub data_only: bool,
    pub no_owner: bool,
    pub no_privileges: bool,
    pub no_tablespaces: bool,
    pub no_comments: bool,
    pub routines: bool,
    pub triggers: bool,
    pub events: bool,
    pub column_inserts: bool,
    pub extended_insert: Option<bool>,
    pub disable_triggers: bool,
    pub verbose: bool,
    pub extra_flags: String,
    pub output_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MysqlRestoreOptions {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub database: String,
    pub verbose: bool,
    pub extra_flags: String,
    pub input_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SqliteBackupOptions {
    pub source_path: String,
    pub output_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ExecuteSqlOptions {
    pub db_type: String,          // "postgres" | "mysql" | "sqlite"
    pub host: String,
    pub port: Option<u16>,
    pub username: String,
    pub database: String,         // pg/mysql target; "" for sqlite
    pub schema: Option<String>,   // postgres only
    pub path: String,             // sqlite db file; "" otherwise
    pub input_path: String,
    pub extra_flags: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BackupJobSpec {
    PgDump(PgDumpOptions),
    PgRestore(PgRestoreOptions),
    MysqlDump(MysqlDumpOptions),
    MysqlRestore(MysqlRestoreOptions),
    SqliteBackup(SqliteBackupOptions),
    ExecuteSql(ExecuteSqlOptions),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartedJob {
    pub job_id: String,
    pub preview: String,
}

// ---- Binary resolution ----

pub fn resolve_binary(settings: &Settings, key: &str, default_name: &str) -> String {
    let custom = match key {
        "pg_dump" => &settings.pg_dump,
        "pg_restore" => &settings.pg_restore,
        "mysqldump" => &settings.mysqldump,
        "mysql" => &settings.mysql,
        "sqlite3" => &settings.sqlite3,
        "psql" => "", // no Settings field; PATH lookup only
        _ => "",
    };
    if !custom.trim().is_empty() {
        return custom.trim().to_string();
    }
    which::which(default_name)
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| default_name.to_string())
}

fn split_extra(extra: &str) -> Vec<String> {
    // naive whitespace split; enough for typical flags like --flag=value
    extra
        .split_whitespace()
        .map(|s| s.to_string())
        .collect()
}

fn format_flag(fmt: &str) -> &'static str {
    match fmt {
        "custom" => "-Fc",
        "plain" => "-Fp",
        "directory" => "-Fd",
        "tar" => "-Ft",
        _ => "-Fc",
    }
}

pub fn build_command(
    settings: &Settings,
    spec: &BackupJobSpec,
    password: &str,
) -> Result<(String, Vec<String>, HashMap<String, String>), String> {
    let mut env: HashMap<String, String> = HashMap::new();
    match spec {
        BackupJobSpec::PgDump(o) => {
            let bin = resolve_binary(settings, "pg_dump", "pg_dump");
            let mut args: Vec<String> = vec![
                "-h".into(),
                o.host.clone(),
                "-p".into(),
                o.port.to_string(),
                "-U".into(),
                o.username.clone(),
                format_flag(&o.format).into(),
            ];
            if let Some(c) = o.compression {
                args.push("-Z".into());
                args.push(c.to_string());
            }
            if let Some(j) = o.jobs {
                if j > 0 {
                    args.push("-j".into());
                    args.push(j.to_string());
                }
            }
            if o.single_transaction {
                args.push("--single-transaction".into());
            }
            if o.quick {
                args.push("--quick".into());
            }
            match o.lock_tables {
                Some(true) => args.push("--lock-tables".into()),
                Some(false) => args.push("--skip-lock-tables".into()),
                None => {}
            }
            for s in &o.schemas {
                args.push("-n".into());
                args.push(s.clone());
            }
            if o.tables.is_empty() {
                // no -t filters
            } else {
                // Bare -t names resolve via search_path, not -n schemas — qualify when known.
                for t in &o.tables {
                    if t.contains('.') || o.schemas.is_empty() {
                        args.push("-t".into());
                        args.push(t.clone());
                    } else {
                        for s in &o.schemas {
                            args.push("-t".into());
                            args.push(format!("{s}.{t}"));
                        }
                    }
                }
            }
            if o.schema_only {
                args.push("--schema-only".into());
            }
            if o.data_only {
                args.push("--data-only".into());
            }
            if o.clean {
                args.push("--clean".into());
            }
            if o.if_exists {
                args.push("--if-exists".into());
            }
            if o.create {
                args.push("--create".into());
            }
            if o.no_owner {
                args.push("--no-owner".into());
            }
            if o.no_privileges {
                args.push("--no-acl".into());
            }
            if o.no_tablespaces {
                args.push("--no-tablespaces".into());
            }
            if o.no_comments {
                args.push("--no-comments".into());
            }
            if o.routines {
                args.push("--routine".into());
            }
            if o.triggers {
                args.push("--trigger".into());
            }
            if o.events {
                args.push("--events".into());
            }
            if o.column_inserts {
                args.push("--column-inserts".into());
            }
            match o.extended_insert {
                Some(true) => {}
                Some(false) => args.push("--no-extended-insert".into()),
                None => {}
            }
            if o.disable_triggers {
                args.push("--disable-triggers".into());
            }
            if o.verbose {
                args.push("--verbose".into());
            }
            args.extend(split_extra(&o.extra_flags));
            args.push("-f".into());
            args.push(o.output_path.clone());
            args.push(o.database.clone());
            env.insert("PGPASSWORD".into(), password.to_string());
            Ok((bin, args, env))
        }
        BackupJobSpec::PgRestore(o) => {
            let bin = resolve_binary(settings, "pg_restore", "pg_restore");
            let mut args: Vec<String> = vec![
                "-h".into(),
                o.host.clone(),
                "-p".into(),
                o.port.to_string(),
                "-U".into(),
                o.username.clone(),
                "-d".into(),
                o.database.clone(),
                format_flag(&o.format).into(),
            ];
            if let Some(j) = o.jobs {
                if j > 0 {
                    args.push("-j".into());
                    args.push(j.to_string());
                }
            }
            if o.clean {
                args.push("--clean".into());
            }
            if o.if_exists {
                args.push("--if-exists".into());
            }
            if o.no_owner {
                args.push("--no-owner".into());
            }
            if o.no_privileges {
                args.push("--no-acl".into());
            }
            if o.schema_only {
                args.push("--schema-only".into());
            }
            if o.data_only {
                args.push("--data-only".into());
            }
            for s in &o.schemas {
                args.push("-n".into());
                args.push(s.clone());
            }
            for t in &o.tables {
                if t.contains('.') || o.schemas.is_empty() {
                    args.push("-t".into());
                    args.push(t.clone());
                } else {
                    for s in &o.schemas {
                        args.push("-t".into());
                        args.push(format!("{s}.{t}"));
                    }
                }
            }
            if o.verbose {
                args.push("--verbose".into());
            }
            args.extend(split_extra(&o.extra_flags));
            args.push(o.input_path.clone());
            env.insert("PGPASSWORD".into(), password.to_string());
            Ok((bin, args, env))
        }
        BackupJobSpec::MysqlDump(o) => {
            let bin = resolve_binary(settings, "mysqldump", "mysqldump");
            let mut args: Vec<String> = vec![
                "-h".into(),
                o.host.clone(),
                "-P".into(),
                o.port.to_string(),
                "-u".into(),
                o.username.clone(),
            ];
            if o.single_transaction {
                args.push("--single-transaction".into());
            }
            if o.quick {
                args.push("--quick".into());
            }
            match o.lock_tables {
                Some(true) => args.push("--lock-tables".into()),
                Some(false) => args.push("--skip-lock-tables".into()),
                None => {}
            }
            if o.schema_only {
                args.push("--no-data".into());
            }
            if o.data_only {
                args.push("--no-create-info".into());
            }
            if o.no_owner {
                args.push("--no-set-names".into()); // closest common flag; owner n/a
            }
            if o.no_privileges {
                args.push("--no-create-db".into());
            }
            if o.no_tablespaces {
                args.push("--no-tablespaces".into());
            }
            if o.no_comments {
                args.push("--skip-comments".into());
            }
            if o.routines {
                args.push("--routines".into());
            }
            if o.triggers {
                args.push("--triggers".into());
            }
            if o.events {
                args.push("--events".into());
            }
            if o.column_inserts {
                args.push("--complete-insert".into());
            }
            match o.extended_insert {
                Some(true) => args.push("--extended-insert".into()),
                Some(false) => args.push("--skip-extended-insert".into()),
                None => {}
            }
            if o.disable_triggers {
                args.push("--skip-triggers".into());
            }
            if o.verbose {
                args.push("--verbose".into());
            }
            args.extend(split_extra(&o.extra_flags));
            args.push("--result-file".into());
            args.push(o.output_path.clone());
            // database list: explicit schemas or the selected database
            if !o.schemas.is_empty() {
                args.push("--databases".into());
                args.extend(o.schemas.iter().cloned());
            } else {
                args.push(o.database.clone());
                args.extend(o.tables.iter().cloned());
            }
            env.insert("MYSQL_PWD".into(), password.to_string());
            Ok((bin, args, env))
        }
        BackupJobSpec::MysqlRestore(o) => {
            let bin = resolve_binary(settings, "mysql", "mysql");
            let mut args: Vec<String> = vec![
                "-h".into(),
                o.host.clone(),
                "-P".into(),
                o.port.to_string(),
                "-u".into(),
                o.username.clone(),
            ];
            if o.verbose {
                args.push("--verbose".into());
            }
            args.extend(split_extra(&o.extra_flags));
            args.push(o.database.clone());
            env.insert("MYSQL_PWD".into(), password.to_string());
            Ok((bin, args, env))
        }
        BackupJobSpec::SqliteBackup(_) => {
            // Handled natively — no external binary required.
            Ok(("(native rusqlite backup)".into(), vec![], HashMap::new()))
        }
        BackupJobSpec::ExecuteSql(o) => {
            match o.db_type.as_str() {
                "postgres" => {
                    let bin = resolve_binary(settings, "psql", "psql");
                    let mut args: Vec<String> = vec!["-h".into(), o.host.clone()];
                    if let Some(p) = o.port {
                        args.push("-p".into());
                        args.push(p.to_string());
                    }
                    args.push("-U".into());
                    args.push(o.username.clone());
                    args.push("-d".into());
                    args.push(o.database.clone());
                    args.extend(split_extra(&o.extra_flags));
                    args.push("-f".into());
                    args.push(o.input_path.clone());
                    if let Some(schema) = &o.schema {
                        if !is_safe_identifier(schema) {
                            return Err(format!("Unsafe schema identifier: {schema}"));
                        }
                        env.insert("PGOPTIONS".into(), format!("-c search_path={schema}"));
                    }
                    env.insert("PGPASSWORD".into(), password.to_string());
                    Ok((bin, args, env))
                }
                "mysql" => {
                    let bin = resolve_binary(settings, "mysql", "mysql");
                    let mut args: Vec<String> = vec!["-h".into(), o.host.clone()];
                    if let Some(p) = o.port {
                        args.push("-P".into());
                        args.push(p.to_string());
                    }
                    args.push("-u".into());
                    args.push(o.username.clone());
                    args.extend(split_extra(&o.extra_flags));
                    args.push(o.database.clone());
                    env.insert("MYSQL_PWD".into(), password.to_string());
                    Ok((bin, args, env))
                }
                "sqlite" => {
                    let bin = resolve_binary(settings, "sqlite3", "sqlite3");
                    Ok((bin, vec![o.path.clone()], env))
                }
                other => Err(format!("Unsupported db_type for execute_sql: {other}")),
            }
        }
    }
}

fn is_safe_identifier(s: &str) -> bool {
    let mut it = s.chars();
    matches!(it.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && it.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn preview_command(
    settings: &Settings,
    spec: &BackupJobSpec,
    password: &str,
) -> Result<String, String> {
    let (bin, args, env) = build_command(settings, spec, password)?;
    let mut parts = Vec::new();
    for k in env.keys() {
        parts.push(format!("{k}=***"));
    }
    parts.push(quote_for_display(&bin));
    for a in &args {
        parts.push(quote_for_display(a));
    }
    Ok(parts.join(" "))
}

fn quote_for_display(s: &str) -> String {
    if s.is_empty() || s.contains(' ') || s.contains('"') {
        format!("\"{}\"", s.replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

// ---- Job execution ----

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct JobLog {
    pub job_id: String,
    pub stream: String, // "stdout" | "stderr" | "system"
    pub line: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct JobExit {
    pub job_id: String,
    pub code: Option<i32>,
    pub success: bool,
}

pub async fn start_job<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: SharedState,
    password: String,
    spec: BackupJobSpec,
) -> Result<StartedJob, String> {
    let settings = state.settings.read().await.clone();
    let job_id = uuid::Uuid::new_v4().to_string();

    // SQLite: native backup (no child process)
    if let BackupJobSpec::SqliteBackup(o) = &spec {
        let src = o.source_path.clone();
        let dst = o.output_path.clone();
        let jid = job_id.clone();
        let app2 = app.clone();
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        // store cancel flag via jobs map placeholder — use a marker child-less path:
        // For simplicity, run blocking backup to completion; cancel unsupported for sqlite mid-step
        // unless we track the flag. Store flag in a side map keyed by job_id.
        sqlite_cancels().lock().unwrap().insert(jid.clone(), cancel.clone());

        let preview = format!("(native) rusqlite backup: {src} -> {dst}");
        tokio::spawn(async move {
            let _ = app2.emit(
                "job-log",
                JobLog {
                    job_id: jid.clone(),
                    stream: "system".into(),
                    line: format!("Starting SQLite backup: {src} -> {dst}"),
                },
            );
            let cancel2 = cancel.clone();
            let jid2 = jid.clone();
            let app3 = app2.clone();
            let result = tokio::task::spawn_blocking(move || sqlite_backup(&src, &dst, cancel2, &jid2, &app3))
                .await
                .unwrap_or_else(|e| Err(e.to_string()));
            sqlite_cancels().lock().unwrap().remove(&jid);
            let (success, msg) = match result {
                Ok(()) => (true, "SQLite backup completed".to_string()),
                Err(e) if e == "cancelled" => (false, "SQLite backup cancelled".to_string()),
                Err(e) => (false, format!("SQLite backup failed: {e}")),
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

        return Ok(StartedJob {
            job_id,
            preview,
        });
    }

    let (bin, args, env) = build_command(&settings, &spec, &password)?;
    let preview = preview_command(&settings, &spec, &password)?;

    // Some restores pipe the SQL file into stdin (psql uses -f instead).
    let stdin_path = match &spec {
        BackupJobSpec::MysqlRestore(o) => Some(o.input_path.clone()),
        BackupJobSpec::ExecuteSql(o)
            if o.db_type == "mysql" || o.db_type == "sqlite" =>
        {
            Some(o.input_path.clone())
        }
        _ => None,
    };

    let mut cmd = Command::new(&bin);
    cmd.args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if stdin_path.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    for (k, v) in &env {
        cmd.env(k, v);
    }

    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "Failed to spawn `{bin}`: {e}. Set the binary path in Settings if it is not on PATH."
        )
    })?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let mut stdin = child.stdin.take();

    // Stream stdout
    if let Some(stdout) = stdout {
        let app = app.clone();
        let jid = job_id.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = app.emit(
                    "job-log",
                    JobLog {
                        job_id: jid.clone(),
                        stream: "stdout".into(),
                        line,
                    },
                );
            }
        });
    }
    // Stream stderr
    if let Some(stderr) = stderr {
        let app = app.clone();
        let jid = job_id.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = app.emit(
                    "job-log",
                    JobLog {
                        job_id: jid.clone(),
                        stream: "stderr".into(),
                        line,
                    },
                );
            }
        });
    }

    // pipe the SQL file into stdin
    if let Some(path) = stdin_path {
        if let Some(stdin) = stdin.take() {
            tokio::spawn(async move {
                use tokio::io::AsyncWriteExt;
                let data = tokio::fs::read(&path).await.unwrap_or_default();
                let mut stdin = stdin;
                let _ = stdin.write_all(&data).await;
                let _ = stdin.shutdown().await;
            });
        }
    }

    // Wait for exit
    {
        let mut jobs = state.jobs.lock().await;
        jobs.children.insert(job_id.clone(), child);
    }

    let app2 = app.clone();
    let jid = job_id.clone();
    let state2 = state.clone();
    tokio::spawn(async move {
        let status = {
            let mut jobs = state2.jobs.lock().await;
            match jobs.children.get_mut(&jid) {
                Some(child) => child.wait().await.ok(),
                None => None,
            }
        };
        {
            let mut jobs = state2.jobs.lock().await;
            jobs.children.remove(&jid);
        }
        let (code, success) = match status {
            Some(s) => (s.code(), s.success()),
            None => (None, false),
        };
        let _ = app2.emit(
            "job-log",
            JobLog {
                job_id: jid.clone(),
                stream: "system".into(),
                line: if success {
                    format!("Process exited successfully (code {code:?})")
                } else {
                    format!("Process exited with code {code:?}")
                },
            },
        );
        let _ = app2.emit(
            "job-exit",
            JobExit {
                job_id: jid,
                code,
                success,
            },
        );
    });

    Ok(StartedJob {
        job_id,
        preview,
    })
}

pub async fn cancel_job(state: SharedState, job_id: &str) -> Result<(), String> {
    // sqlite cancel flag
    if let Some(flag) = sqlite_cancels().lock().unwrap().get(job_id) {
        flag.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    let mut jobs = state.jobs.lock().await;
    if let Some(child) = jobs.children.get_mut(job_id) {
        child.kill().await.map_err(|e| e.to_string())?;
        Ok(())
    } else if sqlite_cancels().lock().unwrap().contains_key(job_id) {
        Ok(())
    } else if crate::import::try_cancel_import(job_id) {
        Ok(())
    } else {
        Err("Job not found or already finished".into())
    }
}

static SQLITE_CANCELS: std::sync::OnceLock<
    std::sync::Mutex<HashMap<String, std::sync::Arc<std::sync::atomic::AtomicBool>>>,
> = std::sync::OnceLock::new();

fn sqlite_cancels(
) -> &'static std::sync::Mutex<HashMap<String, std::sync::Arc<std::sync::atomic::AtomicBool>>> {
    SQLITE_CANCELS.get_or_init(Default::default)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(db_type: &str) -> ExecuteSqlOptions {
        ExecuteSqlOptions {
            db_type: db_type.into(), host: "h".into(), port: Some(1),
            username: "u".into(), database: "d".into(),
            schema: None, path: String::new(),
            input_path: "/tmp/in.sql".into(), extra_flags: String::new(),
        }
    }

    #[test]
    fn build_command_sets_pgoptions_for_schema() {
        let mut o = opts("postgres");
        o.schema = Some("app".into());
        let (bin, args, env) =
            build_command(&Settings::default(), &BackupJobSpec::ExecuteSql(o), "pw").unwrap();
        assert!(bin.contains("psql"));
        assert_eq!(env.get("PGOPTIONS").map(String::as_str), Some("-c search_path=app"));
        assert_eq!(env.get("PGPASSWORD").map(String::as_str), Some("pw"));
        assert!(args.contains(&"-f".to_string()));
    }

    #[test]
    fn build_command_rejects_unsafe_schema_identifier() {
        let mut o = opts("postgres");
        o.schema = Some("app; drop".into());
        assert!(build_command(&Settings::default(), &BackupJobSpec::ExecuteSql(o), "pw").is_err());
    }

    #[test]
    fn build_command_mysql_and_sqlite_shapes() {
        let (_, args, env) =
            build_command(&Settings::default(), &BackupJobSpec::ExecuteSql(opts("mysql")), "pw").unwrap();
        assert!(args.contains(&"d".to_string()));
        assert_eq!(env.get("MYSQL_PWD").map(String::as_str), Some("pw"));
        let mut o = opts("sqlite");
        o.path = "/x/db.sqlite".into();
        let (_, args, _) =
            build_command(&Settings::default(), &BackupJobSpec::ExecuteSql(o), "").unwrap();
        assert_eq!(args, vec!["/x/db.sqlite".to_string()]);
    }

    #[test]
    fn preview_masks_execute_sql_password() {
        let mut o = opts("postgres");
        o.schema = Some("app".into());
        let p = preview_command(&Settings::default(), &BackupJobSpec::ExecuteSql(o), "hunter2").unwrap();
        assert!(!p.contains("hunter2"));
        assert!(p.contains("***"));
    }
}

fn sqlite_backup<R: tauri::Runtime>(
    src: &str,
    dst: &str,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    job_id: &str,
    app: &AppHandle<R>,
) -> Result<(), String> {
    use rusqlite::backup::Backup;
    use rusqlite::Connection;
    let _ = PathBuf::from(dst);
    let source = Connection::open_with_flags(
        src,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|e| e.to_string())?;
    if let Some(parent) = std::path::Path::new(dst).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut dest = Connection::open(dst).map_err(|e| e.to_string())?;
    let backup = Backup::new(&source, &mut dest).map_err(|e| e.to_string())?;
    // step in chunks so we can honor cancel; Drop finalizes the backup.
    loop {
        if cancel.load(std::sync::atomic::Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        use rusqlite::backup::StepResult;
        match backup.step(64).map_err(|e| e.to_string())? {
            StepResult::Done => break,
            StepResult::More => {
                let p = backup.progress();
                let _ = app.emit(
                    "job-log",
                    JobLog {
                        job_id: job_id.to_string(),
                        stream: "stdout".into(),
                        line: format!(
                            "Backed up {} / {} page(s)…",
                            p.pagecount - p.remaining,
                            p.pagecount
                        ),
                    },
                );
            }
            // Transient — retry after a short pause
            StepResult::Busy | StepResult::Locked => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            _ => {}
        }
    }
    drop(backup);
    Ok(())
}
