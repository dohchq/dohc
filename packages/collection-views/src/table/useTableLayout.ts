import { useMemo, useRef, useState, type DragEvent } from "react";
import type { FieldDefinition } from "@dohc/workspace-contracts";

export const MIN_COLUMN_WIDTH = 72;
const MAX_COLUMN_WIDTH = 640;
export const clampWidth = (width: number) =>
  Math.round(Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, width)));

interface Layout {
  order: string[];
  widths: Record<string, number>;
}

const empty: Layout = { order: [], widths: {} };

function read(scope?: string): Layout {
  if (!scope) return empty;
  try {
    const raw = localStorage.getItem(scope);
    if (!raw) return empty;
    const { order, widths } = JSON.parse(raw) as Layout;
    if (
      !Array.isArray(order) ||
      !order.every((key) => typeof key === "string") ||
      !widths ||
      typeof widths !== "object" ||
      Array.isArray(widths) ||
      !Object.values(widths).every((width) => Number.isFinite(width) && width === clampWidth(width))
    )
      return empty;
    return { order, widths };
  } catch {
    return empty;
  }
}

// Size only the painted cells. Reading the DOM on this explicit command also
// measures labels from host renderers without exposing their backing values.
export function fitColumn(grid: HTMLElement | null, index: number, label: string) {
  const context = document.createElement("canvas").getContext("2d");
  if (!context || !grid) return;
  const style = getComputedStyle(grid);
  context.font = `500 13px ${style.fontFamily}`;
  const width = (text: string) => context.measureText(text.slice(0, 160)).width;
  let fit = width(label) + 74;
  for (const cell of grid.querySelectorAll(`[data-table-column="${index}"]`)) {
    fit = Math.max(fit, width(cell.textContent ?? "") + 42);
  }
  return clampWidth(fit);
}

// The host supplies only fields already in this view. A saved layout can't
// reveal a field or hide a newly required one.
export function useTableLayout(visible: FieldDefinition[], key?: string) {
  const scope = key && "dohc.table.layout." + key;
  const [saved, setSaved] = useState(() => ({ scope, layout: read(scope), temporary: false }));
  const [drag, setDrag] = useState<{ field: string; width: number } | null>(null);
  if (saved.scope !== scope) {
    setSaved({ scope, layout: read(scope), temporary: false });
    setDrag(null);
  }
  const { layout } = saved;
  const fields = useMemo(() => {
    if (!layout.order.length) return visible;
    const order = new Map(layout.order.map((name, index) => [name, index]));
    return visible.toSorted(
      (a, b) => (order.get(a.name) ?? Infinity) - (order.get(b.name) ?? Infinity),
    );
  }, [visible, layout.order]);

  const moving = useRef<string | null>(null);
  function reorder(name: string, index: number) {
    const end = () => {
      moving.current = null;
    };
    return {
      draggable: true,
      onDragStart(event: DragEvent) {
        event.stopPropagation();
        event.dataTransfer.setData("application/x-dohc-column", "move");
        event.dataTransfer.effectAllowed = "move";
        moving.current = name;
      },
      onDragOver(event: DragEvent) {
        if (!moving.current) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        const from = fields.findIndex((f) => f.name === moving.current);
        if (from !== index)
          event.currentTarget.setAttribute("data-insert", from < index ? "after" : "before");
      },
      onDragLeave(event: DragEvent) {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        )
          return;
        event.currentTarget.removeAttribute("data-insert");
      },
      onDrop(event: DragEvent) {
        const origin = moving.current;
        if (!origin) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.removeAttribute("data-insert");
        if (origin !== name && fields.some((field) => field.name === origin)) move(origin, index);
        end();
      },
      onDragEnd: end,
    };
  }

  function save(next: Layout) {
    let temporary = false;
    if (scope) {
      try {
        if (next === empty) localStorage.removeItem(scope);
        else localStorage.setItem(scope, JSON.stringify(next));
      } catch {
        temporary = true;
      }
    }
    setSaved({ scope, layout: next, temporary });
  }

  function move(name: string, position: number) {
    const order = fields.map((field) => field.name).filter((field) => field !== name);
    order.splice(position, 0, name);
    // Reorder only the visible slots. A field hidden by the view keeps its saved place.
    const visibleNames = new Set(order);
    const savedOrder = [...new Set(layout.order)];
    let next = 0;
    const merged = savedOrder.map((field) => (visibleNames.has(field) ? order[next++]! : field));
    save({ ...layout, order: merged.concat(order.slice(next)) });
  }

  function resize(name: string, width?: number) {
    setDrag(null);
    const widths = { ...layout.widths };
    if (width === undefined) {
      delete widths[name];
      save({ ...layout, widths });
    } else save({ ...layout, widths: { ...widths, [name]: width } });
  }

  const widths = useMemo(
    () => (drag ? { ...layout.widths, [drag.field]: drag.width } : layout.widths),
    [layout.widths, drag],
  );
  return {
    fields,
    widths,
    reorder,
    move,
    resize,
    setDrag,
    temporary: saved.temporary,
    changed: layout.order.length > 0 || Object.keys(layout.widths).length > 0,
    reset() {
      setDrag(null);
      save(empty);
    },
  };
}
