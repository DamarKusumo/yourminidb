import { useCallback, useEffect, useRef, useState } from "react";
import {
  createColumnHelper,
  tableFeatures,
  useTable,
  type SortingState,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { api } from "../api";
import type {
  Cell,
  ColumnMeta,
  FkFilter,
  FkRef,
  OpenTab,
  RowOp,
  SortCol,
} from "../types";
import {
  editGateReason,
  overlayRows,
  parseInput,
  rawCell,
  stagedToOps,
  type StagedMap,
} from "../stagedEdits";
import CellInspector, { cellToDisplay } from "./CellInspector";
import WritePreviewModal from "./WritePreviewModal";

/** Row shape: index + one Cell per column (column set is dynamic). */
type RowData = Cell[];

const PAGE_PRESETS = [200, 500, 1000];

interface Props {
  tab: OpenTab;
  onBackup: () => void;
  onNavigateFk: (ref: FkRef, fk: FkFilter) => void;
  /** Task 7: App tracks dirty tabs for close confirms; default noop. */
  onDirtyChange?: (tabKey: string, dirty: boolean) => void;
  /** Keep-mounted tabs stay in the DOM; only the active one may act on Delete. */
  active?: boolean;
}

export default function DataView({
  tab,
  onBackup,
  onNavigateFk,
  onDirtyChange = () => {},
  active = true,
}: Props) {
  const [columns, setColumns] = useState<ColumnMeta[]>([]);
  const [rows, setRows] = useState<RowData[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(200);
  const [pageSizeInput, setPageSizeInput] = useState("200");
  const [allRows, setAllRows] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [filter, setFilter] = useState("");
  const [filterDraft, setFilterDraft] = useState("");
  const [sorting, setSorting] = useState<SortingState>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspector, setInspector] = useState<{
    col: ColumnMeta;
    cell: Cell;
  } | null>(null);
  const [fk, setFk] = useState<FkFilter | null>(tab.initialFk ?? null);
  const [staged, setStaged] = useState<StagedMap>(new Map());
  const [editing, setEditing] = useState<{
    rowKey: string;
    colIdx: number;
    draft: string;
  } | null>(null);
  const [selectedRow, setSelectedRow] = useState<string | null>(null);
  const newCountRef = useRef(0);
  const [save, setSave] = useState<{
    open: boolean;
    ops: RowOp[];
    sql: string[];
    error: string | null;
    busy: boolean;
  } | null>(null);

  const gate = editGateReason(columns, tab.kind);
  /** Set on Escape so the blur handler doesn't commit the cancelled draft. */
  const cancelEditRef = useRef(false);
  /** Deferred inspector open so a double-click cancels it (edit wins). */
  const inspectorTimerRef = useRef<number | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(
    () => () => {
      if (inspectorTimerRef.current !== null) {
        window.clearTimeout(inspectorTimerRef.current);
      }
    },
    [],
  );

  // App hands a fresh initialFk object per FK navigation → refetch with it.
  useEffect(() => {
    setFk(tab.initialFk ?? null);
  }, [tab.initialFk]);

  // Tell App whether this tab has unsaved staged edits (close confirms).
  useEffect(() => {
    onDirtyChange(tab.key, staged.size > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staged.size, tab.key]);

  const fetchPage = useCallback(
    async (p: number, size: number, sort: SortCol[], filt: string) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.queryTableData({
          connection_id: tab.connectionId,
          database: tab.database ?? null,
          schema: tab.schema ?? null,
          table: tab.table,
          page: p,
          page_size: size,
          sort,
          filter: filt,
          fk,
        });
        setColumns(res.columns);
        setRows(res.rows as RowData[]);
        setPage(res.page);
        setHasMore(res.has_more);
      } catch (e) {
        setError(String(e));
        setRows([]);
      } finally {
        setLoading(false);
      }
    },
    [tab, fk],
  );

  const sortCols: SortCol[] = sorting.map((s) => ({
    column: s.id,
    desc: s.desc ?? false,
  }));

  useEffect(() => {
    void fetchPage(1, allRows ? 0 : pageSize, sortCols, filter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.key, filter, pageSize, allRows, fk]);

  /** Local-column values from this row; ref_columns become the filter columns. */
  const valuesFor = (ref: FkRef, row: RowData): FkFilter => ({
    columns: ref.ref_columns,
    values: ref.local_columns.map((name) => {
      const i = columns.findIndex((c) => c.name === name);
      return i >= 0 ? (row[i] ?? null) : null;
    }),
  });

  /** Commit the open editor into the staged map (Enter/blur); Escape cancels. */
  const commitEdit = () => {
    if (!editing) return;
    const { rowKey, colIdx, draft } = editing;
    setEditing(null);
    const col = columns[colIdx];
    if (!col || gate) return;
    const v = parseInput(draft, col.data_type);
    setStaged((prev) => {
      const next = new Map(prev);
      const entry = next.get(rowKey);
      if (entry?.kind === "insert") {
        // Never-committed empty cell stays omitted → DB default applies.
        if (v === null && !(col.name in entry.changes)) return next;
        next.set(rowKey, { ...entry, changes: { ...entry.changes, [col.name]: v } });
        // Committing one row drops other untouched pending inserts.
        for (const k of [...next.keys()]) {
          const s = next.get(k)!;
          if (
            k.startsWith("new:") &&
            k !== rowKey &&
            s.kind === "insert" &&
            Object.keys(s.changes).length === 0
          ) {
            next.delete(k);
          }
        }
        return next;
      }
      if (entry?.kind === "delete") return prev; // delete-staged rows aren't editable
      // original snapshot: staged entry's, else the fetched row this key points at
      let original = entry?.original ?? null;
      if (!original) {
        const [pg, idxStr] = rowKey.split(":");
        const idx = Number(idxStr);
        original = Number(pg) === page && rows[idx] ? rows[idx] : null;
      }
      if (!original) return prev;
      const changes = { ...(entry?.changes ?? {}) };
      // Compare via raw value + String(): "10.5" (decimal cell) equals 10.5.
      const origVal = rawCell(original[colIdx] ?? null);
      if (String(v) === String(origVal) && (v === null) === (origVal === null)) {
        delete changes[col.name];
      } else {
        changes[col.name] = v;
      }
      if (Object.keys(changes).length === 0) next.delete(rowKey);
      else next.set(rowKey, { kind: "update", changes, original });
      return next;
    });
  };

  const startEdit = (rowKey: string, colIdx: number, cell: Cell, stagedKind?: string) => {
    if (gate || stagedKind === "delete") return;
    // Only kinds with no round-trippable value stay read-only (spec: json/bytes;
    // "unknown" is a `<type>` placeholder). text/decimal/uuid/temporal edit fine.
    if (
      cell !== null &&
      typeof cell === "object" &&
      "kind" in cell &&
      (cell.kind === "json" || cell.kind === "bytes" || cell.kind === "unknown")
    ) {
      return;
    }
    cancelEditRef.current = false; // stale Escape flag must not eat this edit's blur
    setInspector(null);
    const draft =
      cell == null
        ? ""
        : typeof cell === "object" && "kind" in cell
          ? String(cell.v)
          : String(cell);
    setEditing({ rowKey, colIdx, draft });
  };

  /** Toolbar "+ Row": stage a pending insert at the top, edit first column. */
  const addRow = () => {
    if (gate) return;
    const key = `new:${++newCountRef.current}`;
    setStaged((prev) => {
      const next = new Map(prev);
      next.set(key, { kind: "insert", changes: {}, original: null });
      return next;
    });
    setSelectedRow(key);
    cancelEditRef.current = false;
    setEditing({ rowKey: key, colIdx: 0, draft: "" });
  };

  /** Stage (or un-stage) a delete for the selected row. */
  const deleteSelected = () => {
    if (!selectedRow || gate) return;
    const entry = staged.get(selectedRow);
    if (entry?.kind === "insert") {
      // Cancel a pending insert instead of "deleting" it.
      setStaged((prev) => {
        const next = new Map(prev);
        next.delete(selectedRow);
        return next;
      });
      setSelectedRow(null);
      return;
    }
    if (entry?.kind === "delete") {
      // Toggle: restore the row (drops any earlier staged update too).
      setStaged((prev) => {
        const next = new Map(prev);
        next.delete(selectedRow);
        return next;
      });
      return;
    }
    if (!window.confirm("Delete this row?")) return;
    let original = entry?.original ?? null;
    if (!original) {
      const [pg, idxStr] = selectedRow.split(":");
      const idx = Number(idxStr);
      original = Number(pg) === page && rows[idx] ? rows[idx] : null;
    }
    if (!original) return;
    setStaged((prev) => {
      const next = new Map(prev);
      next.set(selectedRow, { kind: "delete", changes: {}, original });
      return next;
    });
  };

  // Delete key on the selected row (never while typing in any input).
  // Hidden keep-mounted tabs must not react — only the active tab does.
  useEffect(() => {
    if (!active) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Delete") return;
      if (editing || !selectedRow || gate || save?.open) return;
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      )
        return;
      deleteSelected();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, editing, selectedRow, gate, staged, page, rows, save?.open]);

  /** Phase 1: dry-run to get the SQL, show the preview modal. */
  const startSave = async () => {
    const ops = stagedToOps(staged, columns);
    if (!ops.length) {
      setStaged(new Map()); // nothing real left (e.g. edits reverted to original)
      return;
    }
    try {
      const preview = await api.writeRows({
        connection_id: tab.connectionId,
        database: tab.database ?? null,
        schema: tab.schema ?? null,
        table: tab.table,
        dry_run: true,
        ops,
      });
      setSave({ open: true, ops, sql: preview.sql, error: null, busy: false });
    } catch (e) {
      setError(String(e));
    }
  };

  /** Phase 2: apply in one transaction; staged kept on failure (rollback). */
  const confirmSave = async () => {
    if (!save) return;
    const { ops } = save;
    setSave((s) => (s ? { ...s, busy: true, error: null } : s));
    try {
      const res = await api.writeRows({
        connection_id: tab.connectionId,
        database: tab.database ?? null,
        schema: tab.schema ?? null,
        table: tab.table,
        dry_run: false,
        ops,
      });
      setStaged(new Map());
      setSelectedRow(null);
      setSave(null);
      void fetchPage(page, allRows ? 0 : pageSize, sortCols, filter);
      if (res.warnings.length) setError(res.warnings.join("\n"));
    } catch (e) {
      setSave((s) => (s ? { ...s, busy: false, error: String(e) } : s));
    }
  };

  const applySort = (next: SortingState) => {
    setSorting(next);
    const sc: SortCol[] = next.map((s) => ({ column: s.id, desc: s.desc ?? false }));
    void fetchPage(1, allRows ? 0 : pageSize, sc, filter);
  };

  const goPage = (p: number) => {
    void fetchPage(p, allRows ? 0 : pageSize, sortCols, filter);
  };

  // Sorting is server-side; core features only.
  const baseFeatures = tableFeatures({});

  const columnHelper = createColumnHelper<typeof baseFeatures, RowData>();
  const cols = columnHelper.columns(
    columns.map((c, idx) =>
      columnHelper.accessor((row) => row[idx], {
        id: c.name,
        header: c.name,
        cell: (info) => {
          const cell = info.getValue();
          return cellToDisplay(cell ?? null).text;
        },
      }),
    ),
  );

  const table = useTable({
    features: baseFeatures,
    columns: cols,
    data: rows,
    getRowId: (_r, i) => String(i),
  });

  // Fetched rows + staged overlay (inserts first, updates/deletes applied).
  const view = overlayRows(rows, staged, page, columns);

  // Virtualizer for rows
  const virtualizer = useVirtualizer({
    count: view.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 28,
    overscan: 10,
    getItemKey: (i) => view[i]?.rowKey ?? String(i),
  });

  const headerGroups = table.getHeaderGroups();

  const setPageSizeBoth = (v: number | null, isAll: boolean) => {
    setAllRows(isAll);
    if (v !== null) {
      setPageSize(v);
      setPageSizeInput(String(v));
    }
    setPage(1);
    void fetchPage(1, isAll ? 0 : (v ?? pageSize), sortCols, filter);
  };

  return (
    <div className="relative flex h-full flex-col">
      {/* Toolbar — z above CellInspector (z-30) so Save/insert stay clickable */}
      <div className="relative z-40 flex shrink-0 flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-900/40 px-3 py-1.5 text-xs">
        <span className="font-medium text-zinc-300">
          {tab.connectionName}
          {tab.schema ? ` / ${tab.schema}` : ""}
          {` / ${tab.table}`}
        </span>

        {/* WHERE filter */}
        <form
          className="ml-3 flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter(filterDraft.trim());
            setPage(1);
            void fetchPage(1, allRows ? 0 : pageSize, sortCols, filterDraft.trim());
          }}
        >
          <span className="text-zinc-500">WHERE</span>
          <input
            className="w-56 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 focus:border-emerald-600 focus:outline-none"
            placeholder='e.g. status = "active"'
            value={filterDraft}
            onChange={(e) => setFilterDraft(e.target.value)}
          />
          <button
            type="submit"
            className="rounded border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800"
          >
            Apply
          </button>
          {filter && (
            <button
              type="button"
              className="rounded px-1.5 py-1 text-zinc-500 hover:text-zinc-200"
              onClick={() => {
                setFilter("");
                setFilterDraft("");
                void fetchPage(1, allRows ? 0 : pageSize, sortCols, "");
              }}
              title="Clear filter"
            >
              ×
            </button>
          )}
        </form>

        <div className="ml-auto flex items-center gap-1.5">
          {/* Pagination */}
          <button
            className="rounded border border-zinc-700 px-2 py-1 disabled:opacity-40"
            disabled={page <= 1 || loading}
            onClick={() => goPage(page - 1)}
          >
            ← Prev
          </button>
          <span className="px-1 text-zinc-400">p{page}</span>
          <button
            className="rounded border border-zinc-700 px-2 py-1 disabled:opacity-40"
            disabled={allRows || !hasMore || loading}
            onClick={() => goPage(page + 1)}
          >
            Next →
          </button>

          <span className="mx-1 text-zinc-600">|</span>

          {/* Page size presets */}
          {PAGE_PRESETS.map((n) => (
            <button
              key={n}
              className={`rounded px-2 py-1 ${
                !allRows && pageSize === n
                  ? "bg-emerald-800/60 text-emerald-200"
                  : "border border-zinc-700 text-zinc-400 hover:bg-zinc-800"
              }`}
              onClick={() => setPageSizeBoth(n, false)}
            >
              {n}
            </button>
          ))}

          {/* Free-form — no upper limit */}
          <input
            className="w-20 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-right text-zinc-200 focus:border-emerald-600 focus:outline-none"
            title="Page size — any positive integer, no max. 0 = all rows."
            value={pageSizeInput}
            onChange={(e) => setPageSizeInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const n = parseInt(pageSizeInput, 10);
                if (!isNaN(n) && n >= 0) setPageSizeBoth(n, n === 0);
              }
            }}
          />
          <button
            className={`rounded px-2 py-1 ${
              allRows
                ? "bg-emerald-800/60 text-emerald-200"
                : "border border-zinc-700 text-zinc-400 hover:bg-zinc-800"
            }`}
            title="Fetch all rows (no LIMIT)"
            onClick={() => setPageSizeBoth(null, true)}
          >
            All Rows
          </button>
          <button
            className="rounded border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800"
            onClick={() =>
              void fetchPage(page, allRows ? 0 : pageSize, sortCols, filter)
            }
            title="Refresh"
          >
            ↻
          </button>
          <button
            className="rounded border border-emerald-800 bg-emerald-900/40 px-2 py-1 text-emerald-300 hover:bg-emerald-900/70 disabled:opacity-40"
            disabled={!staged.size || !!gate}
            onClick={() => void startSave()}
            title={gate ?? "Preview SQL and commit staged changes"}
          >
            Save…
          </button>
          <button
            className="rounded border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
            disabled={!!gate}
            onClick={addRow}
            title={gate ?? "Stage a new row"}
          >
            ＋ Row
          </button>
          <button
            className="rounded border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
            disabled={!selectedRow || !!gate}
            onClick={deleteSelected}
            title={gate ?? "Delete selected row (staged until Save)"}
          >
            🗑
          </button>
          {staged.size > 0 && (
            <button
              className="rounded border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800"
              onClick={() => {
                setStaged(new Map());
                setEditing(null);
                setSelectedRow(null);
              }}
              title="Discard all unsaved changes"
            >
              Undo
            </button>
          )}
          <button
            className="rounded border border-emerald-800 bg-emerald-900/40 px-2 py-1 text-emerald-300 hover:bg-emerald-900/70"
            onClick={onBackup}
          >
            Backup…
          </button>
        </div>
      </div>

      {error && (
        <div className="shrink-0 border-b border-red-900 bg-red-950/60 px-3 py-1.5 text-xs text-red-300">
          {error}
        </div>
      )}

      {/* Table */}
      <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-auto">
        {loading && (
          <div className="sticky top-0 z-10 bg-emerald-950/40 px-3 py-1 text-[11px] text-emerald-400">
            Loading…
          </div>
        )}
        {/* Header (sticky) */}
        <div
          className="sticky top-0 z-10 flex border-b border-zinc-700 bg-zinc-900 text-[11px] font-semibold text-zinc-400"
          style={{ minWidth: columns.length * 140 }}
        >
          <div className="sticky left-0 z-20 flex h-8 w-14 shrink-0 items-center border-r border-zinc-800 bg-zinc-900 px-2">
            #
          </div>
          {headerGroups[0]?.headers.map((header) => {
            const col = columns.find((c) => c.name === header.id);
            const sortState = sorting.find((s) => s.id === header.id);
            return (
              <div
                key={header.id}
                className="flex h-8 min-w-36 max-w-72 shrink-0 cursor-pointer items-center gap-1 border-r border-zinc-800 px-2 hover:bg-zinc-800/70"
                style={{ width: 160 }}
                onClick={() => {
                  // cycle: none -> asc -> desc -> none
                  const existing = sorting.find((s) => s.id === header.id);
                  let next: SortingState;
                  if (!existing) next = [{ id: header.id, desc: false }];
                  else if (!existing.desc) next = [{ id: header.id, desc: true }];
                  else next = [];
                  applySort(next);
                }}
                title={col ? `${col.name} (${col.data_type})` : header.id}
              >
                <span className="truncate">{header.id}</span>
                {col?.primary_key && (
                  <span className="text-amber-500" title="Primary key">
                    ⚷
                  </span>
                )}
                {sortState && (
                  <span className="text-emerald-400">{sortState.desc ? "↓" : "↑"}</span>
                )}
                {col && !col.nullable && (
                  <span className="text-zinc-600" title="NOT NULL">
                    *
                  </span>
                )}
              </div>
            );
          })}
        </div>

        {/* Body */}
        <div
          className="relative"
          style={{ height: virtualizer.getTotalSize(), minWidth: columns.length * 140 }}
        >
          {virtualizer.getVirtualItems().map((vi) => {
            const entry = view[vi.index];
            if (!entry) return null;
            const { row: rowCells, rowKey, kind: stagedKind } = entry;
            const rowNum =
              page && pageSize
                ? (page - 1) * (allRows ? rows.length : pageSize) + vi.index + 1
                : vi.index + 1;
            const rowCls =
              stagedKind === "delete"
                ? "text-red-400/70 line-through"
                : stagedKind === "insert"
                  ? "bg-emerald-900/20"
                  : "";
            return (
              <div
                key={rowKey}
                data-index={vi.index}
                ref={virtualizer.measureElement}
                className={`absolute top-0 left-0 flex w-full border-b border-zinc-900 text-[12px] hover:bg-zinc-800/40 ${rowCls}`}
                style={{ transform: `translateY(${vi.start}px)` }}
              >
                <div
                  className={`sticky left-0 z-10 flex h-7 w-14 shrink-0 cursor-pointer items-center border-r border-zinc-800 px-2 text-right text-zinc-600 ${
                    selectedRow === rowKey
                      ? "bg-emerald-900/60 text-emerald-300"
                      : "bg-zinc-950"
                  }`}
                  onClick={() => setSelectedRow(rowKey)}
                  title="Select row"
                >
                  {rowNum}
                </div>
                {columns.map((col, ci) => {
                  const raw = rowCells[ci] ?? null;
                  const disp = cellToDisplay(raw);
                  const isEditing =
                    !!editing && editing.rowKey === rowKey && editing.colIdx === ci;
                  // Key presence, not truthiness: 0/false/""/NULL are staged edits too.
                  const dirty =
                    stagedKind === "update" &&
                    col.name in (staged.get(rowKey)?.changes ?? {});
                  return (
                    <div
                      key={col.name}
                      className={`flex h-7 min-w-36 max-w-72 shrink-0 cursor-pointer items-center gap-1.5 overflow-hidden border-r border-zinc-900 px-2 ${disp.cls} ${dirty ? "bg-amber-900/40" : ""}`}
                      style={{ width: 160 }}
                      onClick={(e) => {
                        if (isEditing) return;
                        // Ctrl/Cmd+click on a non-null FK cell drills into the
                        // referenced table. Empty ref col (SQLite rowid FK) would
                        // make the backend error — skip navigation.
                        if (
                          (e.ctrlKey || e.metaKey) &&
                          col.fk &&
                          raw !== null &&
                          !col.fk.ref_columns.includes("")
                        ) {
                          onNavigateFk(col.fk, valuesFor(col.fk, rowCells));
                          return;
                        }
                        // Defer: a double-click cancels this and opens the editor.
                        if (inspectorTimerRef.current !== null) {
                          window.clearTimeout(inspectorTimerRef.current);
                        }
                        inspectorTimerRef.current = window.setTimeout(() => {
                          inspectorTimerRef.current = null;
                          setInspector({ col, cell: raw });
                        }, 250);
                      }}
                      onDoubleClick={() => {
                        if (inspectorTimerRef.current !== null) {
                          window.clearTimeout(inspectorTimerRef.current);
                          inspectorTimerRef.current = null;
                        }
                        startEdit(rowKey, ci, raw, stagedKind);
                      }}
                      title={disp.text}
                    >
                      {isEditing ? (
                        <input
                          autoFocus
                          className="w-full rounded border border-emerald-600 bg-zinc-950 px-1 text-[12px] text-zinc-100 focus:outline-none"
                          value={editing.draft}
                          onChange={(e) =>
                            setEditing((s) => (s ? { ...s, draft: e.target.value } : s))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitEdit();
                            else if (e.key === "Escape") {
                              cancelEditRef.current = true;
                              setEditing(null);
                            }
                          }}
                          onBlur={() => {
                            // Escape unmounts the input; skip the blur commit.
                            if (cancelEditRef.current) {
                              cancelEditRef.current = false;
                              return;
                            }
                            commitEdit();
                          }}
                        />
                      ) : (
                        <>
                          <span className="truncate">{disp.text}</span>
                          {disp.badge && (
                            <span className="shrink-0 rounded bg-zinc-800 px-1 text-[9px] text-zinc-500 uppercase">
                              {disp.badge}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>

        {view.length === 0 && !loading && (
          <div className="p-6 text-center text-sm text-zinc-600">No rows</div>
        )}
      </div>

      {/* Status bar — z above CellInspector so the FK-clear button stays reachable */}
      <div className="relative z-40 flex h-6 shrink-0 items-center gap-4 border-t border-zinc-800 bg-zinc-900 px-3 text-[11px] text-zinc-500">
        <span>
          {rows.length} row{rows.length === 1 ? "" : "s"}
          {!allRows && pageSize > 0 && ` · page size ${pageSize}`}
          {allRows && " · all rows"}
        </span>
        {hasMore && <span className="text-emerald-500">more pages available</span>}
        {filter && <span className="truncate">filter: {filter}</span>}
        {fk && (
          <span className="truncate text-emerald-600/90">
            fk: {fk.columns[0]} = {cellToDisplay(fk.values[0] as Cell).text}
            <button
              type="button"
              className="ml-1 rounded px-1 text-zinc-500 hover:text-zinc-200"
              onClick={() => setFk(null)}
              title="Clear FK filter"
            >
              ×
            </button>
          </span>
        )}
        <span className="ml-auto">
          {staged.size > 0
            ? `${staged.size} unsaved change${staged.size === 1 ? "" : "s"}`
            : gate
              ? gate
              : "double-click a cell to edit · click to inspect"}
        </span>
      </div>

      {inspector && (
        <CellInspector
          column={inspector.col}
          cell={inspector.cell}
          onClose={() => setInspector(null)}
        />
      )}

      {save?.open && (
        <WritePreviewModal
          sql={save.sql}
          warnings={[]}
          error={save.error}
          busy={save.busy}
          onConfirm={() => void confirmSave()}
          onCancel={() => setSave(null)}
        />
      )}
    </div>
  );
}
