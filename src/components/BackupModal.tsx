import { useEffect, useMemo, useRef, useState } from "react";
import { open as openFileDialog, save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { api, onJobExit, onJobLog } from "../api";
import type {
  BackupJobSpec,
  JobExit,
  JobLog,
  OpenTab,
  SchemaMeta,
  StartedJob,
} from "../types";

type Mode = "backup" | "restore";
type TabId = "general" | "format" | "objects" | "preview";

interface Props {
  tab: OpenTab;
  initialMode?: "backup" | "restore";
  presetSchemas?: string[];
  presetTables?: string[];
  onClose: () => void;
  onError: (msg: string) => void;
}

interface ChecklistItem {
  name: string;
  checked: boolean;
}

export default function BackupModal({
  tab,
  initialMode,
  presetSchemas,
  presetTables,
  onClose,
  onError,
}: Props) {
  const [mode, setMode] = useState<Mode>(initialMode ?? "backup");
  const [activeTab, setActiveTab] = useState<TabId>("general");

  // General
  const [schemas, setSchemas] = useState<ChecklistItem[]>([]);
  const [tables, setTables] = useState<ChecklistItem[]>([]);
  const [outputPath, setOutputPath] = useState("");
  const [inputPath, setInputPath] = useState("");
  const [password, setPassword] = useState("");

  // Format & performance
  const [format, setFormat] = useState<"custom" | "plain" | "directory" | "tar">("custom");
  const [compression, setCompression] = useState<number>(6);
  const [jobs, setJobs] = useState<number>(1);
  const [singleTransaction, setSingleTransaction] = useState(false);
  const [quick, setQuick] = useState(false);
  const [lockTables, setLockTables] = useState<"default" | "on" | "off">("default");

  // Objects & data
  const [flags, setFlags] = useState({
    schema_only: false,
    data_only: false,
    clean: false,
    if_exists: false,
    create: false,
    no_owner: false,
    no_privileges: false,
    no_tablespaces: false,
    no_comments: false,
    routines: false,
    triggers: false,
    events: false,
    column_inserts: false,
    extended_insert: "default" as "default" | "on" | "off",
    disable_triggers: false,
    verbose: false,
  });
  const [extraFlags, setExtraFlags] = useState("");

  // Job
  const [preview, setPreview] = useState("");
  const [job, setJob] = useState<StartedJob | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [exit, setExit] = useState<JobExit | null>(null);
  const [running, setRunning] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);

  // Load schema/table checklists
  useEffect(() => {
    void (async () => {
      try {
        const [dbs, tbs] = await Promise.all([
          api.listSchemas(tab.connectionId, tab.database).catch(() => [] as SchemaMeta[]),
          api
            .listTables(tab.connectionId, tab.database, tab.schema)
            .catch(() => [] as { name: string }[]),
        ]);
        // No preset → keep default (unchecked, as before); preset → only preset items checked.
        setSchemas(
          dbs.map((s) => ({ name: s.name, checked: presetSchemas?.includes(s.name) ?? false })),
        );
        setTables(
          tbs.map((t) => ({ name: t.name, checked: presetTables?.includes(t.name) ?? false })),
        );
      } catch {
        // checklist is optional
      }
    })();
  }, [tab, presetSchemas, presetTables]);

  // Event listeners for job logs
  useEffect(() => {
    const unsubs: Array<() => void> = [];
    void onJobLog((log: JobLog) => {
      if (job && log.job_id === job.job_id) {
        setLogs((prev) => [...prev, `[${log.stream}] ${log.line}`]);
      }
    }).then((u) => unsubs.push(u));
    void onJobExit((e: JobExit) => {
      if (job && e.job_id === job.job_id) {
        setExit(e);
        setRunning(false);
      }
    }).then((u) => unsubs.push(u));
    return () => unsubs.forEach((u) => u());
  }, [job]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  const selectedSchemaNames = schemas.filter((s) => s.checked).map((s) => s.name);
  const selectedTableNames = tables.filter((t) => t.checked).map((t) => t.name);

  const lockVal = lockTables === "default" ? null : lockTables === "on";
  const extVal =
    flags.extended_insert === "default"
      ? null
      : flags.extended_insert === "on";

  // Resolve connection details once (type + host/username for backup CLI)
  const [connType, setConnType] = useState<"postgres" | "mysql" | "sqlite">("postgres");
  const [connMeta, setConnMeta] = useState<{
    host: string;
    port: number | null;
    username: string;
    path: string;
    db_type: string;
  } | null>(null);
  useEffect(() => {
    void (async () => {
      const list = await api.listConnections().catch(() => []);
      const c = list.find((x) => x.id === tab.connectionId);
      if (c) {
        setConnType(c.db_type);
        setConnMeta({
          host: c.host,
          port: c.port ?? null,
          username: c.username,
          path: c.path,
          db_type: c.db_type,
        });
      }
    })();
  }, [tab.connectionId]);

  const spec: BackupJobSpec | null = useMemo(() => {
    const baseConn = {
      host: "localhost",
      port: connType === "postgres" ? 5432 : 3306,
      username: "",
      database: tab.database ?? "",
    };
    void baseConn;

    if (connType === "sqlite") {
      if (mode === "backup") {
        return {
          kind: "sqlite_backup",
          source_path: tab.connectionName, // replaced below with real path
          output_path: outputPath,
        };
      }
      return null; // sqlite restore not in engine (open file instead)
    }

    if (connType === "postgres") {
      if (mode === "backup") {
        return {
          kind: "pg_dump",
          host: "",
          port: 5432,
          username: "",
          database: tab.database ?? "",
          format,
          compression,
          jobs: jobs > 0 ? jobs : null,
          single_transaction: singleTransaction,
          quick,
          lock_tables: lockVal,
          schemas: selectedSchemaNames,
          tables: selectedTableNames,
          schema_only: flags.schema_only,
          data_only: flags.data_only,
          clean: flags.clean,
          if_exists: flags.if_exists,
          create: flags.create,
          no_owner: flags.no_owner,
          no_privileges: flags.no_privileges,
          no_tablespaces: flags.no_tablespaces,
          no_comments: flags.no_comments,
          routines: flags.routines,
          triggers: flags.triggers,
          events: flags.events,
          column_inserts: flags.column_inserts,
          extended_insert: extVal,
          disable_triggers: flags.disable_triggers,
          verbose: flags.verbose,
          extra_flags: extraFlags,
          output_path: outputPath,
        };
      }
      return {
        kind: "pg_restore",
        host: "",
        port: 5432,
        username: "",
        database: tab.database ?? "",
        format,
        jobs: jobs > 0 ? jobs : null,
        clean: flags.clean,
        if_exists: flags.if_exists,
        no_owner: flags.no_owner,
        no_privileges: flags.no_privileges,
        schema_only: flags.schema_only,
        data_only: flags.data_only,
        schemas: selectedSchemaNames,
        tables: selectedTableNames,
        verbose: flags.verbose,
        extra_flags: extraFlags,
        input_path: inputPath,
      };
    }

    // mysql
    if (mode === "backup") {
      return {
        kind: "mysql_dump",
        host: "",
        port: 3306,
        username: "",
        database: tab.database ?? "",
        schemas: selectedSchemaNames,
        tables: selectedTableNames,
        single_transaction: singleTransaction,
        quick,
        lock_tables: lockVal,
        schema_only: flags.schema_only,
        data_only: flags.data_only,
        no_owner: flags.no_owner,
        no_privileges: flags.no_privileges,
        no_tablespaces: flags.no_tablespaces,
        no_comments: flags.no_comments,
        routines: flags.routines,
        triggers: flags.triggers,
        events: flags.events,
        column_inserts: flags.column_inserts,
        extended_insert: extVal,
        disable_triggers: flags.disable_triggers,
        verbose: flags.verbose,
        extra_flags: extraFlags,
        output_path: outputPath,
      };
    }
    return {
      kind: "mysql_restore",
      host: "",
      port: 3306,
      username: "",
      database: tab.database ?? "",
      verbose: flags.verbose,
      extra_flags: extraFlags,
      input_path: inputPath,
    };
  }, [
    connType,
    mode,
    tab,
    format,
    compression,
    jobs,
    singleTransaction,
    quick,
    lockVal,
    selectedSchemaNames,
    selectedTableNames,
    flags,
    extVal,
    extraFlags,
    outputPath,
    inputPath,
  ]);

  // Fill host/username/path from the saved connection so preview and run match.
  const enrichedSpec = useMemo(() => {
    if (!spec) return null;
    const s = { ...spec } as Record<string, unknown>;
    if (connMeta && "host" in s) {
      s.host = connMeta.host;
      if (connMeta.port != null) s.port = connMeta.port;
      s.username = connMeta.username;
      if (connMeta.db_type === "sqlite" && s.kind === "sqlite_backup") {
        s.source_path = connMeta.path;
      }
    }
    return s as unknown as BackupJobSpec;
  }, [spec, connMeta]);

  // Live preview
  useEffect(() => {
    if (!enrichedSpec) {
      setPreview("");
      return;
    }
    let cancelled = false;
    void api
      .previewBackupCommand(password, enrichedSpec)
      .then((p) => {
        if (!cancelled) setPreview(p);
      })
      .catch((e) => {
        if (!cancelled) setPreview(`// preview error: ${String(e)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [enrichedSpec, password]);

  const start = async () => {
    if (!enrichedSpec) return;
    try {
      setLogs([]);
      setExit(null);
      setRunning(true);
      const started = await api.startBackupRestoreJob(password, enrichedSpec);
      setJob(started);
      setPreview(started.preview);
      setActiveTab("preview");
    } catch (e) {
      setRunning(false);
      onError(String(e));
    }
  };

  const cancel = async () => {
    if (!job) return;
    try {
      await api.cancelBackupRestoreJob(job.job_id);
    } catch (e) {
      onError(String(e));
    }
  };

  const pickOutput = async () => {
    const path = await saveFileDialog({
      defaultPath: mode === "backup" ? "backup.sql" : undefined,
      filters:
        connType === "postgres" && format === "custom"
          ? [{ name: "Custom dump", extensions: ["dump"] }]
          : [{ name: "SQL", extensions: ["sql"] }],
    });
    if (path) setOutputPath(path);
  };

  const pickInput = async () => {
    const path = await openFileDialog({
      multiple: false,
      filters: [{ name: "Dump / SQL", extensions: ["dump", "sql", "tar", "gz"] }],
    });
    if (path && typeof path === "string") setInputPath(path);
  };

  const tabBtn = (id: TabId, label: string) => (
    <button
      className={`px-3 py-1.5 text-xs font-medium ${
        activeTab === id
          ? "border-b-2 border-emerald-500 text-emerald-400"
          : "text-zinc-400 hover:text-zinc-200"
      }`}
      onClick={() => setActiveTab(id)}
    >
      {label}
    </button>
  );

  const chk = (key: keyof typeof flags, label: string) => (
    <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300 hover:text-zinc-100">
      <input
        type="checkbox"
        checked={flags[key] as boolean}
        onChange={(e) => setFlags({ ...flags, [key]: e.target.checked })}
        className="accent-emerald-600"
      />
      {label}
    </label>
  );

  const checklist = (
    items: ChecklistItem[],
    setItems: (v: ChecklistItem[]) => void,
    title: string,
  ) => (
    <div className="flex min-h-0 flex-col">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-[11px] font-medium text-zinc-400 uppercase">{title}</span>
        <div className="flex gap-1 text-[10px]">
          <button
            className="text-zinc-500 hover:text-zinc-200"
            onClick={() => setItems(items.map((i) => ({ ...i, checked: true })))}
          >
            All
          </button>
          <button
            className="text-zinc-500 hover:text-zinc-200"
            onClick={() => setItems(items.map((i) => ({ ...i, checked: false })))}
          >
            None
          </button>
        </div>
      </div>
      <div className="h-40 overflow-y-auto rounded border border-zinc-800 bg-zinc-950 p-1.5">
        {items.length === 0 && (
          <div className="px-1 py-1 text-[11px] text-zinc-600">none found</div>
        )}
        {items.map((it) => (
          <label
            key={it.name}
            className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-xs text-zinc-300 hover:bg-zinc-900"
          >
            <input
              type="checkbox"
              checked={it.checked}
              onChange={(e) =>
                setItems(
                  items.map((x) =>
                    x.name === it.name ? { ...x, checked: e.target.checked } : x,
                  ),
                )
              }
              className="accent-emerald-600"
            />
            <span className="truncate">{it.name}</span>
          </label>
        ))}
      </div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="flex h-[90vh] w-full max-w-4xl flex-col rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-semibold text-zinc-100">Backup &amp; Restore</h2>
            <div className="flex rounded border border-zinc-700 text-xs">
              <button
                className={`px-3 py-1 ${mode === "backup" ? "bg-emerald-800/70 text-emerald-100" : "text-zinc-400"}`}
                onClick={() => setMode("backup")}
                disabled={running}
              >
                Backup
              </button>
              <button
                className={`px-3 py-1 ${mode === "restore" ? "bg-emerald-800/70 text-emerald-100" : "text-zinc-400"}`}
                onClick={() => setMode("restore")}
                disabled={running || connType === "sqlite"}
              >
                Restore
              </button>
            </div>
            <span className="text-xs text-zinc-500">
              {tab.connectionName} · {tab.table || tab.database}
            </span>
          </div>
          <button className="text-zinc-400 hover:text-zinc-100" onClick={onClose}>
            ×
          </button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-zinc-800 px-2">
          {tabBtn("general", "General")}
          {tabBtn("format", "Format & Performance")}
          {tabBtn("objects", "Objects & Data")}
          {tabBtn("preview", "Command Preview & Console")}
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {activeTab === "general" && (
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-3">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                    Password
                  </label>
                  <input
                    type="password"
                    className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="DB password (sent via PGPASSWORD / MYSQL_PWD)"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                    {mode === "backup" ? "Output file" : "Input file"}
                  </label>
                  <div className="flex gap-2">
                    <input
                      className="flex-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs"
                      value={mode === "backup" ? outputPath : inputPath}
                      onChange={(e) =>
                        mode === "backup"
                          ? setOutputPath(e.target.value)
                          : setInputPath(e.target.value)
                      }
                      placeholder="/path/to/file"
                    />
                    <button
                      className="rounded border border-zinc-700 px-2 text-xs text-zinc-300 hover:bg-zinc-800"
                      onClick={() => (mode === "backup" ? pickOutput() : pickInput())}
                    >
                      Browse…
                    </button>
                  </div>
                </div>
                {connType === "postgres" && mode === "backup" && (
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                      Binary override (uses Settings if blank)
                    </label>
                    <input
                      className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs"
                      placeholder="pg_dump"
                      disabled
                    />
                  </div>
                )}
              </div>
              <div className="space-y-4">
                {checklist(schemas, setSchemas, "Schemas / databases")}
                {checklist(tables, setTables, "Tables (optional filter)")}
              </div>
            </div>
          )}

          {activeTab === "format" && (
            <div className="space-y-4">
              {connType === "postgres" && (
                <div>
                  <label className="mb-1.5 block text-[11px] font-medium text-zinc-400 uppercase">
                    Format
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        ["custom", "Custom -Fc"],
                        ["plain", "Plain SQL -Fp"],
                        ["directory", "Directory -Fd"],
                        ["tar", "Tar -Ft"],
                      ] as const
                    ).map(([v, label]) => (
                      <button
                        key={v}
                        className={`rounded px-3 py-1.5 text-xs ${
                          format === v
                            ? "bg-emerald-800/70 text-emerald-100"
                            : "border border-zinc-700 text-zinc-400 hover:bg-zinc-800"
                        }`}
                        onClick={() => setFormat(v)}
                        disabled={running}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-3 gap-4">
                {connType === "postgres" && (
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                      Compression 0–9 (-Z)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={9}
                      className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm"
                      value={compression}
                      onChange={(e) => setCompression(Number(e.target.value))}
                      disabled={running}
                    />
                  </div>
                )}
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                    Parallel jobs (-j)
                  </label>
                  <input
                    type="number"
                    min={1}
                    className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm"
                    value={jobs}
                    onChange={(e) => setJobs(Number(e.target.value))}
                    disabled={running}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                    Lock tables
                  </label>
                  <select
                    className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm"
                    value={lockTables}
                    onChange={(e) => setLockTables(e.target.value as typeof lockTables)}
                    disabled={running}
                  >
                    <option value="default">default</option>
                    <option value="on">--lock-tables</option>
                    <option value="off">--skip-lock-tables</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap gap-4 pt-2">
                <label className="flex items-center gap-2 text-xs text-zinc-300">
                  <input
                    type="checkbox"
                    checked={singleTransaction}
                    onChange={(e) => setSingleTransaction(e.target.checked)}
                    className="accent-emerald-600"
                    disabled={running}
                  />
                  --single-transaction
                </label>
                <label className="flex items-center gap-2 text-xs text-zinc-300">
                  <input
                    type="checkbox"
                    checked={quick}
                    onChange={(e) => setQuick(e.target.checked)}
                    className="accent-emerald-600"
                    disabled={running}
                  />
                  --quick
                </label>
              </div>
            </div>
          )}

          {activeTab === "objects" && (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-3">
                {chk("schema_only", "--schema-only")}
                {chk("data_only", "--data-only")}
                {chk("clean", "--clean")}
                {chk("if_exists", "--if-exists")}
                {chk("create", "--create")}
                {chk("no_owner", "--no-owner")}
                {chk("no_privileges", "--no-privileges")}
                {chk("no_tablespaces", "--no-tablespaces")}
                {chk("no_comments", "--no-comments")}
                {chk("routines", "--routines")}
                {chk("triggers", "--triggers")}
                {chk("events", "--events")}
                {chk("column_inserts", "--column-inserts")}
                {chk("disable_triggers", "--disable-triggers")}
                {chk("verbose", "--verbose")}
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                  Extended insert
                </label>
                <select
                  className="w-48 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm"
                  value={flags.extended_insert}
                  onChange={(e) =>
                    setFlags({
                      ...flags,
                      extended_insert: e.target.value as typeof flags.extended_insert,
                    })
                  }
                  disabled={running}
                >
                  <option value="default">default</option>
                  <option value="on">--extended-insert</option>
                  <option value="off">--no-extended-insert</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                  Extra CLI flags
                </label>
                <input
                  className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs"
                  placeholder="--exclude-table=foo --no-privileges …"
                  value={extraFlags}
                  onChange={(e) => setExtraFlags(e.target.value)}
                  disabled={running}
                />
              </div>
            </div>
          )}

          {activeTab === "preview" && (
            <div className="flex h-full flex-col gap-3">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                  Command preview
                </label>
                <pre className="max-h-28 overflow-auto rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-emerald-300">
                  {preview || "// select options…"}
                </pre>
              </div>

              <div className="flex items-center gap-2">
                <button
                  className="rounded bg-emerald-700 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
                  onClick={() => void start()}
                  disabled={running || (!outputPath && mode === "backup") || (!inputPath && mode === "restore")}
                >
                  {running ? "Running…" : mode === "backup" ? "Start Backup" : "Start Restore"}
                </button>
                <button
                  className="rounded border border-red-800 px-3 py-1.5 text-sm text-red-400 hover:bg-red-950 disabled:opacity-40"
                  onClick={() => void cancel()}
                  disabled={!running || !job}
                >
                  Cancel
                </button>
                {exit && (
                  <span
                    className={`text-xs ${exit.success ? "text-emerald-400" : "text-red-400"}`}
                  >
                    {exit.success ? "✓ completed" : `✗ exit ${exit.code ?? "?"}`}
                  </span>
                )}
              </div>

              <div className="min-h-0 flex-1">
                <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                  Live console
                </label>
                <div
                  ref={logRef}
                  className="h-full max-h-72 min-h-40 overflow-y-auto rounded border border-zinc-800 bg-black p-2 font-mono text-[11px] leading-relaxed"
                >
                  {logs.length === 0 ? (
                    <span className="text-zinc-600">— no output yet —</span>
                  ) : (
                    logs.map((l, i) => (
                      <div
                        key={i}
                        className={
                          l.startsWith("[stderr]")
                            ? "text-amber-400"
                            : l.startsWith("[system]")
                              ? "text-sky-400"
                              : "text-zinc-300"
                        }
                      >
                        {l}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
