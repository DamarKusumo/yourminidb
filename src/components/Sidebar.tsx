import { useState } from "react";
import { api } from "../api";
import type { OpenTab, SavedConnection, SchemaMeta, TableMeta } from "../types";
import ContextMenu, { type MenuItem } from "./ContextMenu";

export interface BackupRequest {
  tab: OpenTab;
  mode: "backup" | "restore";
  presetSchemas?: string[];
  presetTables?: string[];
}

interface Props {
  connections: SavedConnection[];
  connectedIds: Set<string>;
  onOpenTable: (tab: OpenTab) => void;
  onOpenDatabase: (conn: SavedConnection, database: string) => void;
  onOpenSchema: (conn: SavedConnection, database: string, schema: string) => void;
  onRefresh: () => Promise<void>;
  onEdit: (c: SavedConnection) => void;
  onDelete: (id: string) => Promise<void>;
  onBackup: (req: BackupRequest) => void;
  onExecSql: (conn: SavedConnection, db: string | undefined, sc: string | undefined) => void;
  onImportCsv: (tab: OpenTab) => void;
}

interface TreeState {
  expanded: Set<string>;
  nodes: Record<string, TableMeta[] | SchemaMeta[] | string[]>;
}

export default function Sidebar({
  connections,
  connectedIds,
  onOpenTable,
  onOpenDatabase,
  onOpenSchema,
  onRefresh,
  onEdit,
  onDelete,
  onBackup,
  onExecSql,
  onImportCsv,
}: Props) {
  const [tree, setTree] = useState<TreeState>({ expanded: new Set(), nodes: {} });
  const [busy, setBusy] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(
    null,
  );

  const load = async (key: string, fetcher: () => Promise<unknown>) => {
    setBusy(key);
    try {
      const data = await fetcher();
      setTree((t) => ({ ...t, nodes: { ...t.nodes, [key]: data as never } }));
    } catch (e) {
      alert(String(e));
      setTree((t) => ({ ...t, nodes: { ...t.nodes, [key]: [] } }));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (key: string, fetcher: () => Promise<unknown>) => {
    const open = tree.expanded.has(key);
    const next = new Set(tree.expanded);
    if (open) next.delete(key);
    else next.add(key);
    setTree((t) => ({ ...t, expanded: next }));
    if (!open && tree.nodes[key] === undefined) await load(key, fetcher);
  };

  const openTable = (
    conn: SavedConnection,
    database: string | undefined,
    schema: string | undefined,
    table: string,
    kind?: string,
  ) => {
    const sc =
      schema ?? (conn.db_type === "postgres" ? "public" : conn.db_type === "sqlite" ? "main" : undefined);
    onOpenTable({
      key: `${conn.id}::${database ?? ""}::${sc ?? ""}::${table}`,
      connectionId: conn.id,
      connectionName: conn.name,
      database: database ?? (conn.database || undefined),
      schema: sc,
      table,
      level: "table",
      kind,
    });
  };

  const backupTable = (
    conn: SavedConnection,
    database: string | undefined,
    schema: string | undefined,
    table: string,
    mode: "backup" | "restore",
  ) => {
    const sc =
      schema ?? (conn.db_type === "postgres" ? "public" : conn.db_type === "sqlite" ? "main" : undefined);
    onBackup({
      tab: {
        key: `${conn.id}::${database ?? ""}::${sc ?? ""}::${table}`,
        connectionId: conn.id,
        connectionName: conn.name,
        database: database ?? (conn.database || undefined),
        schema: sc,
        table,
        level: "table",
      },
      mode,
      presetTables: [table],
      presetSchemas: sc ? [sc] : undefined,
    });
  };

  const importTable = (
    conn: SavedConnection,
    database: string | undefined,
    schema: string | undefined,
    table: string,
  ) => {
    const sc =
      schema ?? (conn.db_type === "postgres" ? "public" : conn.db_type === "sqlite" ? "main" : undefined);
    onImportCsv({
      key: `${conn.id}::${database ?? ""}::${sc ?? ""}::${table}`,
      connectionId: conn.id,
      connectionName: conn.name,
      database: database ?? (conn.database || undefined),
      schema: sc,
      table,
      level: "table",
    });
  };

  const openMenu = (e: React.MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  const connBackupTab = (conn: SavedConnection): OpenTab => ({
    key: `db:${conn.id}::${conn.database}`,
    connectionId: conn.id,
    connectionName: conn.name,
    database: conn.database || undefined,
    table: "",
    level: "database",
  });

  return (
    <aside className="flex w-64 shrink-0 flex-col border-r border-zinc-800 bg-zinc-900/50">
      <div className="flex h-9 items-center justify-between border-b border-zinc-800 px-3 text-xs font-semibold tracking-wide text-zinc-400 uppercase">
        Connections
        <button
          className="rounded px-1.5 py-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          onClick={() => void onRefresh()}
          title="Refresh"
        >
          ↻
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1 text-sm">
        {connections.length === 0 && (
          <div className="px-3 py-2 text-xs text-zinc-500">
            No connections yet. Click “+ Connection”.
          </div>
        )}
        {connections.map((conn) => (
          <ConnectionNode
            key={conn.id}
            conn={conn}
            connected={connectedIds.has(conn.id)}
            tree={tree}
            busy={busy}
            onToggle={toggle}
            onReload={load}
            onConnectToggle={async () => {
              try {
                if (connectedIds.has(conn.id)) await api.disconnect(conn.id);
                else await api.connect(conn.id);
                await onRefresh();
              } catch (e) {
                alert(String(e));
              }
            }}
            onOpenTable={openTable}
            onOpenDatabase={onOpenDatabase}
            onOpenSchema={onOpenSchema}
            onBackup={onBackup}
            onBackupTable={backupTable}
            onExecSql={onExecSql}
            onImportTable={importTable}
            onMenu={openMenu}
            onContextMenu={(e) =>
              openMenu(e, [
                { label: "Edit connection", onClick: () => onEdit(conn) },
                {
                  label: "Delete connection",
                  danger: true,
                  onClick: () => {
                    if (confirm(`Delete connection “${conn.name}”?`)) void onDelete(conn.id);
                  },
                },
                {
                  label: "Refresh",
                  onClick: () => {
                    void onRefresh();
                    // Also re-fetch the connection's subtree (only when connected —
                    // load() caches [] on error, which would block first expand).
                    if (connectedIds.has(conn.id))
                      void load(`dbs:${conn.id}`, () => api.listDatabases(conn.id));
                  },
                },
                {
                  label: "Backup…",
                  onClick: () => onBackup({ tab: connBackupTab(conn), mode: "backup" }),
                },
                {
                  label: "Restore…",
                  onClick: () => onBackup({ tab: connBackupTab(conn), mode: "restore" }),
                },
                {
                  label: "Execute SQL file…",
                  onClick: () => onExecSql(conn, conn.database || undefined, undefined),
                },
              ])
            }
          />
        ))}
      </div>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />
      )}
    </aside>
  );
}

function ConnectionNode({
  conn,
  connected,
  tree,
  busy,
  onToggle,
  onReload,
  onConnectToggle,
  onOpenTable,
  onOpenDatabase,
  onOpenSchema,
  onBackup,
  onBackupTable,
  onExecSql,
  onImportTable,
  onMenu,
  onContextMenu,
}: {
  conn: SavedConnection;
  connected: boolean;
  tree: TreeState;
  busy: string | null;
  onToggle: (key: string, fetcher: () => Promise<unknown>) => Promise<void>;
  onReload: (key: string, fetcher: () => Promise<unknown>) => void;
  onConnectToggle: () => Promise<void>;
  onOpenTable: (
    conn: SavedConnection,
    db: string | undefined,
    sc: string | undefined,
    table: string,
    kind?: string,
  ) => void;
  onOpenDatabase: (conn: SavedConnection, database: string) => void;
  onOpenSchema: (conn: SavedConnection, database: string, schema: string) => void;
  onBackup: (req: BackupRequest) => void;
  onBackupTable: (
    conn: SavedConnection,
    db: string | undefined,
    sc: string | undefined,
    table: string,
    mode: "backup" | "restore",
  ) => void;
  onExecSql: (conn: SavedConnection, db: string | undefined, sc: string | undefined) => void;
  onImportTable: (conn: SavedConnection, db: string | undefined, sc: string | undefined, table: string) => void;
  onMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  const dbKey = `dbs:${conn.id}`;
  const dbsOpen = tree.expanded.has(dbKey);
  const dbs = (tree.nodes[dbKey] as string[] | undefined) ?? [];

  return (
    <div className="select-none">
      <div
        className="flex cursor-pointer items-center gap-1.5 px-2 py-1 hover:bg-zinc-800/60"
        onClick={() => void onConnectToggle()}
        onContextMenu={onContextMenu}
        title={connected ? "Disconnect" : "Connect"}
      >
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${connected ? "bg-emerald-500" : "bg-zinc-600"}`}
        />
        <span className="truncate font-medium text-zinc-200">{conn.name}</span>
        <span className="ml-auto text-[10px] text-zinc-500 uppercase">{conn.db_type}</span>
      </div>

      {connected && (
        <div className="ml-3">
          <Branch
            label="Databases"
            open={dbsOpen}
            loading={busy === dbKey}
            depth={1}
            onClick={() => void onToggle(dbKey, () => api.listDatabases(conn.id))}
          />
          {dbsOpen &&
            dbs.map((db) => (
              <DatabaseNode
                key={db}
                conn={conn}
                db={db}
                tree={tree}
                busy={busy}
                onToggle={onToggle}
                onReload={onReload}
                onOpenTable={onOpenTable}
                onOpenDatabase={onOpenDatabase}
                onOpenSchema={onOpenSchema}
                onBackup={onBackup}
                onBackupTable={onBackupTable}
                onExecSql={onExecSql}
                onImportTable={onImportTable}
                onMenu={onMenu}
              />
            ))}
        </div>
      )}
    </div>
  );
}

function DatabaseNode({
  conn,
  db,
  tree,
  busy,
  onToggle,
  onReload,
  onOpenTable,
  onOpenDatabase,
  onOpenSchema,
  onBackup,
  onBackupTable,
  onExecSql,
  onImportTable,
  onMenu,
}: {
  conn: SavedConnection;
  db: string;
  tree: TreeState;
  busy: string | null;
  onToggle: (key: string, fetcher: () => Promise<unknown>) => Promise<void>;
  onReload: (key: string, fetcher: () => Promise<unknown>) => void;
  onOpenTable: (
    conn: SavedConnection,
    db: string | undefined,
    sc: string | undefined,
    table: string,
    kind?: string,
  ) => void;
  onOpenDatabase: (conn: SavedConnection, database: string) => void;
  onOpenSchema: (conn: SavedConnection, database: string, schema: string) => void;
  onBackup: (req: BackupRequest) => void;
  onBackupTable: (
    conn: SavedConnection,
    db: string | undefined,
    sc: string | undefined,
    table: string,
    mode: "backup" | "restore",
  ) => void;
  onExecSql: (conn: SavedConnection, db: string | undefined, sc: string | undefined) => void;
  onImportTable: (conn: SavedConnection, db: string | undefined, sc: string | undefined, table: string) => void;
  onMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
}) {
  // PG: expand to schemas; MySQL/SQLite: expand to tables
  const branchKey = `br:${conn.id}:${db}`;
  const open = tree.expanded.has(branchKey);
  const items = tree.nodes[branchKey] as (SchemaMeta | TableMeta)[] | undefined;
  const isPg = conn.db_type === "postgres";

  return (
    <div>
      <Branch
        label={db}
        open={open}
        loading={busy === branchKey}
        depth={2}
        kind={isPg ? "db" : undefined}
        onClick={() =>
          void onToggle(
            branchKey,
            isPg
              ? () => api.listSchemas(conn.id, db)
              : () => api.listTables(conn.id, db),
          )
        }
        onDoubleClick={() => onOpenDatabase(conn, db)}
        onContextMenu={(e) => {
          const tab: OpenTab = {
            key: `db:${conn.id}::${db}`,
            connectionId: conn.id,
            connectionName: conn.name,
            database: db,
            table: "",
            level: "database",
          };
          onMenu(e, [
            {
              label: "Refresh",
              onClick: () =>
                onReload(
                  branchKey,
                  isPg
                    ? () => api.listSchemas(conn.id, db)
                    : () => api.listTables(conn.id, db),
                ),
            },
            { label: "Backup…", onClick: () => onBackup({ tab, mode: "backup" }) },
            { label: "Restore…", onClick: () => onBackup({ tab, mode: "restore" }) },
            { label: "Execute SQL file…", onClick: () => onExecSql(conn, db, undefined) },
          ]);
        }}
      />
      {open &&
        (items ?? []).map((item) => {
          if (isPg) {
            const s = item as SchemaMeta;
            return (
              <SchemaNode
                key={`${db}/${s.name}`}
                conn={conn}
                db={db}
                schema={s.name}
                tree={tree}
                busy={busy}
                onToggle={onToggle}
                onReload={onReload}
                onOpenTable={onOpenTable}
                onOpenSchema={onOpenSchema}
                onBackup={onBackup}
                onBackupTable={onBackupTable}
                onExecSql={onExecSql}
                onImportTable={onImportTable}
                onMenu={onMenu}
              />
            );
          }
          const t = item as TableMeta;
          return (
            <TableLeaf
              key={`${db}/${t.name}`}
              conn={conn}
              db={db}
              schema={undefined}
              table={t}
              depth={3}
              onOpenTable={onOpenTable}
              onBackupTable={onBackupTable}
              onExecSql={onExecSql}
              onImportTable={onImportTable}
              onMenu={onMenu}
            />
          );
        })}
    </div>
  );
}

function SchemaNode({
  conn,
  db,
  schema,
  tree,
  busy,
  onToggle,
  onReload,
  onOpenTable,
  onOpenSchema,
  onBackup,
  onBackupTable,
  onExecSql,
  onImportTable,
  onMenu,
}: {
  conn: SavedConnection;
  db: string;
  schema: string;
  tree: TreeState;
  busy: string | null;
  onToggle: (key: string, fetcher: () => Promise<unknown>) => Promise<void>;
  onReload: (key: string, fetcher: () => Promise<unknown>) => void;
  onOpenTable: (
    conn: SavedConnection,
    db: string | undefined,
    sc: string | undefined,
    table: string,
    kind?: string,
  ) => void;
  onOpenSchema: (conn: SavedConnection, database: string, schema: string) => void;
  onBackup: (req: BackupRequest) => void;
  onBackupTable: (
    conn: SavedConnection,
    db: string | undefined,
    sc: string | undefined,
    table: string,
    mode: "backup" | "restore",
  ) => void;
  onExecSql: (conn: SavedConnection, db: string | undefined, sc: string | undefined) => void;
  onImportTable: (conn: SavedConnection, db: string | undefined, sc: string | undefined, table: string) => void;
  onMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
}) {
  const key = `tb:${conn.id}:${db}:${schema}`;
  const open = tree.expanded.has(key);
  const tables = (tree.nodes[key] as TableMeta[] | undefined) ?? [];

  return (
    <div>
      <Branch
        label={schema}
        open={open}
        loading={busy === key}
        depth={3}
        kind="schema"
        onClick={() => void onToggle(key, () => api.listTables(conn.id, db, schema))}
        onDoubleClick={() => onOpenSchema(conn, db, schema)}
        onContextMenu={(e) => {
          const tab: OpenTab = {
            key: `sc:${conn.id}::${db}::${schema}`,
            connectionId: conn.id,
            connectionName: conn.name,
            database: db,
            schema,
            table: "",
            level: "schema",
          };
          onMenu(e, [
            {
              label: "Refresh",
              onClick: () => onReload(key, () => api.listTables(conn.id, db, schema)),
            },
            {
              label: "Backup…",
              onClick: () => onBackup({ tab, mode: "backup", presetSchemas: [schema] }),
            },
            {
              label: "Restore…",
              onClick: () => onBackup({ tab, mode: "restore", presetSchemas: [schema] }),
            },
            { label: "Execute SQL file…", onClick: () => onExecSql(conn, db, schema) },
          ]);
        }}
      />
      {open &&
        tables.map((t) => (
          <TableLeaf
            key={t.name}
            conn={conn}
            db={db}
            schema={schema}
            table={t}
            depth={4}
            onOpenTable={onOpenTable}
            onBackupTable={onBackupTable}
            onExecSql={onExecSql}
            onImportTable={onImportTable}
            onMenu={onMenu}
          />
        ))}
    </div>
  );
}

function TableLeaf({
  conn,
  db,
  schema,
  table,
  depth,
  onOpenTable,
  onBackupTable,
  onExecSql,
  onImportTable,
  onMenu,
}: {
  conn: SavedConnection;
  db: string | undefined;
  schema: string | undefined;
  table: TableMeta;
  depth: number;
  onOpenTable: (
    conn: SavedConnection,
    db: string | undefined,
    sc: string | undefined,
    table: string,
    kind?: string,
  ) => void;
  onBackupTable: (
    conn: SavedConnection,
    db: string | undefined,
    sc: string | undefined,
    table: string,
    mode: "backup" | "restore",
  ) => void;
  onExecSql: (conn: SavedConnection, db: string | undefined, sc: string | undefined) => void;
  onImportTable: (conn: SavedConnection, db: string | undefined, sc: string | undefined, table: string) => void;
  onMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
}) {
  return (
    <div
      className="group flex cursor-pointer items-center gap-1.5 rounded px-2 py-1 hover:bg-zinc-800/60"
      style={{ paddingLeft: 8 + depth * 12 }}
      onClick={() => onOpenTable(conn, db, schema, table.name, table.kind)}
      onContextMenu={(e) =>
        onMenu(e, [
          { label: "Open", onClick: () => onOpenTable(conn, db, schema, table.name, table.kind) },
          {
            label: "Backup…",
            onClick: () => onBackupTable(conn, db, schema, table.name, "backup"),
          },
          {
            label: "Restore…",
            onClick: () => onBackupTable(conn, db, schema, table.name, "restore"),
          },
          { label: "Execute SQL file…", onClick: () => onExecSql(conn, db, schema) },
          {
            label: "Import CSV…",
            onClick: () => onImportTable(conn, db, schema, table.name),
          },
        ])
      }
      title="Click to open"
    >
      <span className="text-[10px] text-zinc-600">▤</span>
      <span className="truncate text-zinc-300">{table.name}</span>
      {table.kind === "view" && <span className="text-[10px] text-amber-600">view</span>}
      <button
        className="ml-auto hidden rounded px-1 text-[10px] text-zinc-500 hover:text-emerald-400 group-hover:block"
        title="Backup this table"
        onClick={(e) => {
          e.stopPropagation();
          onBackupTable(conn, db, schema, table.name, "backup");
        }}
      >
        ⬇
      </button>
    </div>
  );
}

function Branch({
  label,
  open,
  loading,
  depth,
  kind,
  onClick,
  onDoubleClick,
  onContextMenu,
}: {
  label: string;
  open: boolean;
  loading: boolean;
  depth: number;
  kind?: string;
  onClick: () => void;
  onDoubleClick?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  return (
    <div
      className="flex cursor-pointer items-center gap-1.5 rounded px-2 py-1 hover:bg-zinc-800/60"
      style={{ paddingLeft: 8 + (depth - 1) * 12 }}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
    >
      <span className="w-3 shrink-0 text-center text-[10px] text-zinc-500">
        {loading ? "…" : open ? "▾" : "▸"}
      </span>
      <span className="truncate text-zinc-300">{label}</span>
      {kind && <span className="ml-auto text-[10px] text-zinc-600 uppercase">{kind}</span>}
    </div>
  );
}
