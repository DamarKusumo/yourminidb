# DBeaver-Parity: Object Views, Context Menus, FK Navigation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add DBeaver-style database/schema object-view tabs, right-click tools (backup, restore, execute SQL file, import CSV), and Ctrl+click FK row navigation to YourMiniDB.

**Architecture:** Approach 1 from the spec — extend existing structures. `OpenTab` gains a `level`; two new backend command groups (properties, import) plus one new job spec kind (`execute_sql`) plus FK metadata on `ColumnMeta`; the sidebar gains a shared context menu; the main area routes tabs to `DataView` (table) or a new `ObjectView` (database/schema). No new abstraction layers.

**Tech Stack:** Tauri 2, React 19 + TypeScript, Tailwind, sqlx (postgres/mysql/sqlite), tanstack table/virtual (existing). New Rust dep: `csv` only.

**Spec:** `docs/superpowers/specs/2026-12-08-dbeaver-parity-views-context-menus-design.md`

## Global Constraints

- Three engines only: postgres, mysql, sqlite. Every backend feature degrades gracefully where a level doesn't exist (MySQL/SQLite have no schema tabs; SQLite has no schema comments).
- Frontend has **no test runner** (repo convention: `npx tsc` for type-check, `cargo test` for Rust). Do not add a frontend test framework or any dependency beyond `csv`.
- Passwords never cross IPC in plaintext beyond the existing preview masking (`***`); `preview_command` masking must hold for `execute_sql` too.
- Spec scope: main object grid only (no category nav), no SQL editor, no grid data editing, no inline reference panel, no create-table-from-CSV.
- `BackupJobSpec` uses `#[serde(tag = "kind", rename_all = "snake_case")]`; new kind is exactly `execute_sql`.
- Every commit message ends with:
  `Co-Authored-By: Claude Code <noreply@anthropic.com>`
- Verification commands: Rust unit tests `cd src-tauri && cargo test <filter>`; type-check `npx tsc`; full suite `cargo test` requires Docker fixtures (`scripts/e2e-docker.sh` referenced by e2e.rs — may be absent locally; docker-gated tests are marked and may be skipped locally, never modified to pass without containers).

## Review Focus

1. **FK predicate quoting — MySQL backslash escaping.** A value like `a\b` must not corrupt the WHERE clause on MySQL. Pinned in Task 1: `db.rs` unit test `fk_predicate_escapes_mysql_backslashes`.
2. **PG execute-SQL landing in the wrong schema.** Right-clicking schema `app` must set `search_path=app` for the psql session. Pinned in Task 2: `build_command_sets_pgoptions_for_schema`.
3. **CSV import partial writes.** A bad row mid-file must roll back everything (transaction), leaving the table untouched. Pinned in Task 3: `import_csv_rolls_back_on_bad_row`.
4. **Tab-key collisions across levels.** A database tab must never collide with a schema or table tab. Pinned in Task 5: key prefixes `db:` / `sc:` (construction) + `npx tsc`.
5. **Second Ctrl+click on an already-open tab must re-filter.** Pinned in Task 9: App replaces the tab object with a new `initialFk`, `DataView` effect keyed on `tab.initialFk`; verified by `npx tsc` + the manual smoke checklist in Task 10.

---

## File Structure

**Create (Rust):**
- `src-tauri/src/import.rs` — CSV import job (parsing, transaction, progress, cancel)

**Create (frontend):**
- `src/components/ObjectView.tsx` — database/schema tab view (properties form + object grid)
- `src/components/ContextMenu.tsx` — generic right-click menu
- `src/components/JobDialog.tsx` — preview/log/cancel dialog for `execute_sql`
- `src/components/ImportCsvDialog.tsx` — CSV mapping + import progress

**Modify (Rust):**
- `src-tauri/src/db.rs` — `FkRef`, `ColumnMeta.fk`, `QueryRequest.fk`, `fk_predicate` in `build_select`, `PropItem`, `database_properties`, `schema_properties`, `TableMeta.comment`, `list_schemas` comment
- `src-tauri/src/backup.rs` — `ExecuteSqlOptions` spec arm in `build_command`/`start_job` stdin handling, `resolve_binary("psql")`
- `src-tauri/src/commands.rs` — `get_database_properties`, `get_schema_properties`, `start_import_csv`
- `src-tauri/src/state.rs` — no change expected (cancel flag lives in `import.rs` like `sqlite_cancels`)
- `src-tauri/src/lib.rs` — register new commands, `mod import`
- `src-tauri/src/e2e.rs` — FK assertion added to existing pg/sqlite flows (docker-gated)

**Modify (frontend):**
- `src/types.ts` — `FkRef`, `ColumnMeta.fk`, `OpenTab.level`, `OpenTab.initialFk`, `QueryRequest.fk`, `ExecuteSqlOptions`, `SchemaMeta`, `TableMeta.comment`
- `src/api.ts` — new invokers
- `src/App.tsx` — level routing, new handlers/state (backup request, exec request, import tab)
- `src/components/Sidebar.tsx` — context menus, double-click to open, `listSchemas` type change
- `src/components/DataView.tsx` — Ctrl+click FK, `initialFk` effect, fk status display
- `src/components/BackupModal.tsx` — `initialMode` + preset props

---

### Task 1: FK metadata + FK predicate in queries (backend)

**Files:**
- Modify: `src-tauri/src/db.rs` (structs ~L9-53, `get_table_metadata` L286, `build_select` L390)
- Test: `src-tauri/src/db.rs` (`#[cfg(test)] mod tests`, new)
- Modify (optional, docker-gated): `src-tauri/src/e2e.rs`

**Interfaces:**
- Consumes: existing `ColumnMeta`, `QueryRequest`, `Dialect`, `quote_ident`
- Produces (later tasks rely on these exact shapes):
  ```rust
  pub struct FkRef {
      pub table: String,
      pub schema: Option<String>,
      pub database: Option<String>,
      pub local_columns: Vec<String>,   // all local cols of the constraint, includes this column
      pub ref_columns: Vec<String>,     // parallel to local_columns
  }
  // ColumnMeta gains: #[serde(default, skip_serializing_if = "Option::is_none")] pub fk: Option<FkRef>
  // QueryRequest gains: #[serde(default)] pub fk: Option<FkFilter>
  pub struct FkFilter { pub columns: Vec<String>, pub values: Vec<serde_json::Value> }
  // fk_predicate(fk: &FkFilter, d: Dialect) -> Result<String, String>  // e.g. "\"id\" = 'x'"
  ```

- [ ] **Step 1: Write the failing unit tests** in `db.rs`

```rust
#[cfg(test)]
mod tests {
    use super::*;

    fn fk(vals: Vec<serde_json::Value>) -> FkFilter {
        FkFilter { columns: vec!["id".into()], values: vals }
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
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd src-tauri && cargo test fk_predicate`
Expected: compile FAIL — `FkFilter`/`fk_predicate` not found.

- [ ] **Step 3: Implement**

In `db.rs`: add `FkRef`, `FkFilter` structs; `ColumnMeta.fk`; `QueryRequest.fk`. Implement `fk_predicate` — MySQL strings escape `\` as `\\` and `'` as `''`; PG/SQLite strings escape `'` as `''` only; numbers as bare literals; bools as `TRUE`/`FALSE` (PG) / `1`/`0` (others); null/object → `Err`. Wire into `build_select`: when `req.fk` is `Some`, predicate = `fk_pred AND (existing filter)` (both wrapped in parens; skip empty user filter).

Extend `get_table_metadata` per engine:
- PG/MySQL: second query against `information_schema.referential_constraints` + `key_column_usage` (join on constraint_name + constraint_schema) fetching both `table_column` sides; group rows by constraint, attach the same `FkRef` to every local column of that constraint.
- SQLite: `PRAGMA foreign_key_list(table)`; group by `id`; `database` = None, `schema` = Some("main").

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd src-tauri && cargo test fk_predicate`
Expected: PASS (3 tests).

- [ ] **Step 5: (docker-gated, optional locally) FK e2e assertion**

In `e2e.rs` pg flow: via the pool from state, `CREATE TABLE e2e_fk_probe (id int primary key, user_id int references app.users(id))`, call `get_table_metadata`, assert `fk` is `Some` with `table == "users"`, then `DROP TABLE`. Same idea in the sqlite flow using `PRAGMA foreign_key_list` path. Run only when containers are up: `cargo test e2e_postgres`.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/src/db.rs src-tauri/src/e2e.rs
git commit -m "feat: FK metadata and dialect-aware FK predicate

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: `execute_sql` job spec (backend)

**Files:**
- Modify: `src-tauri/src/backup.rs` (spec enum L116, `resolve_binary` L133, `build_command` L168, `start_job` L486 stdin L560)
- Test: `src-tauri/src/backup.rs` (`#[cfg(test)]`, new)

**Interfaces:**
- Consumes: existing `BackupJobSpec`, `build_command`, `preview_command`, `start_job` event plumbing
- Produces (Task 7 builds the TS mirror):
  ```rust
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
  // BackupJobSpec::ExecuteSql(ExecuteSqlOptions)  — serde kind = "execute_sql"
  ```

- [ ] **Step 1: Write the failing unit tests** in `backup.rs`

```rust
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd src-tauri && cargo test execute_sql`
Expected: compile FAIL — variant missing.

- [ ] **Step 3: Implement**

Add `ExecuteSql` variant + struct in `backup.rs`. In `build_command`:
- `resolve_binary`: add arm `"psql" => ""` (no Settings field; PATH lookup only — call as `resolve_binary(settings, "psql", "psql")`).
- postgres: `psql -h -p -U -d {database}` + `extra_flags` + `-f {input_path}`; if `schema` is `Some`, require `^[A-Za-z_][A-Za-z0-9_]*$` else `Err`, and `env["PGOPTIONS"] = format!("-c search_path={schema}")`; `env["PGPASSWORD"] = password`.
- mysql: `mysql -h -P -u {extra} {database}`; `env["MYSQL_PWD"]`.
- sqlite: args = `[path]`.
- unknown `db_type` → `Err`.

In `start_job`: pipe stdin (same pattern as `MysqlRestore`) when spec is `ExecuteSql` with `db_type` mysql or sqlite; postgres keeps `Stdio::null()` (uses `-f`). Preview masking is inherited from `preview_command` (env values already replaced with `***`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd src-tauri && cargo test build_command preview_masks`
Expected: all PASS (4 new + existing `preview_masks_password`).

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/backup.rs
git commit -m "feat: execute_sql job spec with pg schema scoping

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: `import_csv` command (backend)

**Files:**
- Create: `src-tauri/src/import.rs`
- Modify: `src-tauri/src/lib.rs` (add `mod import`), `src-tauri/src/commands.rs` (command), `src-tauri/src/backup.rs` (`cancel_job` consults import cancels)
- Modify: `src-tauri/Cargo.toml` — add `csv = "1"`
- Test: `src-tauri/src/import.rs` (`#[cfg(test)]`, new)

**Interfaces:**
- Consumes: `DbPool`, `StartedJob`, `JobLog`/`JobExit` events, `state.jobs` pattern from `backup.rs`
- Produces (Task 8 builds the TS mirror):
  ```rust
  pub struct MappingEntry { pub file_index: usize, pub column: String }
  pub struct ImportCsvRequest {
      pub connection_id: String,
      pub database: Option<String>,
      pub schema: Option<String>,
      pub table: String,
      pub file_path: String,
      pub delimiter: String,      // exactly 1 char, default ","
      pub has_header: bool,
      pub mapping: Vec<MappingEntry>,
  }
  // commands::start_import_csv(state, app, req) -> Result<StartedJob, String>
  // emits "job-log" / "job-exit" with job_id; cancel via cancel_backup_restore_job
  ```

- [ ] **Step 1: Write the failing unit tests** in `import.rs`

```rust
#[cfg(test)]
mod tests {
    use super::*;

    async fn mem_sqlite() -> DbPool {
        let p = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query("CREATE TABLE t (id INTEGER, name TEXT)")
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
```

(`temp_csv` writes a unique file under `std::env::temp_dir()`; sqlite treats `'bad'` for INTEGER as text affinity insert — if sqlite accepts it, add `CHECK(typeof(id)='integer')` to the test table instead so the failure is deterministic.)

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd src-tauri && cargo test import_csv`
Expected: compile FAIL — module missing.

- [ ] **Step 3: Implement `import.rs`**

- `run_import(pool, req, cancel) -> Result<u64, String>`: `csv::ReaderBuilder` with `has_headers(false)` (mapping is index-based; header row skipped by caller when `has_header`), delimiter first byte. Per record: apply mapping → column/value pairs; values bound as TEXT params (sqlite/`?`; pg/mysql placeholders `$n`/`?` via sqlx builder). Batch of 500 rows inside one transaction (`pool.begin()`); after each batch check `cancel` → rollback + `Err("cancelled")`; on any row error → `Err(format!("row {n}: {e}"))` after rollback (transaction dropped = rollback).
- Emit progress from the spawned task: `job-log` lines `imported {count} rows` every batch; final `job-exit` `{success}` — mirror the `start_job` sqlite-native branch structure.
- `start_import_csv` command: resolve pool by `connection_id` (error if not connected), allocate `job_id`, register cancel `AtomicBool` in a `OnceLock<Mutex<HashMap<..>>>` (same pattern as `sqlite_cancels`), `tokio::spawn` the import, return `StartedJob { job_id, preview: "import CSV {file} -> {db}.{table}" }`.
- `cancel_job` in `backup.rs`: before returning `Err("Job not found...")`, check the import cancel map (expose `pub(crate) fn try_cancel_import(job_id) -> bool` from `import.rs`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd src-tauri && cargo test import_csv`
Expected: 2 PASS.

- [ ] **Step 5: Register command + commit**

Add `commands::start_import_csv` wrapper (same pool-lookup style as `query_table_data`) and register in `lib.rs` `generate_handler!`.

```bash
git add src-tauri/src/import.rs src-tauri/src/commands.rs src-tauri/src/lib.rs src-tauri/src/backup.rs src-tauri/Cargo.toml
git commit -m "feat: import_csv job with transactional rollback

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: Properties commands + object comments (backend)

**Files:**
- Modify: `src-tauri/src/db.rs` (`TableMeta`, `list_tables`, `list_schemas`, new `database_properties`, `schema_properties`)
- Modify: `src-tauri/src/commands.rs` (two commands), `src-tauri/src/lib.rs` (register)
- Test: `src-tauri/src/db.rs` (extend tests mod)

**Interfaces:**
- Consumes: `DbPool`, `quote_ident`
- Produces (Tasks 5/8 rely on these):
  ```rust
  pub struct PropItem { pub label: String, pub value: String }
  pub struct SchemaMeta { pub name: String, pub comment: String }   // list_schemas now returns Vec<SchemaMeta>
  // TableMeta gains: #[serde(default)] pub comment: String
  // commands::get_database_properties(state, id, database) -> Result<Vec<PropItem>, String>
  // commands::get_schema_properties(state, id, database, schema) -> Result<Vec<PropItem>, String>  // PG only; Err otherwise
  // db::database_properties(pool, database), db::schema_properties(pool, schema)
  ```

- [ ] **Step 1: Write the failing unit tests** in `db.rs`

```rust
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd src-tauri && cargo test sqlite_database_properties`
Expected: compile FAIL — `PropItem`/`SchemaMeta`/`comment` missing.

- [ ] **Step 3: Implement**

- `database_properties`:
  - PG: `SELECT pg_get_userbyid(datdba), pg_encoding_to_char(encoding), datcollate, datctype, shobj_description(oid,'pg_database') FROM pg_database WHERE datname=$1` → labels Owner, Encoding, Collation, CTYPE, Comment.
  - MySQL: `SELECT default_character_set_name, default_collation_name FROM information_schema.schemata WHERE schema_name = ?` → Charset, Collation.
  - SQLite: `PRAGMA page_size`, `PRAGMA journal_mode` → Page size, Journal mode. The `commands::get_database_properties` wrapper appends `File path` from `configs[id].path` for sqlite.
- `schema_properties`: PG only — `SELECT pg_get_userbyid(nspowner), obj_description(oid) FROM pg_namespace WHERE nspname=$1` → Owner, Comment; non-PG → `Err("Schema properties only supported for PostgreSQL")`.
- `TableMeta.comment`: PG `obj_description(c.oid)` via `pg_class` join in `list_tables`; MySQL `table_comment`; SQLite `""`.
- `list_schemas` returns `Vec<SchemaMeta>`: PG comment via `obj_description(oid)` on `pg_namespace`; MySQL/SQLite `comment = ""` (behavior otherwise unchanged).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd src-tauri && cargo test sqlite_database_properties`
Expected: PASS. Also run `cargo test` unit filters — existing tests unaffected (TS not yet updated; Rust compiles standalone).

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/db.rs src-tauri/src/commands.rs src-tauri/src/lib.rs
git commit -m "feat: database/schema properties and object comments

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: `OpenTab.level` + ObjectView + tree double-click (frontend)

**Files:**
- Modify: `src/types.ts`, `src/api.ts`, `src/App.tsx`, `src/components/Sidebar.tsx`
- Create: `src/components/ObjectView.tsx`

**Interfaces:**
- Consumes: Task 4 Rust surface (`get_database_properties`, `get_schema_properties`, `listSchemas → SchemaMeta[]`, `TableMeta.comment`), existing `listTables`
- Produces (Tasks 6-9 rely on these):
  ```ts
  // types.ts
  export type TabLevel = "database" | "schema" | "table";
  export interface OpenTab {
    key: string; connectionId: string; connectionName: string;
    database?: string; schema?: string; table: string;
    level: TabLevel;                    // new; existing constructors pass "table"
    initialFk?: FkFilter | null;        // new; Task 9 uses — declare now so App compiles
  }
  export interface FkFilter { columns: string[]; values: unknown[] }
  export interface SchemaMeta { name: string; comment: string }
  export interface PropItem { label: string; value: string }
  // TableMeta gains: comment: string
  // ColumnMeta gains: fk?: FkRef   (declare FkRef here too — Task 9 fills behavior)
  export interface FkRef { table: string; schema: string | null; database: string | null;
    local_columns: string[]; ref_columns: string[] }
  // api.ts
  getDatabaseProperties: (id, database) => invoke<PropItem[]>("get_database_properties", { id, database })
  getSchemaProperties: (id, database, schema) => invoke<PropItem[]>("get_schema_properties", { id, database, schema })
  listSchemas: → invoke<SchemaMeta[]>
  ```
- Tab keys (**exact, collision-free by prefix**): database = `` `db:${connId}::${database}` ``, schema = `` `sc:${connId}::${database}::${schema}` ``, table unchanged (`${connId}::${database}::${schema}::${table}`).
- Sidebar callbacks gain: `onOpenDatabase(conn, db)`, `onOpenSchema(conn, db, schema)`.

- [ ] **Step 1: Update types + api**

Apply the interface block above. All existing `openTable`/`backupTable` call sites in `Sidebar.tsx` add `level: "table"`.

- [ ] **Step 2: Create `ObjectView.tsx`**

Props: `{ tab: OpenTab; onOpenObject: (level: "database" | "schema", name: string, comment?: string) => void }`.
- Properties form: fetch via `api.getDatabaseProperties` (level database) / `api.getSchemaProperties` (level schema); render read-only rows `label: value` (form styling like the spec screenshot: label column + value column).
- Object grid: database level PG → `listSchemas` (columns Name, Comment); database level MySQL/SQLite and schema level → `listTables` (columns Name, Type, Comment).
- Row click: schema row → `onOpenObject("schema", name)`; table row → existing `onOpenTable` path (pass through a callback `onOpenTable(conn, db, schema, table)` like Sidebar has today — reuse `openTable` handler).
- Rendering: plain rows (no virtualizer). `shortcut: plain DOM rows; typical schemas < 500 tables — switch to the existing virtualizer pattern if schemas with thousands of tables become common`.
- Loading/error states match `Sidebar` conventions (spinner char + `alert`/inline error).

- [ ] **Step 3: Wire routing in `App.tsx`**

- `openTable`-style handlers `openDatabase`/`openSchema` building the keys above with `level`.
- Tab strip label: `t.level === "table" ? t.table : t.level === "database" ? t.database : t.schema`.
- Active tab render: `level === "table" ? <DataView …/> : <ObjectView tab={activeTab} …/>` (keep `key={activeTab.key}`).

- [ ] **Step 4: Tree double-click in `Sidebar.tsx`**

`Branch` gains optional `onDoubleClick`; database branch (PG and non-PG) → `onOpenDatabase`, PG schema branch → `onOpenSchema`. Single click keeps toggling expand (two toggle-clicks from a dblclick net out to no change, then the tab opens).

- [ ] **Step 5: Type-check**

Run: `npx tsc`
Expected: 0 errors.

- [ ] **Step 6: Commit**

```bash
git add src/types.ts src/api.ts src/App.tsx src/components/Sidebar.tsx src/components/ObjectView.tsx
git commit -m "feat: database/schema object view tabs

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: ContextMenu + Backup/Restore prefill (frontend)

**Files:**
- Create: `src/components/ContextMenu.tsx`
- Modify: `src/components/Sidebar.tsx` (per-node menus), `src/components/BackupModal.tsx` (`initialMode`, presets), `src/App.tsx` (backup request state)

**Interfaces:**
- Consumes: `BackupModal` (`tab`, `onClose`, `onError`), existing connection context menu
- Produces:
  ```ts
  // ContextMenu.tsx
  export interface MenuItem { label: string; danger?: boolean; onClick: () => void }
  export default function ContextMenu({ x, y, items, onClose }: {
    x: number; y: number; items: MenuItem[]; onClose: () => void })
  // BackupModal Props gains: initialMode?: "backup" | "restore";
  //                          presetSchemas?: string[]; presetTables?: string[]
  // App: onBackup(req: { tab: OpenTab; mode: "backup" | "restore";
  //                     presetSchemas?: string[]; presetTables?: string[] })
  ```

- [ ] **Step 1: Create `ContextMenu.tsx`**

Fixed-position menu (reuse the markup already in Sidebar's connection menu: backdrop div closes on click, `min-w-36 rounded border …` styling), rendering `items` as buttons (`danger` → `text-red-400`).

- [ ] **Step 2: BackupModal prefill**

`useState<Mode>(initialMode ?? "backup")`. After the schemas/tables checklists load (existing effect), mark items checked whose name is in `presetSchemas`/`presetTables` (default: all checked as today when no preset).

- [ ] **Step 3: Replace Sidebar's ad-hoc menu with `ContextMenu` + per-node items**

Menu items per the spec table (connection keeps Edit/Delete; **table row has no Refresh**; Import CSV is **not** in this task — Task 8):
- connection: Edit, Delete, Refresh, Backup…, Restore…, (Execute SQL… stub in Task 7 — omit here)
- database/schema: Refresh, Backup…, Restore…
- table: Open, Backup…, Restore…
- Backup…/Restore… call `onBackup({ tab, mode, preset… })` where the tab is built by the existing `backupTable` helper (add `level: "table"`), presets: schema node → `presetSchemas: [schema]`; table node → `presetTables: [table]` (+ `presetSchemas` when known); database node (PG) → `presetSchemas` unset (all schemas list, user picks); MySQL database node → BackupModal's database comes from `tab.database`.

- [ ] **Step 4: App state**

Replace `backupTab` with `backupReq` (shape above); `BackupModal` receives `tab={backupReq.tab}` plus `initialMode`/presets. Toolbar "Backup…" button in DataView goes through the same `onBackup` with `mode: "backup"`.

- [ ] **Step 5: Type-check + Commit**

Run: `npx tsc` → 0 errors.

```bash
git add src/components/ContextMenu.tsx src/components/Sidebar.tsx src/components/BackupModal.tsx src/App.tsx
git commit -m "feat: right-click backup/restore with scope prefill

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: JobDialog + Execute SQL file (frontend)

**Files:**
- Create: `src/components/JobDialog.tsx`
- Modify: `src/types.ts` (`ExecuteSqlOptions` + `BackupJobSpec` union arm `kind: "execute_sql"`), `src/App.tsx` (exec state + file picker), `src/components/Sidebar.tsx` (menu item), `src/api.ts` (no new invoker — reuses `previewBackupCommand`/`startBackupRestoreJob`)

**Interfaces:**
- Consumes: Task 2 spec shape, `onJobLog`/`onJobExit`, `preview_backup_command`/`start_backup_restore_job`
- Produces:
  ```ts
  export interface ExecuteSqlOptions {
    db_type: DbType; host: string; port: number | null; username: string;
    database: string; schema: string | null; path: string;
    input_path: string; extra_flags: string;
  }
  // BackupJobSpec union gains: ({ kind: "execute_sql" } & ExecuteSqlOptions)
  // JobDialog props:
  { title: string; connectionId: string; database?: string; schema?: string;
    inputPath: string; onClose: () => void; onError: (msg: string) => void }
  ```

- [ ] **Step 1: Types**

Add `ExecuteSqlOptions` (mirror of Rust, serde snake_case) and the union arm.

- [ ] **Step 2: Create `JobDialog.tsx`**

Structure copied from BackupModal's job section (not refactored): resolve connection via `api.listConnections()` (need host/port/username/db_type/path), password input (hidden and unused when `db_type === "sqlite"`), command preview (`api.previewBackupCommand`), Start → `api.startBackupRestoreJob`, log pane fed by `onJobLog` filtered by `job_id`, Cancel → `api.cancelBackupRestoreJob`, exit line. Modal chrome matches `BackupModal` (overlay, header, footer buttons).

- [ ] **Step 3: App + Sidebar wiring**

- App state: `execReq: { connectionId, database?, schema?, inputPath } | null`.
- Sidebar menu item "Execute SQL file…" on all four node levels → callback `onExecSql(conn, db, schema?)` which runs `openFileDialog({ filters: [{ name: "SQL", extensions: ["sql"] }] })` (from `@tauri-apps/plugin-dialog`, already a dependency) then sets `execReq` with `inputPath`. Connection level uses `conn.database` as `database`.
- Render `{execReq && <JobDialog title="Execute SQL file" … />}`.
- sqlite: `path` comes from the connection config (resolved inside JobDialog like BackupModal does for sqlite backup).

- [ ] **Step 4: Type-check + Commit**

Run: `npx tsc` → 0 errors.

```bash
git add src/types.ts src/components/JobDialog.tsx src/components/Sidebar.tsx src/App.tsx
git commit -m "feat: execute SQL file from context menu

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 8: ImportCsvDialog (frontend)

**Files:**
- Create: `src/components/ImportCsvDialog.tsx`
- Modify: `src/types.ts` (`ImportCsvRequest` mirror), `src/api.ts` (`startImportCsv`), `src/App.tsx` (import state), `src/components/Sidebar.tsx` (table-menu item)

**Interfaces:**
- Consumes: Task 3 command, `getTableMetadata` (target columns), job events
- Produces:
  ```ts
  export interface MappingEntry { file_index: number; column: string }
  export interface ImportCsvRequest {
    connection_id: string; database: string | null; schema: string | null;
    table: string; file_path: string; delimiter: string;
    has_header: boolean; mapping: MappingEntry[];
  }
  // api.startImportCsv(req) => invoke<StartedJob>("start_import_csv", { req })
  // App state: importTab: OpenTab | null  (level "table")
  ```

- [ ] **Step 1: Types + api** — mirror Task 3 exactly; register nothing new in Rust (command exists).

- [ ] **Step 2: Create `ImportCsvDialog.tsx`**

Flow (DBeaver import wizard, one screen instead of pages):
1. File picker button (plugin-dialog) → path.
2. Options: delimiter select (`,`, `;`, tab, `|`), has-header checkbox.
3. Mapping: read the first line client-side (plain `FileReader`/fetch text, split by delimiter — preview only; the backend re-parses properly with the `csv` crate) → one row per file column with a `<select>` of target columns (from `api.getTableMetadata`), auto-matched case-insensitively by name; unmapped columns default to "— skip".
4. Start → `api.startImportCsv` → progress log via `onJobLog`/`onJobExit` (same wiring as JobDialog), Cancel → `api.cancelBackupRestoreJob`.

- [ ] **Step 3: App + Sidebar wiring**

Sidebar table menu gains "Import CSV…" (below Execute SQL file) → `onImportCsv(tab)` → App sets `importTab`. Dialog closes on exit; `onError` to App's toast.

- [ ] **Step 4: Type-check + Commit**

Run: `npx tsc` → 0 errors.

```bash
git add src/types.ts src/api.ts src/components/ImportCsvDialog.tsx src/components/Sidebar.tsx src/App.tsx
git commit -m "feat: CSV import dialog with column mapping

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 9: Ctrl+click FK navigation (frontend)

**Files:**
- Modify: `src/types.ts` (`QueryRequest.fk`), `src/api.ts` (pass-through — `queryTableData` already sends `req`), `src/components/DataView.tsx`, `src/App.tsx`

**Interfaces:**
- Consumes: Task 1 `FkRef`/`FkFilter` (serde), existing `openTable`
- Produces: behavior — Ctrl/Cmd+click on a non-null FK cell opens the referenced table tab with `initialFk` set; a second Ctrl+click (same or different value) always re-filters.

- [ ] **Step 1: Types**

`QueryRequest` gains `fk?: { columns: string[]; values: unknown[] } | null`.

- [ ] **Step 2: DataView changes**

- New state `fk: FkFilter | null`, initialized/updated from `tab.initialFk` in an effect with `[tab.initialFk]` dependency (App creates a fresh object per navigation → refetch). Include `fk` in the `fetchPage` request and reset to page 1 when it changes; include in the existing fetch effect deps.
- Cell click handler: `if ((e.ctrlKey || e.metaKey) && col?.fk && raw !== null) → onNavigateFk(col.fk, valuesFor(col.fk))` instead of opening the inspector; plain click unchanged.
  - `valuesFor(fk)`: map `fk.local_columns` → the cell value in the same row for that column (columns known from `columns[]`, row from `row.original`).
- Status bar: when `fk` set, show `fk: {columns[0]} = {values[0]}` plus a `×` that clears `fk` (sends `fk: null` on next fetch).
- Empty/null FK cell or a value type the backend rejects → no navigation (guard `raw !== null`); backend `Err` surfaces via existing `setError`.

- [ ] **Step 3: App changes**

`openTable` gains an optional `initialFk` parameter; **when the tab key already exists, replace the stored tab object** (new `initialFk`) and `setActiveKey` — this is what makes repeat Ctrl+clicks re-filter (Review Focus #5).

- [ ] **Step 4: Type-check**

Run: `npx tsc` → 0 errors.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/api.ts src/components/DataView.tsx src/App.tsx
git commit -m "feat: Ctrl+click FK navigation to referenced row

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 10: Full verification + smoke

- [ ] **Step 1: Rust unit suite (no Docker required)**

Run: `cd src-tauri && cargo test --lib -- --skip e2e_`
Expected: all unit tests PASS (fk_predicate, build_command/execute_sql, import_csv, sqlite properties, existing commands tests).

- [ ] **Step 2: Type-check + build frontend**

Run: `npx tsc && npx vite build`
Expected: 0 errors.

- [ ] **Step 3: Docker e2e (when containers available)**

Run: `cd src-tauri && cargo test e2e_`
Expected: existing three flows + FK assertions PASS. If containers are down, record that honestly — do not skip silently.

- [ ] **Step 4: Manual smoke checklist** (`npm run tauri dev`)

1. PG connection: double-click database → properties tab with schema grid; click a schema row → schema tab with tables+comments; table row → data tab.
2. Right-click each node level → menu matches the spec table (no Refresh on table, no Import CSV above table).
3. Right-click schema → Backup… opens with schema pre-checked; Restore… opens in restore mode.
4. Execute SQL file on a PG schema node → log shows `PGOPTIONS=-c search_path=…`; file runs.
5. Import CSV on a table → mapping auto-matches, rows land; cancel mid-run rolls back.
6. Ctrl+click an FK cell → referenced tab opens filtered; Ctrl+click another row's FK in a table already open → filter updates; plain click still opens CellInspector.

- [ ] **Step 5: Final commit (if any fixups)**

```bash
git add -A
git commit -m "chore: verification fixups for dbeaver parity

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```
