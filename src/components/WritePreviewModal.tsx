interface Props {
  sql: string[];
  warnings: string[];
  error: string | null;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Save confirmation: generated SQL preview, then apply (spec: DBeaver model). */
export default function WritePreviewModal({
  sql,
  warnings,
  error,
  busy,
  onConfirm,
  onCancel,
}: Props) {
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60">
      <div className="flex max-h-[80vh] w-[min(680px,92vw)] flex-col rounded border border-zinc-700 bg-zinc-950 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
          <span className="text-sm font-semibold text-zinc-200">
            Save {sql.length} statement{sql.length === 1 ? "" : "s"}
          </span>
          <button
            className="rounded px-2 text-zinc-500 hover:text-zinc-200"
            onClick={onCancel}
            disabled={busy}
            title="Close"
          >
            ×
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
          <pre className="whitespace-pre-wrap font-mono text-[12px] leading-relaxed text-emerald-300/90">
            {sql.map((s, i) => (
              <div key={i} className="flex gap-2">
                <span className="select-none text-zinc-600">{i + 1}.</span>
                <span>{s};</span>
              </div>
            ))}
          </pre>

          {warnings.length > 0 && (
            <div className="mt-3 rounded border border-amber-800 bg-amber-950/50 px-3 py-2 text-xs text-amber-300">
              {warnings.map((w, i) => (
                <div key={i}>⚠ {w}</div>
              ))}
            </div>
          )}

          {error && (
            <div className="mt-3 rounded border border-red-800 bg-red-950/50 px-3 py-2 text-xs text-red-300">
              <div className="mb-1 font-semibold">Failed — nothing was committed (transaction rolled back)</div>
              <pre className="whitespace-pre-wrap">{error}</pre>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-2.5">
          <button
            className="rounded border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
            onClick={onCancel}
            disabled={busy}
          >
            {error ? "Close" : "Cancel"}
          </button>
          <button
            className="rounded border border-emerald-700 bg-emerald-900/60 px-3 py-1.5 text-xs text-emerald-200 hover:bg-emerald-900 disabled:opacity-40"
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? "Running…" : error ? "Try again" : "Confirm & Run"}
          </button>
        </div>
      </div>
    </div>
  );
}
