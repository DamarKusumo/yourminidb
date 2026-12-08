import { useEffect, useRef, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { api, onJobExit, onJobLog } from "../api";
import type {
  ColumnMeta,
  ImportCsvRequest,
  JobExit,
  JobLog,
  MappingEntry,
  OpenTab,
  StartedJob,
} from "../types";

interface Props {
  tab: OpenTab;
  onClose: () => void;
  onError: (msg: string) => void;
}

const DELIMITERS = [
  { label: "Comma (,)", value: "," },
  { label: "Semicolon (;)", value: ";" },
  { label: "Tab", value: "\t" },
  { label: "Pipe (|)", value: "|" },
];

/** Auto-match file names to targets case-insensitively; no names → positional placeholders. */
function buildDefaults(names: string[], targets: ColumnMeta[]): Record<number, string | null> {
  const map: Record<number, string | null> = {};
  if (names.length > 0) {
    const byLower = new Map(targets.map((t) => [t.name.toLowerCase(), t.name]));
    names.forEach((n, i) => {
      map[i] = byLower.get(n.trim().toLowerCase()) ?? null;
    });
  } else {
    targets.forEach((t, i) => {
      map[i] = t.name;
    });
  }
  return map;
}

/** CSV import: pick file → peek first line → map columns → run as a cancellable job. */
export default function ImportCsvDialog({ tab, onClose, onError }: Props) {
  const [filePath, setFilePath] = useState("");
  const [delimiter, setDelimiter] = useState(",");
  const [hasHeader, setHasHeader] = useState(true);
  const [targets, setTargets] = useState<ColumnMeta[]>([]);
  // null = no file or peek in flight; [] = peeked but no names (no header / empty file)
  const [fileColumns, setFileColumns] = useState<string[] | null>(null);
  const [mapping, setMapping] = useState<Record<number, string | null>>({});
  const [job, setJob] = useState<StartedJob | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [exit, setExit] = useState<JobExit | null>(null);
  const [running, setRunning] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api
      .getTableMetadata(tab.connectionId, tab.database, tab.schema, tab.table)
      .then(setTargets)
      .catch((e) => onError(String(e)));
  }, [tab]);

  useEffect(() => {
    if (!filePath) {
      setFileColumns(null);
      setMapping({});
      return;
    }
    setFileColumns(null);
    let cancelled = false;
    void api
      .peekCsv(filePath, delimiter, hasHeader)
      .then((names) => {
        if (cancelled) return;
        setFileColumns(names);
        setMapping(buildDefaults(names, targets));
      })
      .catch((e) => {
        if (cancelled) return;
        setFileColumns([]);
        onError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, delimiter, hasHeader, targets]);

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

  const pickFile = async () => {
    try {
      const path = await openFileDialog({
        multiple: false,
        filters: [{ name: "CSV / Text", extensions: ["csv", "txt", "tsv"] }],
      });
      if (path && typeof path === "string") setFilePath(path);
    } catch (e) {
      onError(String(e));
    }
  };

  // Header names when present; otherwise positional placeholders over the target columns.
  const rows =
    !filePath || fileColumns === null
      ? []
      : fileColumns.length > 0
        ? fileColumns.map((name, i) => ({ index: i, label: name }))
        : targets.map((_, i) => ({ index: i, label: `file column ${i + 1}` }));

  const entries: MappingEntry[] = [];
  for (const r of rows) {
    const col = mapping[r.index];
    if (col) entries.push({ file_index: r.index, column: col });
  }

  const start = async () => {
    if (!filePath || entries.length === 0) return;
    const req: ImportCsvRequest = {
      connection_id: tab.connectionId,
      database: tab.database ?? null,
      schema: tab.schema ?? null,
      table: tab.table,
      file_path: filePath,
      delimiter,
      has_header: hasHeader,
      mapping: entries,
    };
    try {
      setLogs([]);
      setExit(null);
      setRunning(true);
      const started = await api.startImportCsv(req);
      setJob(started);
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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="flex h-[75vh] w-full max-w-2xl flex-col rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-semibold text-zinc-100">Import CSV</h2>
            <span className="text-xs text-zinc-500">
              {tab.connectionName} · {tab.table}
            </span>
          </div>
          <button className="text-zinc-400 hover:text-zinc-100" onClick={onClose}>
            ×
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
              CSV file
            </label>
            <div className="flex gap-2">
              <input
                className="flex-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs"
                value={filePath}
                readOnly
                placeholder="No file selected"
              />
              <button
                className="rounded border border-zinc-600 px-3 py-1.5 text-sm text-zinc-200 hover:bg-zinc-800"
                onClick={() => void pickFile()}
              >
                Choose file…
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                Delimiter
              </label>
              <select
                className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm"
                value={delimiter}
                onChange={(e) => setDelimiter(e.target.value)}
              >
                {DELIMITERS.map((d) => (
                  <option key={d.value} value={d.value}>
                    {d.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-end pb-1.5">
              <label className="flex cursor-pointer items-center gap-2 text-sm text-zinc-300">
                <input
                  type="checkbox"
                  checked={hasHeader}
                  onChange={(e) => setHasHeader(e.target.checked)}
                />
                First line is header
              </label>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
              Column mapping
            </label>
            <div className="max-h-40 overflow-y-auto rounded border border-zinc-800 bg-zinc-950 p-2">
              {rows.length === 0 ? (
                <span className="text-xs text-zinc-600">
                  {!filePath
                    ? "— choose a CSV file —"
                    : fileColumns === null
                      ? "reading header…"
                      : "— no columns —"}
                </span>
              ) : (
                rows.map((r) => (
                  <div key={r.index} className="flex items-center gap-2 py-0.5">
                    <span className="w-44 truncate text-xs text-zinc-400" title={r.label}>
                      {r.label}
                    </span>
                    <span className="text-xs text-zinc-600">→</span>
                    <select
                      className="flex-1 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 text-xs"
                      value={mapping[r.index] ?? ""}
                      onChange={(e) =>
                        setMapping((m) => ({ ...m, [r.index]: e.target.value || null }))
                      }
                    >
                      <option value="">— skip —</option>
                      {targets.map((t) => (
                        <option key={t.name} value={t.name}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              className="rounded bg-emerald-700 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
              onClick={() => void start()}
              disabled={running || !filePath || entries.length === 0}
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
              className="min-h-24 flex-1 overflow-y-auto rounded border border-zinc-800 bg-black p-2 font-mono text-[11px] leading-relaxed"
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
