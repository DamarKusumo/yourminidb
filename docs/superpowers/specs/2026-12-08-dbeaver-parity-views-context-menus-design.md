# Design: DBeaver-parity — Object Views, Context Menus, FK Navigation

Date: 2026-12-08
Status: draft, pending builder check
Stack: Tauri 2 + React + Rust (postgres / mysql / sqlite)

## Intent

YourMiniDB aims to be as feature-complete as DBeaver for everyday database
work, while staying Rust-fast and low on memory. Today three gaps hurt the
most:

1. **No database/schema-level views.** Data and metadata can only be opened
   per table. DBeaver opens a properties/objects tab for a database or schema
   (properties form on top, grid of child objects below); we only expand nodes
   in the sidebar.
2. **Almost no context menus.** Right-click exists only on the connection node
   (edit/delete). Backup/restore/import — the heavy tools — must be reachable
   from right-click on database, schema, and table nodes, not buried in
   hover buttons and modals.
3. **No foreign-key navigation.** Clicking a cell opens CellInspector only.
   DBeaver lets you jump from an FK value to the referenced row; we have no FK
   metadata at all (`ColumnMeta` is name/type/nullable/pk).

## Goals

- Double-click (or equivalent) a database/schema node in the tree opens a tab
  in the main area: properties form + grid of child objects (main grid only —
  see Non-goals).
- Right-click menus on connection, database, schema, and table nodes carrying
  the important tools: **backup, restore, execute SQL file, import CSV**.
- Ctrl+click an FK cell opens the referenced table in a new tab, pre-filtered
  to the referenced row(s).
- All three engines: postgres, mysql, sqlite.
- Stay on the existing stack and patterns; memory profile stays "native app",
  not browser-with-twenty-tabs.

## Non-goals (this iteration)

- **Category nav in the properties view** (Event Triggers, Extensions,
  Storage, System Info, Roles …). Postgres-only, dozens of new metadata
  commands. Deferred; revisit with Approach 2 if wanted.
- SQL editor / SQL console (free-form query workspace). "Execute SQL file"
  runs a file, it is not an editor.
- Editing data from the grid (INSERT/UPDATE/DELETE rows).
- The DBeaver-style inline reference panel (row preview under the grid).
  We take tab-switch only.
- Pixel-perfect DBeaver UI replication.

## Anti-goals

- A generic object-browser framework (node descriptors, registries) before it
  has more than two consumers — that is Approach 2, deferred.
- New dependencies for things the codebase already does (tab system, WHERE
  filter, job log streaming, BackupModal).
- Blocking the UI thread on large imports.

## Constraints

- Existing Tauri command surface in `src-tauri/src/commands.rs`; job system
  (`start_backup_restore_job` + `job-log`/`job-exit` events) is how external
  CLI tools (pg_dump, mysqldump, sqlite3) run today, with passwords kept out
  of IPC (hardened previously).
- CLI tool paths come from `Settings` (pg_dump, pg_restore, mysqldump, mysql,
  sqlite3) and are validated by `detect_cli_tools`.
- `OpenTab` keys are currently `${conn}::${db}::${schema}::${table}` and are
  used for tab identity/dedup; any new tab level must stay unique.
- SQLite has no schemas beyond `main`; MySQL has no schemas (database ==
  schema level). Views must degrade gracefully per engine.

## Approaches considered

**Approach 1 — Incremental extension of existing structures (chosen).**
`OpenTab` gains a `level` field; `DatabaseView` and `SchemaView` become
siblings of `DataView` under the existing tab strip; one reusable
`ContextMenu` component in `Sidebar`; backup/restore reuse `BackupModal`;
SQL file execution becomes a new job spec kind spawning the configured CLI;
CSV import is one new Rust command; FK rides along as an extension of
`get_table_metadata` plus a Ctrl+click handler in `DataView`.
*Trade-off:* `Sidebar.tsx` and `App.tsx` grow; some duplication between the
three view components. No new abstraction layers; every piece attaches to a
file that already exists.

**Approach 2 — Generic object-browser framework (rejected for now).**
Per-engine node descriptors (type, icon, menu items, view), generic grid and
properties panel components. Closer to DBeaver's architecture and cheaper for
future categories (Roles, Extensions…), but the upfront cost is large and
most of it would sit unused until those categories arrive.
*When to revisit:* if/when the properties category nav (Non-goals item 1) is
scheduled.

## Decided behavior

### 1. Database/schema object views (tabs)

- A database or schema node in the sidebar opens a **tab** in the main area
  (same strip as table tabs, same close/switch behavior).
- Tab content:
  - **Properties form** (top): engine-appropriate read-only fields.
    - Database (PG): name, owner/DBA, encoding, collation, tablespace,
      description. (MySQL): name, charset, collation. (SQLite): file path,
      page size, journal mode (from `PRAGMA`).
    - Schema (PG): name, owner, comment. Not applicable for MySQL/SQLite
      (those levels map to the database node).
  - **Grid of child objects** (below): for a database tab — schemas (PG) or
    tables (MySQL/SQLite); for a schema tab — tables/views with Name, Type,
    Comment columns where the engine provides comments.
- Clicking a row in the grid drills down: schema row → schema tab, table row
  → table tab (existing `DataView`). Double-click in the sidebar tree opens
  the same tabs.
- Main grid only; no category sidebar yet (see Non-goals).

### 2. Context menus (right-click)

Applies to every tree node level, one shared menu component:

| Node        | Items |
|-------------|-------|
| connection  | Edit connection, Delete connection (existing), Refresh, Backup…, Restore…, Execute SQL file… |
| database    | Refresh, Backup…, Restore…, Execute SQL file… |
| schema      | Refresh, Backup…, Restore…, Execute SQL file… |
| table       | Open, Backup…, Restore…, Execute SQL file…, Import CSV… |

Refresh (connection/database/schema) re-fetches that node's subtree in the
sidebar tree. Table nodes are leaves and have no Refresh — data refresh
there stays the existing ↻ button in `DataView`.

- **Backup… / Restore…** open the existing `BackupModal`, pre-scoped to the
  node (e.g. right-click schema `public` → backup form with `schemas=["public"]`
  prefilled) and pre-selected mode. Restore at table level is not meaningful
  for all engines; the modal shows what the engine supports (as today).
- **Execute SQL file…** — file picker, then runs the file against the
  node's database/schema via the existing job system: new `BackupJobSpec`
  kind `execute_sql` spawning `psql -f` / `mysql <file>` / `sqlite3 <db> <file>`
  with paths from Settings, streaming output through `job-log`.
  - Progress and output appear in a **small new job dialog** (preview of the
    command, live log, cancel) that reuses BackupModal's job-event wiring
    pattern but is a separate component — BackupModal stays backup/restore-
    specific and is not refactored.
  - **Postgres schema scope:** when launched from a schema node the job is
    schema-scoped (sets `search_path` to that schema before running the
    file) so DDL lands in the schema the user right-clicked, not `public`.
    MySQL/SQLite ignore schema (database/`main` only).
- **Import CSV…** — new dialog launched **only from a table node**, matching
  DBeaver (right-click table → Import Data): target is that table, no table
  picker, no create-table-from-headers. Dialog has file, delimiter, header
  toggle, column mapping (file column → table column), then one new Rust
  command `import_csv` that parses and batch-INSERTs inside a transaction,
  emitting progress (reusing the job-log event pattern, in-process rather
  than a spawned CLI). Cancel supported.

### 3. FK navigation (Ctrl+click → switch tab)

- Backend: `get_table_metadata` (or a sibling command) also returns FK
  info per column: referenced table, referenced schema/database, referenced
  column(s). Sources: PG/MySQL `information_schema` / `referential_constraints`,
  SQLite `PRAGMA foreign_key_list`.
- `ColumnMeta` gains an optional `fk` field.
- In `DataView`, **Ctrl+click on a cell** whose column has `fk`:
  open the referenced table as a tab (reusing `openTable`) with the WHERE
  filter prefilled to match the referenced column(s) = the cell value(s),
  e.g. `id = 42`. Plain click keeps opening CellInspector.
- Composite FKs include all key columns in the WHERE clause. If the
  referenced row doesn't exist (broken FK), the tab opens with an empty
  result — same as any filter that matches nothing.
- **Tab already open:** Ctrl+click always re-applies the WHERE filter to the
  clicked value, even when the target tab already exists (dedup-by-key must
  not degrade into focus-only — otherwise a second Ctrl+click on a different
  row looks broken). `OpenTab`/`App` carries an initial filter that
  `DataView` resets on.

## What's left to the builder

- Exact tab key scheme for database/schema tabs (must not collide with
  existing table keys).
- Component split and prop wiring for `DatabaseView` / `SchemaView`
  (shared subcomponents welcome if they stay boring).
- Engine-specific SQL for properties and FK discovery; graceful behavior on
  engines where a level doesn't exist (SQLite schemas, MySQL schemas).
- CSV import progress/cancel mechanics on top of the existing event
  plumbing; batch size and error handling (abort vs skip-row on bad rows —
  default: abort with row number, transaction rollback).
- Menu placement details (which node opens which prefill) and dialog UX copy.
- Tests per the repo's existing test setup (`e2e.rs`, frontend as applicable).
