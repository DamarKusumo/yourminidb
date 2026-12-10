//! Row write operations (insert/update/delete) — SQL preview + transactional apply.

use crate::state::{quote_ident, Dialect};
use serde::{Deserialize, Serialize};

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::Dialect;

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
}
