import { useCallback, useEffect, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "./api";
import type { ConnectionConfig, FkFilter, FkRef, OpenTab, SavedConnection } from "./types";
import Sidebar, { type BackupRequest } from "./components/Sidebar";
import DataView from "./components/DataView";
import ObjectView from "./components/ObjectView";
import ConnectionDialog from "./components/ConnectionDialog";
import SettingsModal from "./components/SettingsModal";
import BackupModal from "./components/BackupModal";
import JobDialog from "./components/JobDialog";
import ImportCsvDialog from "./components/ImportCsvDialog";

export default function App() {
  const [connections, setConnections] = useState<SavedConnection[]>([]);
  const [connectedIds, setConnectedIds] = useState<Set<string>>(new Set());
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [showConnDialog, setShowConnDialog] = useState(false);
  const [editingConn, setEditingConn] = useState<ConnectionConfig | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [backupReq, setBackupReq] = useState<BackupRequest | null>(null);
  const [execReq, setExecReq] = useState<{
    connectionId: string;
    database?: string;
    schema?: string;
    inputPath: string;
  } | null>(null);
  const [importTab, setImportTab] = useState<OpenTab | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dirtyTabs, setDirtyTabs] = useState<Set<string>>(new Set());

  /** DataView reports staged-edit state; bail out when unchanged (no loop). */
  const handleDirtyChange = useCallback((key: string, dirty: boolean) => {
    setDirtyTabs((prev) => {
      if (prev.has(key) === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  // Confirm before quitting with unsaved row changes (spec: lifecycle §3).
  useEffect(() => {
    const win = getCurrentWindow();
    const unlisten = win.onCloseRequested(async (event) => {
      if (dirtyTabs.size === 0) return;
      if (!window.confirm("You have unsaved row changes. Quit anyway?")) {
        event.preventDefault();
      }
    });
    return () => {
      void unlisten.then((f) => f());
    };
  }, [dirtyTabs]);

  const refreshConnections = useCallback(async () => {
    try {
      const list = await api.listConnections();
      setConnections(list);
      const ids = new Set<string>();
      await Promise.all(
        list.map(async (c) => {
          if (await api.isConnected(c.id)) ids.add(c.id);
        }),
      );
      setConnectedIds(ids);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    void refreshConnections();
  }, [refreshConnections]);

  const openTable = (tab: OpenTab) => {
    setTabs((prev) => {
      const i = prev.findIndex((t) => t.key === tab.key);
      if (i < 0) return [...prev, tab];
      // FK navigation replaces the stored tab (fresh initialFk → refetch);
      // a normal open of an already-open tab just focuses it (no refetch).
      if (tab.initialFk === undefined) return prev;
      const next = [...prev];
      next[i] = tab;
      return next;
    });
    setActiveKey(tab.key);
  };

  const openDatabase = (conn: SavedConnection, database: string) => {
    openTable({
      key: `db:${conn.id}::${database}`,
      connectionId: conn.id,
      connectionName: conn.name,
      database,
      table: "",
      level: "database",
    });
  };

  const openSchema = (conn: SavedConnection, database: string, schema: string) => {
    openTable({
      key: `sc:${conn.id}::${database}::${schema}`,
      connectionId: conn.id,
      connectionName: conn.name,
      database,
      schema,
      table: "",
      level: "schema",
    });
  };

  const openFkTarget = (from: OpenTab, ref: FkRef, fk: FkFilter) => {
    const database = ref.database ?? from.database;
    const schema = ref.schema ?? from.schema;
    openTable({
      key: `${from.connectionId}::${database ?? ""}::${schema ?? ""}::${ref.table}`,
      connectionId: from.connectionId,
      connectionName: from.connectionName,
      database,
      schema,
      table: ref.table,
      level: "table",
      initialFk: fk,
    });
  };

  const closeTab = (key: string) => {
    setDirtyTabs((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setTabs((prev) => {
      const next = prev.filter((t) => t.key !== key);
      setActiveKey((cur) => {
        if (cur !== key) return cur;
        return next.length ? next[next.length - 1].key : null;
      });
      return next;
    });
  };

  const activeTab = tabs.find((t) => t.key === activeKey) ?? null;
  const activeConn = activeTab
    ? (connections.find((c) => c.id === activeTab.connectionId) ?? null)
    : null;

  const execSqlFile = (conn: SavedConnection, database?: string, schema?: string) => {
    void (async () => {
      try {
        const path = await openFileDialog({
          multiple: false,
          filters: [{ name: "SQL", extensions: ["sql"] }],
        });
        if (path && typeof path === "string")
          setExecReq({ connectionId: conn.id, database, schema, inputPath: path });
      } catch (e) {
        setError(String(e));
      }
    })();
  };

  return (
    <div className="flex h-full flex-col bg-zinc-950 text-zinc-200">
      {/* Title bar / toolbar */}
      <header className="flex h-10 shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-900 px-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <span className="inline-block h-2.5 w-2.5 rounded-sm bg-emerald-500" />
          YourMiniDB
        </div>
        <div className="flex items-center gap-2">
          <button
            className="rounded px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
            onClick={() => {
              setEditingConn(null);
              setShowConnDialog(true);
            }}
          >
            + Connection
          </button>
          <button
            className="rounded px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
            onClick={() => setShowSettings(true)}
          >
            Settings
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <Sidebar
          connections={connections}
          connectedIds={connectedIds}
          onOpenTable={openTable}
          onOpenDatabase={openDatabase}
          onOpenSchema={openSchema}
          onRefresh={refreshConnections}
          onEdit={(c) => {
            setEditingConn({
              id: c.id,
              name: c.name,
              db_type: c.db_type,
              host: c.host,
              port: c.port ?? null,
              username: c.username,
              database: c.database,
              path: c.path,
              ssl_mode: c.ssl_mode,
              password: null,
            });
            setShowConnDialog(true);
          }}
          onDelete={async (id) => {
            try {
              await api.deleteConnection(id);
              setTabs((prev) => prev.filter((t) => t.connectionId !== id));
              await refreshConnections();
            } catch (e) {
              setError(String(e));
            }
          }}
          onBackup={setBackupReq}
          onExecSql={execSqlFile}
          onImportCsv={setImportTab}
        />

        <main className="flex min-w-0 flex-1 flex-col">
          {/* Tab strip */}
          {tabs.length > 0 && (
            <div className="flex h-9 shrink-0 items-end gap-0 overflow-x-auto border-b border-zinc-800 bg-zinc-900/60">
              {tabs.map((t) => (
                <div
                  key={t.key}
                  className={`group flex max-w-56 cursor-pointer items-center gap-2 border-r border-zinc-800 px-3 py-1.5 text-xs ${
                    t.key === activeKey
                      ? "bg-zinc-950 text-emerald-400"
                      : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
                  }`}
                  onClick={() => setActiveKey(t.key)}
                >
                  <span className="truncate">
                    {t.level === "table" ? t.table : t.level === "database" ? t.database : t.schema}
                  </span>
                  <button
                    className="ml-auto rounded px-1 text-zinc-500 hover:text-zinc-200"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (
                        dirtyTabs.has(t.key) &&
                        !window.confirm("This tab has unsaved changes. Close anyway?")
                      ) {
                        return;
                      }
                      closeTab(t.key);
                    }}
                    title="Close"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="min-h-0 flex-1">
            {/* Table tabs stay mounted (hidden when inactive) so staged edits
                survive tab switches; only the active one is visible. */}
            {tabs
              .filter((t) => t.level === "table")
              .map((t) => (
                <div
                  key={t.key}
                  className={t.key === activeKey ? "h-full" : "hidden"}
                >
                  <DataView
                    tab={t}
                    active={t.key === activeKey}
                    onDirtyChange={handleDirtyChange}
                    onBackup={() => setBackupReq({ tab: t, mode: "backup" })}
                    onNavigateFk={(ref, fk) => openFkTarget(t, ref, fk)}
                  />
                </div>
              ))}
            {activeTab && activeTab.level !== "table" && activeConn ? (
              <ObjectView
                key={activeTab.key}
                tab={activeTab}
                conn={activeConn}
                onOpenObject={(level, name) => {
                  if (level === "database") openDatabase(activeConn, name);
                  else openSchema(activeConn, activeTab.database ?? activeConn.database, name);
                }}
                onOpenTable={openTable}
              />
            ) : null}
            {!activeTab && (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-zinc-500">
                <div className="text-4xl">🗄️</div>
                <div className="text-sm">
                  Connect to a database and double-click a table to open it
                </div>
              </div>
            )}
          </div>
        </main>
      </div>

      {error && (
        <div className="fixed right-4 bottom-4 z-50 max-w-md rounded border border-red-800 bg-red-950/90 px-3 py-2 text-xs text-red-200 shadow-lg">
          <div className="mb-1 flex justify-between gap-4">
            <span className="font-semibold">Error</span>
            <button onClick={() => setError(null)}>×</button>
          </div>
          <pre className="whitespace-pre-wrap">{error}</pre>
        </div>
      )}

      {showConnDialog && (
        <ConnectionDialog
          initial={editingConn}
          onClose={() => setShowConnDialog(false)}
          onSaved={async () => {
            setShowConnDialog(false);
            await refreshConnections();
          }}
          onError={setError}
        />
      )}

      {showSettings && (
        <SettingsModal onClose={() => setShowSettings(false)} onError={setError} />
      )}

      {backupReq && (
        <BackupModal
          tab={backupReq.tab}
          initialMode={backupReq.mode}
          presetSchemas={backupReq.presetSchemas}
          presetTables={backupReq.presetTables}
          onClose={() => setBackupReq(null)}
          onError={setError}
        />
      )}

      {execReq && (
        <JobDialog
          title="Execute SQL file"
          connectionId={execReq.connectionId}
          database={execReq.database}
          schema={execReq.schema}
          inputPath={execReq.inputPath}
          onClose={() => setExecReq(null)}
          onError={setError}
        />
      )}

      {importTab && (
        <ImportCsvDialog
          tab={importTab}
          onClose={() => setImportTab(null)}
          onError={setError}
        />
      )}
    </div>
  );
}
