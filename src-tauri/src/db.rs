use crate::state::*;
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use sqlx::sqlite::SqlitePoolOptions;
use sqlx::Row;
use std::collections::HashMap;

#[derive(Serialize, Clone, Debug)]
pub struct FkRef {
    pub table: String,
    pub schema: Option<String>,
    pub database: Option<String>,
    /// all local cols of the constraint, includes this column
    pub local_columns: Vec<String>,
    /// parallel to local_columns
    pub ref_columns: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct ColumnMeta {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub primary_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fk: Option<FkRef>,
}

#[derive(serde::Deserialize, Serialize, Clone, Debug)]
pub struct FkFilter {
    pub columns: Vec<String>,
    pub values: Vec<Value>,
}

#[derive(Serialize, Clone, Debug)]
pub struct TableMeta {
    pub name: String,
    pub schema: Option<String>,
    pub kind: String,
    #[serde(default)]
    pub comment: String,
}

/// One read-only property row for the object-view properties form.
#[derive(Serialize, Clone, Debug)]
pub struct PropItem {
    pub label: String,
    pub value: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct SchemaMeta {
    pub name: String,
    pub comment: String,
}

#[derive(serde::Deserialize, Serialize, Clone, Debug)]
pub struct SortCol {
    pub column: String,
    pub desc: bool,
}

#[derive(serde::Deserialize, Serialize, Clone, Debug)]
pub struct QueryRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub schema: Option<String>,
    pub table: String,
    /// 1-based page index
    pub page: u64,
    /// None or 0 = fetch all rows (no LIMIT)
    pub page_size: Option<u64>,
    #[serde(default)]
    pub sort: Vec<SortCol>,
    /// Optional WHERE fragment (leading WHERE optional)
    #[serde(default)]
    pub filter: String,
    /// FK navigation filter: rows whose FK columns match these values
    #[serde(default)]
    pub fk: Option<FkFilter>,
}

#[derive(Serialize, Clone, Debug)]
pub struct QueryResult {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<Value>>,
    pub page: u64,
    pub page_size: Option<u64>,
    pub has_more: bool,
}

pub async fn build_pool(cfg: &ConnectionConfig) -> Result<DbPool, String> {
    match cfg.db_type.as_str() {
        "postgres" => {
            let url = pg_url(cfg);
            let pool = PgPoolOptions::new()
                .max_connections(5)
                .acquire_timeout(std::time::Duration::from_secs(10))
                .connect(&url)
                .await
                .map_err(|e| e.to_string())?;
            Ok(DbPool::Postgres(pool))
        }
        "mysql" => {
            let url = mysql_url(cfg);
            let pool = sqlx::mysql::MySqlPoolOptions::new()
                .max_connections(5)
                .acquire_timeout(std::time::Duration::from_secs(10))
                .connect(&url)
                .await
                .map_err(|e| e.to_string())?;
            Ok(DbPool::MySql(pool))
        }
        "sqlite" => {
            if cfg.path.is_empty() {
                return Err("SQLite path is required".into());
            }
            let opts = sqlx::sqlite::SqliteConnectOptions::new()
                .filename(&cfg.path)
                .create_if_missing(true);
            let pool = SqlitePoolOptions::new()
                .max_connections(5)
                .connect_with(opts)
                .await
                .map_err(|e| e.to_string())?;
            Ok(DbPool::Sqlite(pool))
        }
        other => Err(format!("Unsupported database type: {other}")),
    }
}

fn pg_url(cfg: &ConnectionConfig) -> String {
    let pw = cfg.password.clone().unwrap_or_default();
    let user = percent_encode(&cfg.username);
    let enc = percent_encode(&pw);
    let db = if cfg.database.is_empty() {
        cfg.username.clone()
    } else {
        cfg.database.clone()
    };
    let host = if cfg.host.is_empty() { "localhost" } else { &cfg.host };
    let port = cfg.port.unwrap_or(5432);
    let mut url = format!("postgres://{user}:{enc}@{host}:{port}/{db}");
    if !cfg.ssl_mode.is_empty() {
        url.push_str(&format!("?sslmode={}", cfg.ssl_mode));
    }
    url
}

fn mysql_url(cfg: &ConnectionConfig) -> String {
    let pw = cfg.password.clone().unwrap_or_default();
    let user = percent_encode(&cfg.username);
    let enc = percent_encode(&pw);
    let host = if cfg.host.is_empty() { "localhost" } else { &cfg.host };
    let port = cfg.port.unwrap_or(3306);
    if cfg.database.is_empty() {
        format!("mysql://{user}:{enc}@{host}:{port}")
    } else {
        format!("mysql://{user}:{enc}@{host}:{port}/{}", cfg.database)
    }
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub async fn list_databases(pool: &DbPool) -> Result<Vec<String>, String> {
    match pool {
        DbPool::Postgres(p) => {
            let rows = sqlx::query(
                "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
            )
            .fetch_all(p)
            .await
            .map_err(|e| e.to_string())?;
            Ok(rows.iter().map(|r| r.get::<String, _>("datname")).collect())
        }
        DbPool::MySql(p) => {
            let rows = sqlx::query("SHOW DATABASES")
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?;
            // SHOW DATABASES returns VARBINARY on MySQL 8 — decode as bytes.
            Ok(rows
                .iter()
                .filter_map(|r| r.try_get::<Vec<u8>, _>(0).ok())
                .map(|b| String::from_utf8_lossy(&b).into_owned())
                .filter(|d| {
                    !matches!(
                        d.as_str(),
                        "information_schema" | "mysql" | "performance_schema" | "sys"
                    )
                })
                .collect())
        }
        DbPool::Sqlite(_) => Ok(vec!["main".into()]),
    }
}

pub async fn list_schemas(
    pool: &DbPool,
    database: Option<&str>,
) -> Result<Vec<SchemaMeta>, String> {
    match pool {
        DbPool::Postgres(p) => {
            let rows = sqlx::query(
                "SELECT ns.nspname AS name, COALESCE(obj_description(ns.oid), '') AS comment \
                 FROM pg_namespace ns \
                 JOIN information_schema.schemata s ON s.schema_name = ns.nspname \
                 WHERE ns.nspname NOT IN ('pg_catalog','information_schema') \
                 ORDER BY ns.nspname",
            )
            .fetch_all(p)
            .await
            .map_err(|e| e.to_string())?;
            Ok(rows
                .iter()
                .map(|r| SchemaMeta {
                    name: r.get("name"),
                    comment: r.get("comment"),
                })
                .collect())
        }
        DbPool::MySql(_) => {
            let _ = database;
            Ok(list_databases(pool)
                .await?
                .into_iter()
                .map(|name| SchemaMeta {
                    name,
                    comment: String::new(),
                })
                .collect())
        }
        DbPool::Sqlite(_) => Ok(vec![SchemaMeta {
            name: "main".into(),
            comment: String::new(),
        }]),
    }
}

pub async fn list_tables(
    pool: &DbPool,
    database: Option<&str>,
    schema: Option<&str>,
) -> Result<Vec<TableMeta>, String> {
    match pool {
        DbPool::Postgres(p) => {
            let schema = schema.unwrap_or("public");
            // Same set as pg_tables (r,p) ∪ pg_views (v); pg_class join adds comments.
            let rows = sqlx::query(
                "SELECT c.relname AS name, \
                        CASE WHEN c.relkind = 'v' THEN 'view' ELSE 'table' END AS kind, \
                        COALESCE(obj_description(c.oid), '') AS comment \
                 FROM pg_class c \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relkind IN ('r','p','v') \
                 ORDER BY c.relname",
            )
            .bind(schema)
            .fetch_all(p)
            .await
            .map_err(|e| e.to_string())?;
            Ok(rows
                .iter()
                .map(|r| TableMeta {
                    name: r.get("name"),
                    schema: Some(schema.to_string()),
                    kind: r.get("kind"),
                    comment: r.get("comment"),
                })
                .collect())
        }
        DbPool::MySql(p) => {
            let db = database.filter(|d| !d.is_empty());
            // CAST: MySQL 8 returns ENUM table_type as BINARY to sqlx.
            let rows = if let Some(db) = db {
                sqlx::query(
                    "SELECT CAST(table_name AS CHAR) AS name, CAST(table_type AS CHAR) AS kind, \
                            CAST(table_comment AS CHAR) AS comment \
                     FROM information_schema.tables WHERE table_schema = ? \
                     ORDER BY table_name",
                )
                .bind(db)
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?
            } else {
                sqlx::query(
                    "SELECT CAST(table_name AS CHAR) AS name, CAST(table_type AS CHAR) AS kind, \
                            CAST(table_comment AS CHAR) AS comment \
                     FROM information_schema.tables \
                     WHERE table_schema = DATABASE() ORDER BY table_name",
                )
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?
            };
            Ok(rows
                .iter()
                .map(|r| {
                    let kind_raw: String = r.get("kind");
                    let kind = if kind_raw.to_uppercase().contains("VIEW") {
                        "view"
                    } else {
                        "table"
                    };
                    TableMeta {
                        name: r.get("name"),
                        schema: db.map(|d| d.to_string()),
                        kind: kind.into(),
                        comment: r.get("comment"),
                    }
                })
                .collect())
        }
        DbPool::Sqlite(p) => {
            let rows = sqlx::query(
                "SELECT name, type FROM sqlite_master \
                 WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' \
                 ORDER BY name",
            )
            .fetch_all(p)
            .await
            .map_err(|e| e.to_string())?;
            Ok(rows
                .iter()
                .map(|r| TableMeta {
                    name: r.get("name"),
                    schema: Some("main".into()),
                    kind: r.get("type"),
                    comment: String::new(),
                })
                .collect())
        }
    }
}

pub async fn database_properties(pool: &DbPool, database: &str) -> Result<Vec<PropItem>, String> {
    match pool {
        DbPool::Postgres(p) => {
            let row = sqlx::query(
                "SELECT pg_get_userbyid(datdba), pg_encoding_to_char(encoding), \
                        datcollate, datctype, shobj_description(oid,'pg_database') \
                 FROM pg_database WHERE datname=$1",
            )
            .bind(database)
            .fetch_optional(p)
            .await
            .map_err(|e| e.to_string())?;
            Ok(match row {
                Some(r) => vec![
                    PropItem {
                        label: "Owner".into(),
                        value: r.get(0),
                    },
                    PropItem {
                        label: "Encoding".into(),
                        value: r.get(1),
                    },
                    PropItem {
                        label: "Collation".into(),
                        value: r.get(2),
                    },
                    PropItem {
                        label: "CTYPE".into(),
                        value: r.get(3),
                    },
                    PropItem {
                        label: "Comment".into(),
                        // NULL when no comment has been set.
                        value: r.get::<Option<String>, _>(4).unwrap_or_default(),
                    },
                ],
                None => vec![],
            })
        }
        DbPool::MySql(p) => {
            let row = sqlx::query(
                "SELECT CAST(default_character_set_name AS CHAR), \
                        CAST(default_collation_name AS CHAR) \
                 FROM information_schema.schemata WHERE schema_name = ?",
            )
            .bind(database)
            .fetch_optional(p)
            .await
            .map_err(|e| e.to_string())?;
            Ok(match row {
                Some(r) => vec![
                    PropItem {
                        label: "Charset".into(),
                        value: r.get(0),
                    },
                    PropItem {
                        label: "Collation".into(),
                        value: r.get(1),
                    },
                ],
                None => vec![],
            })
        }
        DbPool::Sqlite(p) => {
            let ps = sqlx::query("PRAGMA page_size")
                .fetch_one(p)
                .await
                .map_err(|e| e.to_string())?;
            let jm = sqlx::query("PRAGMA journal_mode")
                .fetch_one(p)
                .await
                .map_err(|e| e.to_string())?;
            let page_size: i64 = ps.get(0);
            let mode: String = jm.get(0);
            Ok(vec![
                PropItem {
                    label: "Page size".into(),
                    value: page_size.to_string(),
                },
                PropItem {
                    label: "Journal mode".into(),
                    value: mode,
                },
            ])
        }
    }
}

pub async fn schema_properties(pool: &DbPool, schema: &str) -> Result<Vec<PropItem>, String> {
    match pool {
        DbPool::Postgres(p) => {
            let row = sqlx::query(
                "SELECT pg_get_userbyid(nspowner), obj_description(oid) \
                 FROM pg_namespace WHERE nspname=$1",
            )
            .bind(schema)
            .fetch_optional(p)
            .await
            .map_err(|e| e.to_string())?;
            Ok(match row {
                Some(r) => vec![
                    PropItem {
                        label: "Owner".into(),
                        value: r.get(0),
                    },
                    PropItem {
                        label: "Comment".into(),
                        value: r.get::<Option<String>, _>(1).unwrap_or_default(),
                    },
                ],
                None => vec![],
            })
        }
        _ => Err("Schema properties only supported for PostgreSQL".into()),
    }
}

pub async fn get_table_metadata(
    pool: &DbPool,
    database: Option<&str>,
    schema: Option<&str>,
    table: &str,
) -> Result<Vec<ColumnMeta>, String> {
    match pool {
        DbPool::Postgres(p) => {
            let schema = schema.unwrap_or("public");
            let rows = sqlx::query(
                "SELECT c.column_name, c.data_type, c.is_nullable, \
                        (pk.column_name IS NOT NULL) AS is_pk \
                 FROM information_schema.columns c \
                 LEFT JOIN ( \
                    SELECT kcu.column_name \
                    FROM information_schema.table_constraints tc \
                    JOIN information_schema.key_column_usage kcu \
                      ON tc.constraint_name = kcu.constraint_name \
                     AND tc.table_schema = kcu.table_schema \
                    WHERE tc.constraint_type = 'PRIMARY KEY' \
                      AND tc.table_schema = $1 AND tc.table_name = $2 \
                 ) pk ON pk.column_name = c.column_name \
                 WHERE c.table_schema = $1 AND c.table_name = $2 \
                 ORDER BY c.ordinal_position",
            )
            .bind(schema)
            .bind(table)
            .fetch_all(p)
            .await
            .map_err(|e| e.to_string())?;
            let mut cols: Vec<ColumnMeta> = rows
                .iter()
                .map(|r| ColumnMeta {
                    name: r.get("column_name"),
                    data_type: r.get("data_type"),
                    nullable: r.get::<String, _>("is_nullable").eq_ignore_ascii_case("YES"),
                    primary_key: r.get("is_pk"),
                    fk: None,
                })
                .collect();

            // FK side: join referential_constraints to key_column_usage twice —
            // local side on the FK constraint, ref side on the unique constraint.
            let fk_rows = sqlx::query(
                "SELECT kcu.constraint_name, \
                        kcu.column_name AS local_column, \
                        kcu2.table_name AS ref_table, \
                        kcu2.table_schema AS ref_schema, \
                        kcu2.column_name AS ref_column \
                 FROM information_schema.referential_constraints rc \
                 JOIN information_schema.key_column_usage kcu \
                   ON kcu.constraint_name = rc.constraint_name \
                  AND kcu.constraint_schema = rc.constraint_schema \
                 JOIN information_schema.key_column_usage kcu2 \
                   ON kcu2.constraint_name = rc.unique_constraint_name \
                  AND kcu2.constraint_schema = rc.unique_constraint_schema \
                  AND kcu2.ordinal_position = kcu.position_in_unique_constraint \
                 WHERE kcu.table_schema = $1 AND kcu.table_name = $2 \
                 ORDER BY kcu.constraint_name, kcu.ordinal_position",
            )
            .bind(schema)
            .bind(table)
            .fetch_all(p)
            .await
            .map_err(|e| e.to_string())?;
            let entries: Vec<_> = fk_rows
                .iter()
                .map(|r| {
                    (
                        r.get::<String, _>("constraint_name"),
                        r.get::<String, _>("local_column"),
                        r.get::<String, _>("ref_column"),
                        r.get::<String, _>("ref_table"),
                        r.get::<String, _>("ref_schema"),
                    )
                })
                .collect();
            attach_fks(&mut cols, &fk_map(entries, Dialect::Postgres));
            Ok(cols)
        }
        DbPool::MySql(p) => {
            let db = database.filter(|d| !d.is_empty());
            // CAST: ENUM is_nullable/column_key decode as BINARY under sqlx.
            let rows = if let Some(db) = db {
                sqlx::query(
                    "SELECT CAST(column_name AS CHAR) AS column_name, \
                     CAST(data_type AS CHAR) AS data_type, \
                     CAST(is_nullable AS CHAR) AS is_nullable, \
                     CAST(column_key AS CHAR) AS column_key \
                     FROM information_schema.columns \
                     WHERE table_schema = ? AND table_name = ? \
                     ORDER BY ordinal_position",
                )
                .bind(db)
                .bind(table)
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?
            } else {
                sqlx::query(
                    "SELECT CAST(column_name AS CHAR) AS column_name, \
                     CAST(data_type AS CHAR) AS data_type, \
                     CAST(is_nullable AS CHAR) AS is_nullable, \
                     CAST(column_key AS CHAR) AS column_key \
                     FROM information_schema.columns \
                     WHERE table_schema = DATABASE() AND table_name = ? \
                     ORDER BY ordinal_position",
                )
                .bind(table)
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?
            };
            let mut cols: Vec<ColumnMeta> = rows
                .iter()
                .map(|r| ColumnMeta {
                    name: r.get("column_name"),
                    data_type: r.get("data_type"),
                    nullable: r.get::<String, _>("is_nullable").eq_ignore_ascii_case("YES"),
                    primary_key: r.get::<String, _>("column_key") == "PRI",
                    fk: None,
                })
                .collect();

            // FK side: local columns from kcu, ref side via referenced_* columns.
            // CAST: information_schema strings decode as BINARY under sqlx.
            let fk_sql = if db.is_some() {
                "SELECT CAST(kcu.constraint_name AS CHAR) AS constraint_name, \
                        CAST(kcu.column_name AS CHAR) AS local_column, \
                        CAST(kcu.referenced_table_name AS CHAR) AS ref_table, \
                        CAST(kcu.referenced_table_schema AS CHAR) AS ref_schema, \
                        CAST(kcu.referenced_column_name AS CHAR) AS ref_column \
                 FROM information_schema.referential_constraints rc \
                 JOIN information_schema.key_column_usage kcu \
                   ON kcu.constraint_name = rc.constraint_name \
                  AND kcu.constraint_schema = rc.constraint_schema \
                 WHERE kcu.table_schema = ? AND kcu.table_name = ? \
                 ORDER BY kcu.constraint_name, kcu.ordinal_position"
            } else {
                "SELECT CAST(kcu.constraint_name AS CHAR) AS constraint_name, \
                        CAST(kcu.column_name AS CHAR) AS local_column, \
                        CAST(kcu.referenced_table_name AS CHAR) AS ref_table, \
                        CAST(kcu.referenced_table_schema AS CHAR) AS ref_schema, \
                        CAST(kcu.referenced_column_name AS CHAR) AS ref_column \
                 FROM information_schema.referential_constraints rc \
                 JOIN information_schema.key_column_usage kcu \
                   ON kcu.constraint_name = rc.constraint_name \
                  AND kcu.constraint_schema = rc.constraint_schema \
                 WHERE kcu.table_schema = DATABASE() AND kcu.table_name = ? \
                 ORDER BY kcu.constraint_name, kcu.ordinal_position"
            };
            let fk_rows = if let Some(db) = db {
                sqlx::query(fk_sql).bind(db).bind(table)
            } else {
                sqlx::query(fk_sql).bind(table)
            };
            let fk_rows = fk_rows.fetch_all(p).await.map_err(|e| e.to_string())?;
            let entries: Vec<_> = fk_rows
                .iter()
                .map(|r| {
                    (
                        r.get::<String, _>("constraint_name"),
                        r.get::<String, _>("local_column"),
                        r.get::<String, _>("ref_column"),
                        r.get::<String, _>("ref_table"),
                        r.get::<String, _>("ref_schema"),
                    )
                })
                .collect();
            attach_fks(&mut cols, &fk_map(entries, Dialect::MySql));
            Ok(cols)
        }
        DbPool::Sqlite(p) => {
            let q = quote_ident(table, Dialect::Sqlite);
            let rows = sqlx::query(&format!("PRAGMA table_info({q})"))
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?;
            let mut cols: Vec<ColumnMeta> = rows
                .iter()
                .map(|r| ColumnMeta {
                    name: r.get("name"),
                    data_type: r.get::<String, _>("type").to_uppercase(),
                    nullable: r.get::<i64, _>("notnull") == 0,
                    primary_key: r.get::<i64, _>("pk") > 0,
                    fk: None,
                })
                .collect();

            let fk_rows = sqlx::query(&format!("PRAGMA foreign_key_list({q})"))
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?;
            // `to` is NULL when the FK targets the parent's implicit PK.
            let mut raw: Vec<(i64, i64, String, String, String, String)> = Vec::new();
            for r in &fk_rows {
                raw.push((
                    r.get("id"),
                    r.get("seq"),
                    r.get("table"),
                    r.get("from"),
                    r.get::<Option<String>, _>("to").unwrap_or_default(),
                    "main".into(),
                ));
            }
            raw.sort_by_key(|(id, seq, ..)| (*id, *seq));
            let entries: Vec<_> = raw
                .into_iter()
                .map(|(id, _, reft, local, refc, refs)| (format!("#{id}"), local, refc, reft, refs))
                .collect();
            attach_fks(&mut cols, &fk_map(entries, Dialect::Sqlite));
            Ok(cols)
        }
    }
}

/// Render an FK filter as a SQL boolean expression, e.g. `"id" = 'x'`.
fn fk_predicate(fk: &FkFilter, d: Dialect) -> Result<String, String> {
    if fk.columns.is_empty() || fk.columns.len() != fk.values.len() {
        return Err("FK filter columns/values mismatch".into());
    }
    let mut parts = Vec::with_capacity(fk.columns.len());
    for (col, val) in fk.columns.iter().zip(&fk.values) {
        let lit = match val {
            Value::Null => return Err("FK filter values must not be null".into()),
            Value::Bool(b) => match d {
                Dialect::Postgres => {
                    if *b {
                        "TRUE"
                    } else {
                        "FALSE"
                    }
                }
                _ => {
                    if *b {
                        "1"
                    } else {
                        "0"
                    }
                }
            }
            .to_string(),
            Value::Number(n) => n.to_string(),
            Value::String(s) => {
                let esc = match d {
                    Dialect::MySql => s.replace('\\', "\\\\").replace('\'', "''"),
                    _ => s.replace('\'', "''"),
                };
                format!("'{esc}'")
            }
            _ => return Err("FK filter values must be scalar".into()),
        };
        parts.push(format!("{} = {}", quote_ident(col, d), lit));
    }
    Ok(parts.join(" AND "))
}

/// Group (constraint, local_col, ref_col, ref_table, ref_schema) rows into a
/// local-column -> FkRef map. Rows must arrive ordered within each constraint.
fn fk_map(
    entries: Vec<(String, String, String, String, String)>,
    d: Dialect,
) -> HashMap<String, FkRef> {
    let mut groups: Vec<(String, String, String, Vec<(String, String)>)> = Vec::new();
    for (cname, local, refc, reft, refs) in entries {
        match groups.iter_mut().find(|g| g.0 == cname) {
            Some(g) => g.3.push((local, refc)),
            None => groups.push((cname, reft, refs, vec![(local, refc)])),
        }
    }
    let mut out = HashMap::new();
    for (_, reft, refs, pairs) in groups {
        let (locals, refcols): (Vec<_>, Vec<_>) = pairs.into_iter().unzip();
        let (schema, database) = match d {
            Dialect::Postgres | Dialect::Sqlite => (Some(refs), None),
            Dialect::MySql => (None, Some(refs)),
        };
        let shell = FkRef {
            table: reft,
            schema,
            database,
            local_columns: locals.clone(),
            ref_columns: refcols,
        };
        for lc in locals {
            out.insert(lc, shell.clone());
        }
    }
    out
}

fn attach_fks(cols: &mut [ColumnMeta], map: &HashMap<String, FkRef>) {
    for c in cols {
        if let Some(f) = map.get(&c.name) {
            c.fk = Some(f.clone());
        }
    }
}

/// Build SELECT statement. Returns (sql, fetch_limit) where fetch_limit is
/// page_size+1 when paginating (to probe has_more), or None for all rows.
fn build_select(req: &QueryRequest, d: Dialect) -> Result<(String, Option<u64>), String> {
    if req.table.is_empty() {
        return Err("Table name is required".into());
    }
    if req.filter.contains(';') {
        return Err("Filter must not contain semicolons".into());
    }

    let schema_part = match (d, req.schema.as_deref().filter(|s| !s.is_empty())) {
        (Dialect::Postgres, Some(s)) => format!("{}.", quote_ident(s, d)),
        (Dialect::MySql, _) => match req.database.as_deref().filter(|x| !x.is_empty()) {
            Some(db) => format!("{}.", quote_ident(db, d)),
            None => String::new(),
        },
        _ => String::new(),
    };
    let table_ref = format!("{schema_part}{}", quote_ident(&req.table, d));
    let mut sql = format!("SELECT * FROM {table_ref}");

    let mut conds: Vec<String> = Vec::new();
    if let Some(f) = &req.fk {
        conds.push(format!("({})", fk_predicate(f, d)?));
    }
    let filter = req.filter.trim();
    if !filter.is_empty() {
        let body = if filter.len() >= 5 && filter[..5].eq_ignore_ascii_case("WHERE") {
            filter[5..].trim()
        } else {
            filter
        };
        if !body.is_empty() {
            conds.push(format!("({body})"));
        }
    }
    if !conds.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&conds.join(" AND "));
    }

    if !req.sort.is_empty() {
        let mut parts = Vec::new();
        for s in &req.sort {
            if s.column.is_empty() || s.column.contains(';') {
                return Err("Invalid sort column".into());
            }
            parts.push(format!(
                "{} {}",
                quote_ident(&s.column, d),
                if s.desc { "DESC" } else { "ASC" }
            ));
        }
        sql.push_str(" ORDER BY ");
        sql.push_str(&parts.join(", "));
    }

    let page_size = req.page_size.unwrap_or(0);
    if page_size == 0 {
        return Ok((sql, None));
    }
    Ok((sql, Some(page_size + 1)))
}

pub async fn query_data(pool: &DbPool, req: &QueryRequest) -> Result<QueryResult, String> {
    let d = pool.dialect();
    let (sql, fetch_limit) = build_select(req, d)?;
    let page = req.page.max(1);
    let page_size = req.page_size.unwrap_or(0);

    let mut columns =
        get_table_metadata(pool, req.database.as_deref(), req.schema.as_deref(), &req.table)
            .await?;

    let q = match fetch_limit {
        Some(n) => {
            let offset = (page - 1) * page_size;
            format!("{sql} LIMIT {n} OFFSET {offset}")
        }
        None => sql.clone(),
    };

    // Fetch + decode per driver; probe has_more via page_size+1 trick.
    let (decoded, raw_len): (Vec<Vec<Value>>, usize) = match pool {
        DbPool::Postgres(p) => {
            let raw = sqlx::query(&q).fetch_all(p).await.map_err(|e| e.to_string())?;
            let n = raw.len();
            if columns.is_empty() && n > 0 {
                columns = cols_from_row(raw[0].columns());
            }
            let cut = if fetch_limit.is_some() && n as u64 > page_size {
                page_size as usize
            } else {
                n
            };
            let rows = raw[..cut]
                .iter()
                .map(|r| {
                    (0..columns.len())
                        .map(|i| {
                            let hint = columns.get(i).map(|c| c.data_type.as_str()).unwrap_or("");
                            decode_pg(r, i, hint)
                        })
                        .collect()
                })
                .collect();
            (rows, n)
        }
        DbPool::MySql(p) => {
            let raw = sqlx::query(&q).fetch_all(p).await.map_err(|e| e.to_string())?;
            let n = raw.len();
            if columns.is_empty() && n > 0 {
                columns = cols_from_row(raw[0].columns());
            }
            let cut = if fetch_limit.is_some() && n as u64 > page_size {
                page_size as usize
            } else {
                n
            };
            let rows = raw[..cut]
                .iter()
                .map(|r| {
                    (0..columns.len())
                        .map(|i| {
                            let hint = columns.get(i).map(|c| c.data_type.as_str()).unwrap_or("");
                            decode_my(r, i, hint)
                        })
                        .collect()
                })
                .collect();
            (rows, n)
        }
        DbPool::Sqlite(p) => {
            let raw = sqlx::query(&q).fetch_all(p).await.map_err(|e| e.to_string())?;
            let n = raw.len();
            if columns.is_empty() && n > 0 {
                columns = cols_from_row(raw[0].columns());
            }
            let cut = if fetch_limit.is_some() && n as u64 > page_size {
                page_size as usize
            } else {
                n
            };
            let rows = raw[..cut]
                .iter()
                .map(|r| {
                    (0..columns.len())
                        .map(|i| {
                            let hint = columns.get(i).map(|c| c.data_type.as_str()).unwrap_or("");
                            decode_sl(r, i, hint)
                        })
                        .collect()
                })
                .collect();
            (rows, n)
        }
    };

    let has_more = fetch_limit.is_some() && (raw_len as u64) > page_size;

    Ok(QueryResult {
        columns,
        rows: decoded,
        page,
        page_size: if page_size > 0 { Some(page_size) } else { None },
        has_more,
    })
}

fn cols_from_row(cols: &[impl sqlx::Column]) -> Vec<ColumnMeta> {
    cols.iter()
        .map(|c| ColumnMeta {
            name: c.name().to_string(),
            data_type: String::new(),
            nullable: true,
            primary_key: false,
            fk: None,
        })
        .collect()
}

fn hex_preview(bytes: &[u8]) -> Value {
    const MAX: usize = 48;
    let take = bytes.len().min(MAX);
    let mut s = String::with_capacity(take * 3);
    for (i, b) in bytes.iter().take(take).enumerate() {
        if i > 0 {
            s.push(' ');
        }
        s.push_str(&format!("{b:02X}"));
    }
    if bytes.len() > MAX {
        s.push_str(" …");
    }
    json!({ "kind": "bytes", "v": s, "len": bytes.len() })
}

fn text_cell(s: String) -> Value {
    json!({ "kind": "text", "v": s })
}

fn temporal_cell(s: String) -> Value {
    json!({ "kind": "temporal", "v": s })
}

// Monomorphic per-driver decode: sqlx `Row` alone doesn't carry Decode bounds.
// `, decimal` opts into the rust_decimal try_get — Sqlite has no Decode impl for it.
macro_rules! decode_impl {
    ($fname:ident, $rowty:ty $(, $dec:ident)?) => {
        fn $fname(row: &$rowty, idx: usize, type_hint: &str) -> Value {
            let tn = type_hint.to_uppercase();

            if matches!(row.try_get::<Option<String>, _>(idx), Ok(None)) {
                return Value::Null;
            }

            if tn.contains("BOOL") {
                if let Ok(Some(v)) = row.try_get::<Option<bool>, _>(idx) {
                    return json!(v);
                }
            }
            if tn.contains("INT") || tn.contains("SERIAL") {
                if let Ok(Some(v)) = row.try_get::<Option<i64>, _>(idx) {
                    return json!(v.to_string());
                }
                if let Ok(Some(v)) = row.try_get::<Option<i32>, _>(idx) {
                    return json!(v.to_string());
                }
            }
            if tn.contains("FLOAT") || tn.contains("DOUBLE") || tn.contains("REAL") {
                if let Ok(Some(v)) = row.try_get::<Option<f64>, _>(idx) {
                    return json!(v);
                }
            }
            if tn.contains("NUMERIC") || tn.contains("DECIMAL") {
                $( if let Ok(Some(v)) = row.try_get::<Option<rust_decimal::Decimal>, _>(idx) {
                    let _ = stringify!($dec); // repeats only when `, decimal` was passed
                    return json!({ "kind": "decimal", "v": v.to_string() });
                } )?
                if let Ok(Some(v)) = row.try_get::<Option<String>, _>(idx) {
                    return json!({ "kind": "decimal", "v": v });
                }
                if let Ok(Some(v)) = row.try_get::<Option<f64>, _>(idx) {
                    return json!({ "kind": "decimal", "v": v.to_string() });
                }
            }
            if tn.contains("JSON") {
                if let Ok(Some(v)) = row.try_get::<Option<serde_json::Value>, _>(idx) {
                    return json!({ "kind": "json", "v": v });
                }
                if let Ok(Some(v)) = row.try_get::<Option<String>, _>(idx) {
                    return match serde_json::from_str::<Value>(&v) {
                        Ok(parsed) => json!({ "kind": "json", "v": parsed }),
                        Err(_) => text_cell(v),
                    };
                }
            }
            if tn.contains("BYTEA")
                || tn.contains("BLOB")
                || tn.contains("BINARY")
                || tn.contains("VARBINARY")
            {
                if let Ok(Some(v)) = row.try_get::<Option<Vec<u8>>, _>(idx) {
                    return hex_preview(&v);
                }
            }
            if tn.contains("UUID") {
                if let Ok(Some(v)) = row.try_get::<Option<uuid::Uuid>, _>(idx) {
                    return json!({ "kind": "uuid", "v": v.to_string() });
                }
                if let Ok(Some(v)) = row.try_get::<Option<String>, _>(idx) {
                    return json!({ "kind": "uuid", "v": v });
                }
            }
            if tn.contains("DATE") || tn.contains("TIME") {
                if let Ok(Some(v)) = row.try_get::<Option<chrono::NaiveDateTime>, _>(idx) {
                    return temporal_cell(v.format("%Y-%m-%d %H:%M:%S%.f").to_string());
                }
                if let Ok(Some(v)) = row.try_get::<Option<chrono::NaiveDate>, _>(idx) {
                    return temporal_cell(v.to_string());
                }
                if let Ok(Some(v)) = row.try_get::<Option<chrono::DateTime<chrono::Utc>>, _>(idx) {
                    return temporal_cell(v.to_rfc3339());
                }
                if let Ok(Some(v)) = row.try_get::<Option<String>, _>(idx) {
                    return temporal_cell(v);
                }
            }

            if let Ok(Some(v)) = row.try_get::<Option<String>, _>(idx) {
                return text_cell(v);
            }
            if let Ok(Some(v)) = row.try_get::<Option<i64>, _>(idx) {
                return json!(v.to_string());
            }
            if let Ok(Some(v)) = row.try_get::<Option<f64>, _>(idx) {
                return json!(v);
            }
            if let Ok(Some(v)) = row.try_get::<Option<bool>, _>(idx) {
                return json!(v);
            }
            if let Ok(Some(v)) = row.try_get::<Option<Vec<u8>>, _>(idx) {
                return hex_preview(&v);
            }
            if let Ok(Some(v)) = row.try_get::<Option<serde_json::Value>, _>(idx) {
                return v;
            }

            json!({ "kind": "unknown", "v": format!("<{type_hint}>") })
        }
    };
}

decode_impl!(decode_pg, sqlx::postgres::PgRow, decimal);
decode_impl!(decode_my, sqlx::mysql::MySqlRow, decimal);
decode_impl!(decode_sl, sqlx::sqlite::SqliteRow);

#[cfg(test)]
mod tests {
    use super::*;

    fn fk(vals: Vec<serde_json::Value>) -> FkFilter {
        FkFilter {
            columns: vec!["id".into()],
            values: vals,
        }
    }

    #[test]
    fn fk_predicate_escapes_mysql_backslashes() {
        let p = fk_predicate(&fk(vec![serde_json::json!("a\\b")]), Dialect::MySql).unwrap();
        assert_eq!(p, "`id` = 'a\\\\b'");
    }

    #[test]
    fn fk_predicate_quotes_strings_and_numbers() {
        let p = fk_predicate(&fk(vec![serde_json::json!("o'brien")]), Dialect::Postgres).unwrap();
        assert_eq!(p, "\"id\" = 'o''brien'");
        let p = fk_predicate(&fk(vec![serde_json::json!(42)]), Dialect::Sqlite).unwrap();
        assert_eq!(p, "\"id\" = 42");
    }

    #[test]
    fn fk_predicate_rejects_null_and_objects() {
        assert!(fk_predicate(&fk(vec![serde_json::Value::Null]), Dialect::Postgres).is_err());
        assert!(fk_predicate(&fk(vec![serde_json::json!({"k": 1})]), Dialect::Postgres).is_err());
    }

    #[test]
    fn build_select_ands_fk_with_filter() {
        let req = QueryRequest {
            connection_id: "c".into(),
            database: None,
            schema: None,
            table: "t".into(),
            page: 1,
            page_size: None,
            sort: vec![],
            filter: "active = true".into(),
            fk: Some(fk(vec![serde_json::json!("x")])),
        };
        let (sql, _) = build_select(&req, Dialect::Postgres).unwrap();
        assert_eq!(
            sql,
            r#"SELECT * FROM "t" WHERE ("id" = 'x') AND (active = true)"#
        );
        let (sql, _) = build_select(
            &QueryRequest {
                filter: String::new(),
                ..req
            },
            Dialect::Postgres,
        )
        .unwrap();
        assert_eq!(sql, r#"SELECT * FROM "t" WHERE ("id" = 'x')"#);
    }

    #[tokio::test]
    async fn sqlite_metadata_includes_fk() {
        let path = std::env::temp_dir().join(format!("ymdb_fk_meta_{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let opts = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .expect("sqlite pool");
        sqlx::query("CREATE TABLE users (id INTEGER PRIMARY KEY)")
            .execute(&pool)
            .await
            .expect("ddl users");
        sqlx::query(
            "CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id))",
        )
        .execute(&pool)
        .await
        .expect("ddl posts");

        let cols = get_table_metadata(&DbPool::Sqlite(pool.clone()), None, None, "posts")
            .await
            .expect("meta");
        let fk = cols
            .iter()
            .find(|c| c.name == "user_id")
            .and_then(|c| c.fk.as_ref())
            .expect("user_id fk");
        assert_eq!(fk.table, "users");
        assert_eq!(fk.schema.as_deref(), Some("main"));
        assert!(fk.database.is_none());
        assert_eq!(fk.local_columns, vec!["user_id".to_string()]);
        assert_eq!(fk.ref_columns, vec!["id".to_string()]);
        assert!(cols.iter().find(|c| c.name == "id").unwrap().fk.is_none());

        drop(pool);
        let _ = std::fs::remove_file(&path);
    }

    #[tokio::test]
    async fn sqlite_database_properties_and_list_comments() {
        let p = sqlx::sqlite::SqlitePoolOptions::new().connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE t (id INT)").execute(&p).await.unwrap();
        let pool = DbPool::Sqlite(p);
        let props = database_properties(&pool, "").await.unwrap();
        assert!(props.iter().any(|i| i.label == "Page size"));
        let tables = list_tables(&pool, None, None).await.unwrap();
        assert_eq!(tables[0].comment, ""); // sqlite provides no comments
        let schemas = list_schemas(&pool, None).await.unwrap();
        assert!(schemas.iter().any(|s| s.name == "main"));
    }

    #[tokio::test]
    async fn schema_properties_rejects_non_postgres() {
        let p = sqlx::sqlite::SqlitePoolOptions::new()
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let pool = DbPool::Sqlite(p);
        let e = schema_properties(&pool, "main").await.unwrap_err();
        assert_eq!(e, "Schema properties only supported for PostgreSQL");
    }
}
