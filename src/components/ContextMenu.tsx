export interface MenuItem {
  label: string;
  danger?: boolean;
  onClick: () => void;
}

export default function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
}) {
  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div
        className="fixed z-50 min-w-36 rounded border border-zinc-700 bg-zinc-900 py-1 text-xs shadow-xl"
        style={{ left: x, top: y }}
      >
        {items.map((it, i) => (
          <button
            key={i}
            className={`block w-full px-3 py-1.5 text-left hover:bg-zinc-800${it.danger ? " text-red-400" : ""}`}
            onClick={() => {
              it.onClick();
              onClose();
            }}
          >
            {it.label}
          </button>
        ))}
      </div>
    </>
  );
}
