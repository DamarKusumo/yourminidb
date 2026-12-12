# Row CRUD (inline edit + staged Save) — Design

Date: 2026-12-11
Status: approved by user 2026-12-11 (builder check questions resolved — see Decisions)

## Intent / Why

YourMiniDb is positioned as a lightweight DBeaver alternative, but the data
grid is read-only today: users can browse, filter, sort, inspect cells and
navigate FKs, yet cannot change a single row. The only write paths are CSV
import (bulk insert) and executing an SQL file. Row-level create / update /
delete is the core expectation for this class of tool.

## Goals

- Inline cell editing in `DataView` with a **staged-edit model**: changes are
  held locally, marked visually, and committed by an explicit **Save** button
  inside one database transaction, after a **SQL preview** (DBeaver model).
- **Undo / discard** of staged changes before commit.
- **Insert**: a pending new row added to the grid, filled in, staged on Save.
- **Delete**: a row removed from the grid, staged on Save, with confirmation.
- Works on all three supported dialects: PostgreSQL, MySQL, SQLite.
- Safe on tables **without a primary key** (see Rules).

## Non-goals / Anti-goals

- No auto-commit per edit (explicitly rejected — too dangerous).
- No multi-row paste, bulk-edit, or cell drag-fill.
- No editing of `json` / `bytes` cells (they keep opening CellInspector only).
- No committed-change undo (once Save succeeds, changes are in the DB).
- No DDL / table-structure editing.
- No SQL editor integration — preview is read-only text.

## Decisions (builder-check questions, resolved 2026-12-11)

1. **No-PK + non-round-trippable columns → gate.** Editing/deleting is
   disabled when the table has no primary key AND contains a `bytea`/`blob`
   or `json`/`jsonb` column (cell previews are lossy for these; `json` has no
   `=` operator on PG). The grid shows these rows read-only with a clear
   reason (title/tooltip on the disabled affordance). All-PK tables are
   unaffected — WHERE uses PK values only.
2. **Duplicate rows on no-PK tables → allowed, warned.** A delete/update whose
   WHERE matches N>1 rows is executed; the result modal warns
   `rows_affected > 1` ("N rows affected — table may contain duplicates").
   `rowKey` for staged edits is the row's **position within the fetched page**
   (page + index), not a content hash — duplicate content never collides.
   Overlay re-application after refetch re-keys by the same position scheme
   (positions are stable for an unchanging page result set; see lifecycle).
3. **Staged edits persist across navigation (option A).** They survive page
   changes, filter/sort changes, and refresh: after each refetch the staged
   overlay is re-applied (pending inserts re-inserted at their position,
   updates overlaid, deletes re-hidden/struck). Save may therefore commit
   rows not currently visible. Closing a tab with unsaved staged edits shows
   a confirm dialog. Leaving the app entirely follows the same confirm.
4. **Typed binding (overrides "bind all as strings").** Values bind with
   native sqlx types per JSON kind: bool → dialect bool (`1/0` literal on
   MySQL, real bool on PG/SQLite), number → i64/f64, string → text, null →
   NULL. Rationale: CSV import's string binding was never exercised on
   boolean columns; MySQL strict mode rejects `'true'` for numeric columns
   and SQLite would store text `'true'` where `0/1` lived. MySQL e2e fixture
   is out of budget (existing fixtures: SQLite in-memory + PG container) —
   MySQL verified manually.

Also settled (reviewer-flagged as decidable): **views are read-only** — the
sidebar already badges `view` objects; the grid disables the edit affordances
for them. Double-click on a cell opens the inline editor; single-click keeps
opening CellInspector (double-click path must not also open the inspector).
`json`/`bytes` wire-format cells (`{kind, v}`) are excluded from editing
anyway, so their unwrapping never reaches the write path.

## Constraints

- Backend: Rust + sqlx, `DbPool` enum (Postgres/MySql/Sqlite). sqlx
  `QueryBuilder` cannot be used generically across the enum — follow the
  existing per-dialect macro pattern from `import.rs` (`import_via!`).
- Frontend: React + TanStack Table + virtualizer in `src/components/DataView.tsx`.
  The grid is a custom div-based virtualized layout, not a full-featured
  editable table component — editing must be built into the existing cell
  markup.
- Reuse `quote_ident` (`state.rs`) and the transaction pattern from
  `run_import_inner`.
- Column metadata (`ColumnMeta`: `primary_key`, `nullable`, `data_type`, FK)
  is already fetched and available in the grid.

## Approaches considered

1. **Staged edits + Save with SQL preview (chosen — user's pick, DBeaver
   model).** Frontend keeps a pending-edit map; Save calls backend with
   structured ops, gets generated SQL back for a confirm dialog, then
   executes in one transaction. Trades: more frontend state (dirty cells,
   undo) and a two-phase command; gains: no accidental writes, reviewable SQL,
   atomic multi-row changes.
2. **Auto-commit per edit.** Simplest backend (one execute command), but
   wrong values hit the database immediately with no undo. Rejected as too
   dangerous for a tool meant to touch real data.
3. **Row dialogs (insert/edit/delete via modal only).** Least grid changes,
   but does not match the DBeaver-style inline experience the user asked for.
   Rejected per user choice.

## Design

### Backend

One new Tauri command:

```
write_rows(req: WriteRowsRequest) -> WriteRowsResult

WriteRowsRequest {
  connection_id, database?, schema?, table,
  dry_run: bool,            // true = return SQL only, no execution
  ops: Vec<RowOp>,
}

RowOp =
  | Insert { values: Map<column, JsonValue | null> }   // absent = DB default, null = explicit NULL
  | Update { where: Map<column, JsonValue>, set: Map<column, JsonValue> }
  | Delete { where: Map<column, JsonValue> }

WriteRowsResult {
  sql: Vec<String>,         // generated statements, one per op, for preview
  rows_affected: Vec<u64>,  // empty when dry_run
}
```

- **SQL generation** lives in the backend (it owns dialects): identifiers via
  `quote_ident`, string literals escaped per dialect, numbers/booleans/null
  rendered natively for the preview text.
- **Execution**: one transaction per call, commit on success, rollback on any
  error (same contract as `run_import_inner`). Bound parameters use **native
  typed binding** per JSON kind (see Decisions §4) — bool is dialect-appropriate
  (`1/0` on MySQL), never the string `'true'`.
- Per-dialect execution via a macro mirroring `import_via!` (sqlx type-system
  constraint, documented there).
- `dry_run=true` generates SQL (with literal values rendered) and returns
  without opening a transaction. The Save flow calls dry_run first, shows the
  preview, then calls again with `dry_run=false`.
- Result reports `rows_affected` per op; **>1 rows affected on a single-op
  update/delete raises the duplicate warning** in the result modal
  (Decisions §2).

### WHERE rules (update / delete)

- If the table has a primary key: `WHERE pk = old_value` (all PK columns,
  original values — even if the PK itself was edited, the old value matches).
- If no PK: `WHERE` every original column value of the row (old values),
  `col = val OR col IS NULL` per column for NULLs — **but only when the table
  passes the gate**: no `bytea`/`blob` and no `json`/`jsonb` columns
  (Decisions §1). Failing the gate disables edit/delete for the whole grid.
- If an UPDATE/DELETE matches **0 rows**, report it as a warning in the result
  ("row was modified or deleted elsewhere") instead of a hard error; staged
  edits for that op are dropped on refetch.

### Frontend (`DataView.tsx`)

State additions:

- `staged: Map<rowKey, StagedRow>` where `rowKey` is the row's **position in
  the fetched page** (`${page}:${index}`) — content-independent, so duplicate
  rows never collide (Decisions §2). Pending inserts use synthetic keys
  `__new_N` anchored to a page position.
- `StagedRow = { kind: 'update'|'insert'|'delete', cells: partial edits,
  original?: RowData, pending?: RowData }`.
- `editing: { rowKey, colIdx } | null` — the cell currently being typed into.

**Lifecycle (Decisions §3):** staged edits persist across page / filter / sort
/ refresh within the tab. After every refetch the overlay is re-applied:
updates overlaid onto the new page result by position key, deletes re-struck,
pending inserts re-inserted at their anchor position. Save commits the whole
staged set regardless of what is currently visible. Closing the tab (or app)
with staged edits shows a confirm dialog first. If a refetch shifts positions
because the underlying data changed, edits apply to whatever now sits at that
position — the preview SQL (which shows full old/new values) is the user's
last check before commit.

Interactions:

- **Double-click a cell** → inline `<input>` (or textarea-free single input);
  Enter commits the value to `staged`, Escape cancels. Cells that are
  `json`/`bytes` keep opening CellInspector instead. Single-click still opens
  the inspector; the double-click path must not also open it.
- **Read-only gates:** the whole grid disables edit/insert/delete affordances
  when the target is a **view**, or when it is a **no-PK table with
  bytea/json columns** (Decisions §1) — tooltip explains why.
- Dirty cells get a visual marker (e.g. amber background/border); staged
  insert rows and deleted rows are visually distinct (green tint / strikethrough).
- **Toolbar "+ Row"** → appends a pending insert row at the top of the grid,
  immediately in edit mode; empty untouched columns are omitted (DB defaults).
- **Delete**: click the row-number gutter to select a row (extends existing
  gutter), press `Delete` or a toolbar "🗑" → confirmation → row marked as
  staged-delete (remains visible struck-through until Save).
- **Toolbar** gains: `Save…` (enabled when staged non-empty), `Undo` (clears
  all staged edits and restores the grid).
- **Save flow**: `write_rows(dry_run=true)` → modal listing generated SQL →
  confirm → `write_rows(dry_run=false)` → on success clear staged + refetch
  current page; on error show the DB error text in the modal and keep staged
  edits (nothing was committed — transaction rolled back).
- Status bar shows `N unsaved changes`.

### Error handling

- Validation before call: update must have at least one `set` entry; insert
  must have ≥1 value.
- DB constraint errors (FK, NOT NULL, unique) surface verbatim from sqlx in
  the save modal; transaction guarantees no partial write.
- Staged edits survive a failed save; they are cleared only on success or Undo.

## Testing

- Rust unit tests: SQL generation for all 3 dialects × {insert, update,
  delete} × {PK table, no-PK table, NULL handling} — pure functions, no DB.
- Rust e2e (existing `e2e.rs` style, SQLite in-memory + Postgres container
  fixture): dry_run returns SQL and changes nothing; apply commits all ops;
  apply rolls back on a deliberately failing op; 0-rows-affected warning;
  >1-affected duplicate warning. MySQL is not in the e2e fixture budget —
  verified manually (Decisions §4).
- Frontend: covered via the existing UI e2e suite only if cheap; otherwise
  manual checklist (the grid's inline editing is hard to unit-test in the
  current setup).

## What's left to the builder

- Exact staged-map data structures and component split inside DataView.
- Input widget details (text input, per-dialect value parsing on input blur:
  numbers stay numbers, `true/false` → bool when the column type says so).
- Preview modal layout (reuse patterns from BackupModal / ImportCsvDialog).
- Where the row-selection gutter state lives.
