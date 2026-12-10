import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  BackupJobSpec,
  ColumnMeta,
  ConnectionConfig,
  ImportCsvRequest,
  JobExit,
  JobLog,
  PropItem,
  QueryRequest,
  QueryResult,
  SavedConnection,
  SchemaMeta,
  Settings,
  StartedJob,
  TableMeta,
  WriteRowsRequest,
  WriteRowsResult,
} from "./types";

export const api = {
  listConnections: () => invoke<SavedConnection[]>("list_connections"),
  saveConnection: (config: ConnectionConfig) =>
    invoke<void>("save_connection", { config }),
  deleteConnection: (id: string) => invoke<void>("delete_connection", { id }),
  testConnection: (config: ConnectionConfig) =>
    invoke<string>("test_connection", { config }),
  connect: (id: string) => invoke<void>("connect", { id }),
  disconnect: (id: string) => invoke<void>("disconnect", { id }),
  isConnected: (id: string) => invoke<boolean>("is_connected", { id }),

  listDatabases: (id: string) => invoke<string[]>("list_databases", { id }),
  listSchemas: (id: string, database?: string) =>
    invoke<SchemaMeta[]>("list_schemas", { id, database: database ?? null }),
  listTables: (id: string, database?: string, schema?: string) =>
    invoke<TableMeta[]>("list_tables", {
      id,
      database: database ?? null,
      schema: schema ?? null,
    }),
  getTableMetadata: (
    id: string,
    database: string | undefined,
    schema: string | undefined,
    table: string,
  ) =>
    invoke<ColumnMeta[]>("get_table_metadata", {
      id,
      database: database ?? null,
      schema: schema ?? null,
      table,
    }),
  queryTableData: (req: QueryRequest) =>
    invoke<QueryResult>("query_table_data", { req }),
  // Always pass `database` — an omitted database yields an empty panel.
  getDatabaseProperties: (id: string, database: string) =>
    invoke<PropItem[]>("get_database_properties", { id, database }),
  getSchemaProperties: (id: string, database: string, schema: string) =>
    invoke<PropItem[]>("get_schema_properties", { id, database, schema }),

  getSettings: () => invoke<Settings>("get_settings"),
  saveSettings: (settings: Settings) =>
    invoke<void>("save_settings", { settings }),
  detectCliTools: () => invoke<Record<string, { path: string | null; source: string | null }>>(
    "detect_cli_tools",
  ),

  previewBackupCommand: (password: string, spec: BackupJobSpec) =>
    invoke<string>("preview_backup_command", { password, spec }),
  startBackupRestoreJob: (password: string, spec: BackupJobSpec) =>
    invoke<StartedJob>("start_backup_restore_job", { password, spec }),
  cancelBackupRestoreJob: (jobId: string) =>
    invoke<void>("cancel_backup_restore_job", { jobId }),

  peekCsv: (filePath: string, delimiter: string, hasHeader: boolean) =>
    invoke<string[]>("peek_csv", { filePath, delimiter, hasHeader }),
  startImportCsv: (req: ImportCsvRequest) =>
    invoke<StartedJob>("start_import_csv", { req }),

  writeRows: (req: WriteRowsRequest) =>
    invoke<WriteRowsResult>("write_rows", { req }),
};

export function onJobLog(cb: (log: JobLog) => void): Promise<UnlistenFn> {
  return listen<JobLog>("job-log", (e) => cb(e.payload));
}

export function onJobExit(cb: (exit: JobExit) => void): Promise<UnlistenFn> {
  return listen<JobExit>("job-exit", (e) => cb(e.payload));
}

export function newId(): string {
  return crypto.randomUUID();
}
