import { useEffect, useMemo, useRef, useState } from "react";
import { api, onJobExit, onJobLog } from "../api";
import type { BackupJobSpec, DbType, JobExit, JobLog, StartedJob } from "../types";

interface Props {
  title: string;
  connectionId: string;
  database?: string;
  schema?: string;
  inputPath: string;
  onClose: () => void;
  onError: (msg: string) => void;
}

/** Resolve connection + preview/start/cancel an execute_sql job (job wiring mirrors BackupModal). */
export default function JobDialog({
  title,
  connectionId,
  database,
  schema,
  inputPath,
  onClose,
  onError,
}: Props) {
  const [conn, setConn] = useState<{
    name: string;
    db_type: DbType;
    host: string;
    port: number | null;
    username: string;
    database: string;
    path: string;
  } | null>(null);
  const [password, setPassword] = useState("");
  const [preview, setPreview] = useState("");
  const [job, setJob] = useState<StartedJob | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [exit, setExit] = useState<JobExit | null>(null);
  const [running, setRunning] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void (async () => {
      const list = await api.listConnections().catch(() => []);
      const c = list.find((x) => x.id === connectionId);
      if (c)
        setConn({
          name: c.name,
          db_type: c.db_type,
          host: c.host,
          port: c.port ?? null,
          username: c.username,
          database: c.database,
          path: c.path,
        });
    })();
  }, [connectionId]);

  const spec: BackupJobSpec | null = useMemo(() => {
    if (!conn) return null;
    return {
      kind: "execute_sql",
      db_type: conn.db_type,
      host: conn.host,
      port: conn.port,
      username: conn.username,
      database: database ?? conn.database,
      schema: conn.db_type === "postgres" ? (schema ?? null) : null,
      path: conn.db_type === "sqlite" ? conn.path : "",
      input_path: inputPath,
      extra_flags: "",
    };
  }, [conn, database, schema, inputPath]);

  // sqlite ignores the password (backend never reads it); postgres/mysql pass it via env.
  const jobPassword = conn?.db_type === "sqlite" ? "" : password;

  useEffect(() => {
    if (!spec) {
      setPreview("");
      return;
    }
    let cancelled = false;
    void api
      .previewBackupCommand(jobPassword, spec)
      .then((p) => {
        if (!cancelled) setPreview(p);
      })
      .catch((e) => {
        if (!cancelled) setPreview(`// preview error: ${String(e)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [spec, jobPassword]);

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

  const start = async () => {
    if (!spec) return;
    try {
      setLogs([]);
      setExit(null);
      setRunning(true);
      const started = await api.startBackupRestoreJob(jobPassword, spec);
      setJob(started);
      setPreview(started.preview);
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

  const isSqlite = conn?.db_type === "sqlite";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="flex h-[75vh] w-full max-w-2xl flex-col rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-semibold text-zinc-100">{title}</h2>
            <span className="text-xs text-zinc-500">
              {conn ? `${conn.name} · ${conn.db_type}` : "…"}
            </span>
          </div>
          <button className="text-zinc-400 hover:text-zinc-100" onClick={onClose}>
            ×
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                Password
              </label>
              {isSqlite ? (
                <div className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-600">
                  not used for sqlite
                </div>
              ) : (
                <input
                  type="password"
                  className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="DB password (sent via PGPASSWORD / MYSQL_PWD)"
                />
              )}
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                SQL file
              </label>
              <input
                className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs"
                value={inputPath}
                readOnly
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
              Command preview
            </label>
            <pre className="max-h-24 overflow-auto rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-emerald-300">
              {preview || "// resolving connection…"}
            </pre>
          </div>

          <div className="flex items-center gap-2">
            <button
              className="rounded bg-emerald-700 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
              onClick={() => void start()}
              disabled={running || !spec}
            >
              {running ? "Running…" : "Start"}
            </button>
            <button
              className="rounded border border-red-800 px-3 py-1.5 text-sm text-red-400 hover:bg-red-950 disabled:opacity-40"
              onClick={() => void cancel()}
              disabled={!running || !job}
            >
              Cancel
            </button>
            {exit && (
              <span className={`text-xs ${exit.success ? "text-emerald-400" : "text-red-400"}`}>
                {exit.success ? "✓ completed" : `✗ exit ${exit.code ?? "?"}`}
              </span>
            )}
          </div>

          <div className="flex min-h-0 flex-1 flex-col">
            <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
              Live console
            </label>
            <div
              ref={logRef}
              className="min-h-32 flex-1 overflow-y-auto rounded border border-zinc-800 bg-black p-2 font-mono text-[11px] leading-relaxed"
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
      </div>
    </div>
  );
}
