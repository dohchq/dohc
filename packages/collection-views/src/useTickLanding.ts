import { useEffect, useRef, type RefObject } from "react";
import type { TableCellStatus } from "./table/TableView";

/** The boxes a person ticked by hand on one surface whose save is not confirmed yet. */
export type Ticks = RefObject<Set<string>>;

export const tickKey = (recordId: string, field: string) => JSON.stringify([recordId, field]);

/** Notes a hand-made toggle. Only a tick lands, so clearing the box takes it back. */
export function noteTick(ticks: Ticks, key: string, checked: boolean): void {
  if (checked) ticks.current.add(key);
  else ticks.current.delete(key);
}

/** Lands a box once the save of its own tick is confirmed. A box nobody ticked here never moves. */
export function useTickLanding<Box extends Element>(
  ticks: Ticks,
  key: string,
  status: TableCellStatus | undefined,
): RefObject<Box | null> {
  const box = useRef<Box>(null);
  const before = useRef(status?.state);
  useEffect(() => {
    const was = before.current;
    before.current = status?.state;
    if (was !== "pending" || status?.state === "pending") return;
    if (!ticks.current.delete(key) || status) return;
    const element = box.current;
    // On a hidden canvas the motion would wait and play when the canvas shows.
    if (!element || element.checkVisibility?.() === false) return;
    const done = () => element.classList.remove("dohc-landed");
    element.addEventListener("animationend", done, { once: true });
    element.addEventListener("animationcancel", done, { once: true });
    element.classList.add("dohc-landed");
  }, [ticks, key, status]);
  // A box that left the screen takes its tick along, so a later bulk edit can't land it.
  useEffect(() => {
    const noted = ticks.current;
    return () => void noted.delete(key);
  }, [ticks, key]);
  return box;
}
