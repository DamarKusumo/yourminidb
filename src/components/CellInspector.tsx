import type { Cell, ColumnMeta } from "../types";

interface Props {
  column: ColumnMeta | null;
  cell: Cell;
  onClose: () => void;
}

function cellKind(cell: Cell): string {
  if (cell === null) return "null";
  if (typeof cell === "boolean") return "bool";
  if (typeof cell === "number") return "number";
  if (typeof cell === "string") return "string";
  if (typeof cell === "object" && cell !== null && "kind" in cell) return cell.kind;
  return "unknown";
}

function cellDisplay(cell: Cell): string {
  if (cell === null) return "NULL";
  if (typeof cell === "boolean") return cell ? "true" : "false";
  if (typeof cell === "number") return String(cell);
  if (typeof cell === "string") return cell;
  if (typeof cell === "object" && cell !== null && "kind" in cell) {
    if (cell.kind === "json") return JSON.stringify(cell.v, null, 2);
    if (cell.kind === "bytes") {
      return `${cell.v}\n\n(${cell.len ?? 0} bytes total)`;
    }
    if (cell.kind === "unknown") return String(cell.v);
    return String(cell.v);
  }
  return JSON.stringify(cell, null, 2);
}

function isPrettyJson(cell: Cell): boolean {
  if (typeof cell === "object" && cell !== null && "kind" in cell && cell.kind === "json") {
    return true;
  }
  if (typeof cell === "string") {
    const t = cell.trim();
    return (t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"));
  }
  return false;
}

export default function CellInspector({ column, cell, onClose }: Props) {
  if (!column) return null;
  const kind = cellKind(cell);
  const text = isPrettyJson(cell) && typeof cell === "string"
    ? (() => { try { return JSON.stringify(JSON.parse(cell), null, 2); } catch { return cell; } })()
    : cellDisplay(cell);

  return (
    <div className="absolute top-0 right-0 bottom-0 z-30 flex w-96 flex-col border-l border-zinc-700 bg-zinc-900 shadow-2xl">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-zinc-800 px-3 text-xs">
        <span className="font-semibold text-zinc-200">Cell Inspector</span>
        <button className="text-zinc-400 hover:text-zinc-100" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="border-b border-zinc-800 px-3 py-2 text-xs">
        <div className="mb-1 truncate font-medium text-emerald-400">{column.name}</div>
        <div className="flex flex-wrap gap-2 text-zinc-500">
          <span>{column.data_type || "?"}</span>
          <span>·</span>
          <span>{column.nullable ? "nullable" : "not null"}</span>
          {column.primary_key && <span className="text-amber-500">PK</span>}
          <span className="ml-auto rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase">
            {kind}
          </span>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {cell === null ? (
          <span className="text-xs text-zinc-500 italic">NULL</span>
        ) : (
          <pre className="text-xs leading-relaxed break-all whitespace-pre-wrap text-zinc-200">
            {text}
          </pre>
        )}
      </div>
    </div>
  );
}

export function cellToDisplay(cell: Cell): { text: string; badge: string; cls: string } {
  if (cell === null) return { text: "NULL", badge: "null", cls: "text-zinc-600 italic" };
  if (typeof cell === "boolean")
    return { text: cell ? "true" : "false", badge: "bool", cls: "text-sky-400" };
  if (typeof cell === "number")
    return { text: String(cell), badge: "num", cls: "text-orange-300" };
  if (typeof cell === "string")
    return { text: cell, badge: "", cls: "text-zinc-200" };
  if (typeof cell === "object" && cell !== null && "kind" in cell) {
    switch (cell.kind) {
      case "json": {
        const s = JSON.stringify(cell.v);
        return {
          text: s.length > 120 ? s.slice(0, 120) + "…" : s,
          badge: "json",
          cls: "text-violet-300",
        };
      }
      case "bytes":
        return {
          text: String(cell.v),
          badge: cell.len != null ? `blob ${cell.len}B` : "blob",
          cls: "text-amber-300 font-mono text-[11px]",
        };
      case "decimal":
        return { text: String(cell.v), badge: "dec", cls: "text-orange-200" };
      case "uuid":
        return { text: String(cell.v), badge: "uuid", cls: "text-cyan-300" };
      case "temporal":
        return { text: String(cell.v), badge: "time", cls: "text-teal-300" };
      case "text":
        return { text: String(cell.v), badge: "", cls: "text-zinc-200" };
      default:
        return { text: String(cell.v), badge: cell.kind, cls: "text-zinc-400" };
    }
  }
  return { text: JSON.stringify(cell), badge: "", cls: "text-zinc-300" };
}
