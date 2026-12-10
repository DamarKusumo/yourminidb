export type DbType = "postgres" | "mysql" | "sqlite";

export interface ConnectionConfig {
  id: string;
  name: string;
  db_type: DbType;
  host: string;
  port?: number | null;
  username: string;
  database: string;
  path: string;
  ssl_mode: string;
  password?: string | null;
}

export interface SavedConnection {
  id: string;
  name: string;
  db_type: DbType;
  host: string;
  port?: number | null;
  username: string;
  database: string;
  path: string;
  ssl_mode: string;
  has_password: boolean;
}

export interface FkRef {
  table: string;
  schema: string | null;
  database: string | null;
  local_columns: string[];
  ref_columns: string[];
}

export interface ColumnMeta {
  name: string;
  data_type: string;
  nullable: boolean;
  primary_key: boolean;
  fk?: FkRef;
}

export interface TableMeta {
  name: string;
  schema: string | null;
  kind: string;
  comment: string;
}

export interface SchemaMeta {
  name: string;
  comment: string;
}

export interface PropItem {
  label: string;
  value: string;
}

export interface FkFilter {
  columns: string[];
  values: unknown[];
}

export interface SortCol {
  column: string;
  desc: boolean;
}

export interface QueryRequest {
  connection_id: string;
  database?: string | null;
  schema?: string | null;
  table: string;
  page: number;
  page_size?: number | null;
  sort: SortCol[];
  filter: string;
  /** Task 9: FK drill-down filter; null/undefined = none. */
  fk?: FkFilter | null;
}

/** Structured cell from Rust: plain JSON primitives or {kind,v} objects. */
export type Cell =
  | null
  | boolean
  | number
  | string
  | { kind: string; v: unknown; len?: number };

export interface QueryResult {
  columns: ColumnMeta[];
  rows: Cell[][];
  page: number;
  page_size: number | null;
  has_more: boolean;
}

export interface Settings {
  pg_dump: string;
  pg_restore: string;
  mysqldump: string;
  mysql: string;
  sqlite3: string;
}

export type TabLevel = "database" | "schema" | "table";

export interface OpenTab {
  key: string;
  connectionId: string;
  connectionName: string;
  database?: string;
  schema?: string;
  table: string;
  level: TabLevel;
  /** TableMeta.kind — "table" | "view" | ...; gates row editing. */
  kind?: string;
  /** Task 9: FK drill-down filter applied on open. */
  initialFk?: FkFilter | null;
}

// ---- Backup specs (mirror Rust serde tag = "kind", rename_all = snake_case) ----

export interface PgDumpOptions {
  host: string;
  port: number;
  username: string;
  database: string;
  format: "custom" | "plain" | "directory" | "tar";
  compression?: number | null;
  jobs?: number | null;
  single_transaction: boolean;
  quick: boolean;
  lock_tables?: boolean | null;
  schemas: string[];
  tables: string[];
  schema_only: boolean;
  data_only: boolean;
  clean: boolean;
  if_exists: boolean;
  create: boolean;
  no_owner: boolean;
  no_privileges: boolean;
  no_tablespaces: boolean;
  no_comments: boolean;
  routines: boolean;
  triggers: boolean;
  events: boolean;
  column_inserts: boolean;
  extended_insert?: boolean | null;
  disable_triggers: boolean;
  verbose: boolean;
  extra_flags: string;
  output_path: string;
}

export interface PgRestoreOptions {
  host: string;
  port: number;
  username: string;
  database: string;
  format: "custom" | "plain" | "directory" | "tar";
  jobs?: number | null;
  clean: boolean;
  if_exists: boolean;
  no_owner: boolean;
  no_privileges: boolean;
  schema_only: boolean;
  data_only: boolean;
  schemas: string[];
  tables: string[];
  verbose: boolean;
  extra_flags: string;
  input_path: string;
}

export interface MysqlDumpOptions {
  host: string;
  port: number;
  username: string;
  database: string;
  schemas: string[];
  tables: string[];
  single_transaction: boolean;
  quick: boolean;
  lock_tables?: boolean | null;
  schema_only: boolean;
  data_only: boolean;
  no_owner: boolean;
  no_privileges: boolean;
  no_tablespaces: boolean;
  no_comments: boolean;
  routines: boolean;
  triggers: boolean;
  events: boolean;
  column_inserts: boolean;
  extended_insert?: boolean | null;
  disable_triggers: boolean;
  verbose: boolean;
  extra_flags: string;
  output_path: string;
}

export interface MysqlRestoreOptions {
  host: string;
  port: number;
  username: string;
  database: string;
  verbose: boolean;
  extra_flags: string;
  input_path: string;
}

export interface SqliteBackupOptions {
  source_path: string;
  output_path: string;
}

export interface ExecuteSqlOptions {
  db_type: DbType;
  host: string;
  port: number | null;
  username: string;
  database: string;
  schema: string | null;
  path: string;
  input_path: string;
  extra_flags: string;
}

export type BackupJobSpec =
  | ({ kind: "pg_dump" } & PgDumpOptions)
  | ({ kind: "pg_restore" } & PgRestoreOptions)
  | ({ kind: "mysql_dump" } & MysqlDumpOptions)
  | ({ kind: "mysql_restore" } & MysqlRestoreOptions)
  | ({ kind: "sqlite_backup" } & SqliteBackupOptions)
  | ({ kind: "execute_sql" } & ExecuteSqlOptions);

export interface StartedJob {
  job_id: string;
  preview: string;
}

export interface JobLog {
  job_id: string;
  stream: string;
  line: string;
}

export interface JobExit {
  job_id: string;
  code: number | null;
  success: boolean;
}

// ---- CSV import (mirror Rust import.rs field-for-field) ----

export interface MappingEntry {
  file_index: number;
  column: string;
}

export interface ImportCsvRequest {
  connection_id: string;
  database: string | null;
  schema: string | null;
  table: string;
  file_path: string;
  delimiter: string;
  has_header: boolean;
  mapping: MappingEntry[];
}

// ---- Row writes (mirror Rust write.rs RowOp: tag = "kind", snake_case) ----

export type RowOp =
  | { kind: "insert"; values: Record<string, Cell> }
  | { kind: "update"; where: Record<string, Cell>; set: Record<string, Cell> }
  | { kind: "delete"; where: Record<string, Cell> };

export interface WriteRowsRequest {
  connection_id: string;
  database: string | null;
  schema: string | null;
  table: string;
  dry_run: boolean;
  ops: RowOp[];
}

export interface WriteRowsResult {
  sql: string[];
  rows_affected: number[];
  warnings: string[];
}
