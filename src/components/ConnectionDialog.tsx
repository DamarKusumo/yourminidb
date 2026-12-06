import { useState } from "react";
import { api, newId } from "../api";
import type { ConnectionConfig, DbType } from "../types";

interface Props {
  initial: ConnectionConfig | null;
  onClose: () => void;
  onSaved: () => void;
  onError: (msg: string) => void;
}

const empty = (): ConnectionConfig => ({
  id: newId(),
  name: "",
  db_type: "postgres",
  host: "localhost",
  port: 5432,
  username: "postgres",
  database: "postgres",
  path: "",
  ssl_mode: "",
  password: "",
});

export default function ConnectionDialog({ initial, onClose, onSaved, onError }: Props) {
  const [cfg, setCfg] = useState<ConnectionConfig>(initial ?? empty());
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const set = <K extends keyof ConnectionConfig>(k: K, v: ConnectionConfig[K]) =>
    setCfg((c) => ({ ...c, [k]: v }));

  const onType = (t: DbType) => {
    setCfg((c) => ({
      ...c,
      db_type: t,
      port: t === "postgres" ? 5432 : t === "mysql" ? 3306 : c.port,
      username: t === "postgres" ? "postgres" : t === "mysql" ? "root" : c.username,
      database: t === "sqlite" ? "" : c.database || (t === "postgres" ? "postgres" : ""),
      ssl_mode: t === "postgres" ? (c.ssl_mode || "prefer") : "",
    }));
  };

  const test = async () => {
    setTesting(true);
    setTestMsg(null);
    try {
      const msg = await api.testConnection(cfg);
      setTestMsg(`✓ ${msg}`);
    } catch (e) {
      setTestMsg(`✗ ${String(e)}`);
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      await api.saveConnection(cfg);
      onSaved();
    } catch (e) {
      onError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const field = "w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-200 focus:border-emerald-600 focus:outline-none";
  const label = "mb-1 block text-[11px] font-medium text-zinc-400 uppercase";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-lg rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <h2 className="text-sm font-semibold text-zinc-100">
            {initial ? "Edit Connection" : "New Connection"}
          </h2>
          <button className="text-zinc-400 hover:text-zinc-100" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3 p-4">
          <div className="col-span-2">
            <label className={label}>Name</label>
            <input className={field} value={cfg.name} onChange={(e) => set("name", e.target.value)} placeholder="My DB" />
          </div>

          <div className="col-span-2">
            <label className={label}>Type</label>
            <div className="flex gap-2">
              {(["postgres", "mysql", "sqlite"] as DbType[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`flex-1 rounded px-3 py-1.5 text-sm ${
                    cfg.db_type === t
                      ? "bg-emerald-800/70 text-emerald-100"
                      : "border border-zinc-700 text-zinc-400 hover:bg-zinc-800"
                  }`}
                  onClick={() => onType(t)}
                >
                  {t === "postgres" ? "PostgreSQL" : t === "mysql" ? "MySQL" : "SQLite"}
                </button>
              ))}
            </div>
          </div>

          {cfg.db_type === "sqlite" ? (
            <div className="col-span-2">
              <label className={label}>Database file path</label>
              <input
                className={field}
                value={cfg.path}
                onChange={(e) => set("path", e.target.value)}
                placeholder="C:\\data\\app.db"
              />
            </div>
          ) : (
            <>
              <div>
                <label className={label}>Host</label>
                <input className={field} value={cfg.host} onChange={(e) => set("host", e.target.value)} />
              </div>
              <div>
                <label className={label}>Port</label>
                <input
                  className={field}
                  type="number"
                  value={cfg.port ?? ""}
                  onChange={(e) => set("port", e.target.value ? Number(e.target.value) : null)}
                />
              </div>
              <div>
                <label className={label}>Username</label>
                <input className={field} value={cfg.username} onChange={(e) => set("username", e.target.value)} />
              </div>
              <div>
                <label className={label}>Database</label>
                <input className={field} value={cfg.database} onChange={(e) => set("database", e.target.value)} />
              </div>
              <div className="col-span-2">
                <label className={label}>Password {initial?.password === null ? "(stored — leave blank to keep)" : ""}</label>
                <input
                  className={field}
                  type="password"
                  value={cfg.password ?? ""}
                  onChange={(e) => set("password", e.target.value)}
                  placeholder="••••••••"
                />
              </div>
              {cfg.db_type === "postgres" && (
                <div className="col-span-2">
                  <label className={label}>SSL mode</label>
                  <select
                    className={field}
                    value={cfg.ssl_mode}
                    onChange={(e) => set("ssl_mode", e.target.value)}
                  >
                    <option value="">(default)</option>
                    <option value="disable">disable</option>
                    <option value="allow">allow</option>
                    <option value="prefer">prefer</option>
                    <option value="require">require</option>
                  </select>
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-2 border-t border-zinc-800 px-4 py-3">
          {testMsg && (
            <span
              className={`truncate text-xs ${testMsg.startsWith("✓") ? "text-emerald-400" : "text-red-400"}`}
            >
              {testMsg}
            </span>
          )}
          <div className="ml-auto flex gap-2">
            <button
              className="rounded border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800"
              onClick={() => void test()}
              disabled={testing}
            >
              {testing ? "Testing…" : "Test"}
            </button>
            <button
              className="rounded border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800"
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              className="rounded bg-emerald-700 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
              onClick={() => void save()}
              disabled={saving || !cfg.name.trim()}
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
