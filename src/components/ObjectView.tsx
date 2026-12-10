import { useEffect, useState } from "react";
import { api } from "../api";
import type {
  OpenTab,
  PropItem,
  SavedConnection,
  SchemaMeta,
  TableMeta,
} from "../types";

interface Props {
  tab: OpenTab;
  conn: SavedConnection;
  onOpenObject: (level: "database" | "schema", name: string, comment?: string) => void;
  onOpenTable: (tab: OpenTab) => void;
}

interface GridRow {
  name: string;
  kind: string;
  comment: string;
  isSchema: boolean;
}

export default function ObjectView({ tab, conn, onOpenObject, onOpenTable }: Props) {
  const [props, setProps] = useState<PropItem[]>([]);
  const [rows, setRows] = useState<GridRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // PG database tabs list schemas; everything else (MySQL/SQLite db, any schema) lists tables.
  const showSchemas = tab.level === "database" && conn.db_type === "postgres";

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      setError(null);
      try {
        const [p, objs] = await Promise.all([
          tab.level === "schema"
            ? api.getSchemaProperties(tab.connectionId, tab.database ?? "", tab.schema ?? "")
            : api.getDatabaseProperties(tab.connectionId, tab.database ?? ""),
          showSchemas
            ? api.listSchemas(tab.connectionId, tab.database)
            : api.listTables(tab.connectionId, tab.database, tab.schema),
        ]);
        if (cancelled) return;
        setProps(p);
        setRows(
          showSchemas
            ? (objs as SchemaMeta[]).map((s) => ({
                name: s.name,
                kind: "",
                comment: s.comment,
                isSchema: true,
              }))
            : (objs as TableMeta[]).map((t) => ({
                name: t.name,
                kind: t.kind,
                comment: t.comment ?? "",
                isSchema: false,
              })),
        );
      } catch (e) {
        if (cancelled) return;
        setError(String(e));
        setProps([]);
        setRows([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tab.key, showSchemas]); // eslint-disable-line react-hooks/exhaustive-deps

  const openRow = (r: GridRow) => {
    if (r.isSchema) {
      onOpenObject("schema", r.name, r.comment);
      return;
    }
    const sc =
      tab.schema ??
      (conn.db_type === "postgres" ? "public" : conn.db_type === "sqlite" ? "main" : undefined);
    onOpenTable({
      key: `${conn.id}::${tab.database ?? ""}::${sc ?? ""}::${r.name}`,
      connectionId: conn.id,
      connectionName: conn.name,
      database: tab.database,
      schema: sc,
      table: r.name,
      level: "table",
      kind: r.kind,
    });
  };

  return (
    <div className="flex h-full flex-col">
      {/* Breadcrumb */}
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-800 bg-zinc-900/40 px-3 text-xs">
        <span className="font-medium text-zinc-300">
          {tab.connectionName}
          {tab.database ? ` / ${tab.database}` : ""}
          {tab.schema ? ` / ${tab.schema}` : ""}
        </span>
        <span className="ml-auto text-[10px] text-zinc-600 uppercase">{tab.level}</span>
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-900 bg-red-950/60 px-3 py-1.5 text-xs text-red-300">
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {loading && (
          <div className="px-3 py-1.5 text-[11px] text-zinc-500" aria-busy="true">
            …
          </div>
        )}

        {/* Properties (read-only label/value form) */}
        <div>
          <div className="border-b border-zinc-800 bg-zinc-900/40 px-3 py-1.5 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">
            Properties
          </div>
          {props.map((p) => (
            <div key={p.label} className="flex border-b border-zinc-900 text-[12px]">
              <div className="w-52 shrink-0 border-r border-zinc-900 bg-zinc-900/30 px-3 py-1.5 text-zinc-400">
                {p.label}
              </div>
              <div className="min-w-0 flex-1 px-3 py-1.5 break-all text-zinc-200">{p.value}</div>
            </div>
          ))}
          {!loading && !error && props.length === 0 && (
            <div className="px-3 py-2 text-xs text-zinc-600">No properties</div>
          )}
        </div>

        {/* Object grid — plain DOM rows (no virtualizer).
            shortcut: plain DOM rows; typical schemas < 500 tables — switch to the
            existing virtualizer pattern if schemas with thousands of tables become common. */}
        <div>
          <div className="flex border-b border-zinc-700 bg-zinc-900 text-[11px] font-semibold text-zinc-400">
            <div className="h-7 w-64 shrink-0 border-r border-zinc-800 px-3 leading-7">Name</div>
            {!showSchemas && (
              <div className="h-7 w-28 shrink-0 border-r border-zinc-800 px-3 leading-7">Type</div>
            )}
            <div className="h-7 flex-1 border-r border-zinc-800 px-3 leading-7">Comment</div>
          </div>
          {rows.map((r) => (
            <div
              key={r.name}
              className="flex cursor-pointer border-b border-zinc-900 text-[12px] hover:bg-zinc-800/40"
              onClick={() => openRow(r)}
              title={r.isSchema ? "Open schema" : "Open table"}
            >
              <div className="w-64 shrink-0 truncate border-r border-zinc-900 px-3 py-1.5 text-zinc-200">
                {r.name}
              </div>
              {!showSchemas && (
                <div className="w-28 shrink-0 truncate border-r border-zinc-900 px-3 py-1.5 text-zinc-500">
                  {r.kind}
                </div>
              )}
              <div
                className="min-w-0 flex-1 truncate border-r border-zinc-900 px-3 py-1.5 text-zinc-400"
                title={r.comment}
              >
                {r.comment}
              </div>
            </div>
          ))}
          {!loading && !error && rows.length === 0 && (
            <div className="px-3 py-4 text-center text-sm text-zinc-600">No objects</div>
          )}
        </div>
      </div>
    </div>
  );
}
