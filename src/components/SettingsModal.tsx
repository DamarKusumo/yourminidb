import { useEffect, useState } from "react";
import { api } from "../api";
import type { Settings } from "../types";

interface Props {
  onClose: () => void;
  onError: (msg: string) => void;
}

const TOOLS: { key: keyof Settings; label: string; bin: string }[] = [
  { key: "pg_dump", label: "pg_dump", bin: "pg_dump" },
  { key: "pg_restore", label: "pg_restore", bin: "pg_restore" },
  { key: "mysqldump", label: "mysqldump", bin: "mysqldump" },
  { key: "mysql", label: "mysql", bin: "mysql" },
  { key: "sqlite3", label: "sqlite3 (optional)", bin: "sqlite3" },
];

export default function SettingsModal({ onClose, onError }: Props) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [detected, setDetected] = useState<
    Record<string, { path: string | null; source: string | null }>
  >({});
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        setSettings(await api.getSettings());
        setDetected(await api.detectCliTools());
      } catch (e) {
        onError(String(e));
      }
    })();
  }, [onError]);

  const save = async () => {
    if (!settings) return;
    try {
      await api.saveSettings(settings);
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      onError(String(e));
    }
  };

  const field =
    "w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs text-zinc-200 focus:border-emerald-600 focus:outline-none";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-xl rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <h2 className="text-sm font-semibold text-zinc-100">Settings — CLI Binary Paths</h2>
          <button className="text-zinc-400 hover:text-zinc-100" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="space-y-3 p-4">
          <p className="text-xs text-zinc-500">
            Leave blank to auto-detect from <code className="text-zinc-400">PATH</code>. Detected
            locations are shown below each field.
          </p>
          {!settings ? (
            <div className="text-sm text-zinc-500">Loading…</div>
          ) : (
            TOOLS.map((t) => {
              const d = detected[t.key];
              return (
                <div key={t.key}>
                  <label className="mb-1 block text-[11px] font-medium text-zinc-400 uppercase">
                    {t.label}
                  </label>
                  <input
                    className={field}
                    value={settings[t.key]}
                    placeholder={t.bin}
                    onChange={(e) =>
                      setSettings({ ...settings, [t.key]: e.target.value })
                    }
                  />
                  <div className="mt-0.5 text-[10px] text-zinc-600">
                    {d?.path
                      ? `detected (${d.source}): ${d.path}`
                      : `not found on PATH — set a path to enable ${t.bin}`}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          <button
            className="rounded border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800"
            onClick={onClose}
          >
            Close
          </button>
          <button
            className="rounded bg-emerald-700 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
            onClick={() => void save()}
            disabled={!settings}
          >
            {saved ? "Saved ✓" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
