import { useLayoutEffect, useState, type RefObject } from "react";

/** The room a side panel leaves the view beside it. */
const VIEW_MIN_WIDTH = 360;

/** Whether a side panel `width` wide lies over its view, as the row it shares with the view has no room for both. */
export function useNarrowPanelOverlay(
  panel: RefObject<HTMLElement | null>,
  width: number,
): boolean {
  const [room, setRoom] = useState<number | null>(null);
  useLayoutEffect(() => {
    const row = panel.current?.parentElement;
    if (!row) return;
    const measure = () => setRoom(row.clientWidth > 0 ? row.clientWidth : null);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [panel]);
  return room !== null && room < width + VIEW_MIN_WIDTH;
}
