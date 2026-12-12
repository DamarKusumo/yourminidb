import type { Cell, ColumnMeta, RowOp } from "./types";

/** One staged change against the grid (spec: staged-edit model). */
export interface StagedRow {
  kind: "update" | "insert" | "delete";
  /** column name → committed new value; only touched columns; {} for delete */
  changes: Record<string, Cell>;
  /** original fetched row snapshot (update/delete); null for insert */
  original: Cell[] | null;
}

/** key: `${page}:${rowIndex}` | `new:${n}` */
export type StagedMap = Map<string, StagedRow>;

/** null = editable; otherwise the reason to show the user (spec Decisions §1). */
export function editGateReason(columns: ColumnMeta[], tabKind?: string): string | null {
  if (tabKind === "view") return "Views are read-only";
  const hasPk = columns.some((c) => c.primary_key);
  if (!hasPk && columns.some((c) => /bytea|blob|json/i.test(c.data_type))) {
    return "No primary key — bytea/json columns cannot be matched safely";
  }
  return null;
}

/** Unwrap {kind,v} cells to their raw value (grid stores text/decimal/… wrapped). */
export function rawCell(c: Cell): Cell {
  if (c !== null && typeof c === "object" && "kind" in c) return c.v as Cell;
  return c;
}

/**
 * PK columns' original values if a PK exists, else ALL original values.
 * Values are coerced to their column type — PG binds carry concrete OIDs, so
 * `WHERE intcol = '1'` (text) has no operator; `WHERE intcol = 1` does.
 */
export function buildWhere(columns: ColumnMeta[], original: Cell[]): Record<string, Cell> {
  const pk = columns.filter((c) => c.primary_key);
  const use = pk.length ? pk : columns;
  const out: Record<string, Cell> = {};
  for (const c of use) {
    const idx = columns.findIndex((x) => x.name === c.name);
    const rv = idx >= 0 ? rawCell(original[idx] ?? null) : null;
    // "" stays "" (empty input means NULL only when typing, not in stored data)
    out[c.name] = typeof rv === "string" && rv !== "" ? parseInput(rv, c.data_type) : rv;
  }
  return out;
}

export function stagedToOps(staged: StagedMap, columns: ColumnMeta[]): RowOp[] {
  const ops: RowOp[] = [];
  for (const s of staged.values()) {
    if (s.kind === "insert") {
      if (Object.keys(s.changes).length > 0) {
        ops.push({ kind: "insert", values: s.changes });
      }
    } else if (s.kind === "update") {
      if (s.original && Object.keys(s.changes).length > 0) {
        ops.push({
          kind: "update",
          where: buildWhere(columns, s.original),
          set: s.changes,
        });
      }
    } else if (s.original) {
      ops.push({ kind: "delete", where: buildWhere(columns, s.original) });
    }
  }
  return ops;
}

/** Parse an input draft by column type. "" → explicit NULL (spec). */
export function parseInput(text: string, dataType: string): Cell {
  const t = text.trim();
  if (t === "") return null;
  if (/int|numeric|decimal|real|double|float|number/i.test(dataType)) {
    const n = Number(t);
    if (Number.isFinite(n)) return n;
  }
  if (/bool/i.test(dataType)) {
    const l = t.toLowerCase();
    if (l === "true" || l === "1") return true;
    if (l === "false" || l === "0") return false;
  }
  return text;
}

export interface ViewRow {
  row: Cell[];
  rowKey: string;
  kind?: "update" | "insert" | "delete";
}

/** Fetched rows with the staged overlay applied (inserts first, then page rows). */
export function overlayRows(
  fetched: Cell[][],
  staged: StagedMap,
  page: number,
  columns: ColumnMeta[],
): ViewRow[] {
  const out: ViewRow[] = [];
  for (const [key, s] of staged) {
    if (s.kind === "insert") {
      out.push({
        row: columns.map((c) => (c.name in s.changes ? s.changes[c.name] : "")),
        rowKey: key,
        kind: "insert",
      });
    }
  }
  fetched.forEach((orig, i) => {
    const rowKey = `${page}:${i}`;
    const s = staged.get(rowKey);
    if (s?.kind === "update" && s.original) {
      const row = [...s.original];
      for (const [name, v] of Object.entries(s.changes)) {
        const ci = columns.findIndex((c) => c.name === name);
        if (ci >= 0) row[ci] = v;
      }
      out.push({ row, rowKey, kind: "update" });
    } else if (s?.kind === "delete") {
      out.push({ row: s.original ?? orig, rowKey, kind: "delete" });
    } else {
      out.push({ row: orig, rowKey });
    }
  });
  return out;
}
