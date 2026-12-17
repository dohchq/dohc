import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import type { TableCell } from "./selection";

interface Position {
  row: number;
  column: number;
}

function position(grid: HTMLElement, target: EventTarget | null): Position | null {
  if (!(target instanceof Element) || !grid.contains(target)) return null;
  const cell = target.closest<HTMLElement>("[data-table-column]");
  const row = cell?.parentElement?.dataset.index;
  if (!cell || row === undefined || cell.closest('[role="grid"]') !== grid) return null;
  return { row: Number(row), column: Number(cell.dataset.tableColumn) };
}

// Use one set of handlers for all virtual rows. Capture only after the pointer
// crosses a cell boundary, so a plain click on a control still works natively.
export function useRangeDrag(
  anchor: TableCell | null,
  identity: (at: Position) => TableCell | null,
  select: (origin: TableCell, to: Position) => void,
) {
  const latest = useRef({ identity, select });
  latest.current = { identity, select };
  const timer = useRef<number | null>(null);
  function stop() {
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = null;
  }
  useEffect(() => stop, []);
  const drag = useRef<{
    pointer: number;
    origin: TableCell;
    last: Position;
    moved: boolean;
  } | null>(null);
  // Reuse the keyboard path to keep the active cell fully visible, even in
  // virtual rows that only mount as the selection reaches the viewport edge.
  function followEdge(grid: HTMLElement, x: number, y: number) {
    stop();
    // Compare in screen pixels: a zoomed canvas scales the rect but not clientWidth or clientHeight.
    const rect = grid.getBoundingClientRect();
    const scaleX = rect.width > 0 && grid.offsetWidth > 0 ? rect.width / grid.offsetWidth : 1;
    const scaleY = rect.height > 0 && grid.offsetHeight > 0 ? rect.height / grid.offsetHeight : 1;
    const header = grid.querySelector(".dohc-grid-head")?.getBoundingClientRect().height ?? 0;
    const bottom = rect.top + grid.clientHeight * scaleY;
    const right = rect.left + grid.clientWidth * scaleX;
    const dy = y >= bottom - 8 ? 1 : y <= rect.top + header ? -1 : 0;
    const dx = x >= right - 6 ? 1 : x <= rect.left + 8 ? -1 : 0;
    if (!dy && !dx) return;
    timer.current = window.setInterval(() => {
      const state = drag.current;
      if (!state?.moved || !grid.hasPointerCapture(state.pointer)) return stop();
      const { row, column } = state.last;
      const next = { row: row + dy, column: column + dx };
      if (!latest.current.identity(next)) {
        if (!dx || !dy) return stop();
        // A diagonal drag can still scroll along the last row or column.
        if (latest.current.identity({ row, column: next.column })) next.row = row;
        else if (latest.current.identity({ row: next.row, column })) next.column = column;
        else return stop();
      }
      state.last = next;
      latest.current.select(state.origin, next);
    }, 65);
  }
  return {
    onPointerDownCapture(event: PointerEvent<HTMLDivElement>) {
      stop();
      drag.current = null;
      const target = event.target;
      if (event.button !== 0 || !(target instanceof Element)) return;
      const at = position(event.currentTarget, target);
      if (!at) return;
      if (event.shiftKey) event.preventDefault();
      if (
        event.pointerType === "touch" ||
        target.closest("input,[role=link],a,button:not([data-cell-value])")
      )
        return;
      const origin = (event.shiftKey && anchor) || identity(at);
      if (origin) drag.current = { pointer: event.pointerId, origin, last: at, moved: false };
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const state = drag.current;
      if (!state || state.pointer !== event.pointerId || (event.buttons & 1) === 0) return;
      const grid = event.currentTarget;
      const root = grid.getRootNode() as Document | ShadowRoot;
      const target =
        state.moved && root.elementFromPoint
          ? root.elementFromPoint(event.clientX, event.clientY)
          : event.target;
      const to = position(grid, target);
      if (to && (to.row !== state.last.row || to.column !== state.last.column)) {
        if (!state.moved) grid.setPointerCapture?.(event.pointerId);
        state.last = to;
        state.moved = true;
        select(state.origin, to);
      }
      if (state.moved) followEdge(grid, event.clientX, event.clientY);
    },
    onPointerUpCapture: stop,
    onLostPointerCapture: stop,
    onPointerCancel() {
      stop();
      drag.current = null;
    },
    onClickCapture(event: MouseEvent<HTMLDivElement>) {
      const moved = drag.current?.moved;
      drag.current = null;
      if (!event.shiftKey && !moved) return;
      const to = position(event.currentTarget, event.target);
      if (!to && !moved) return;
      event.preventDefault();
      event.stopPropagation();
      if (!to || moved) return;
      const origin = anchor ?? identity(to);
      if (origin) select(origin, to);
    },
  };
}
