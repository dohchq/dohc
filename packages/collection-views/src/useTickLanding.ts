import { useEffect, useRef, type RefObject } from "react";
import type { TableCellStatus } from "./table/TableView";

const LANDING_MS = 250;
/** The boxes a person ticked by hand whose save is not confirmed yet. */
const ticked = new WeakSet<Element>();

/** Notes a hand-made toggle. Only a tick lands, so clearing the box takes it back. */
export function noteTick(box: Element | null | undefined, checked: boolean): void {
  if (!box) return;
  if (checked) ticked.add(box);
  else ticked.delete(box);
}

/** Lands a box once the save of its own tick is confirmed. A box nobody ticked here never moves. */
export function useTickLanding<Box extends Element>(
  recordId: string | undefined,
  status: TableCellStatus | undefined,
): RefObject<Box | null> {
  const box = useRef<Box>(null);
  const saving = useRef(false);
  // A box that now shows another record forgets the tick of the last one.
  useEffect(() => {
    const element = box.current;
    return () => noteTick(element, false);
  }, [recordId]);
  useEffect(() => {
    const was = saving.current;
    saving.current = status?.state === "pending" && status.value === true;
    const element = box.current;
    // Anything but the tick's own save, such as an undo or a failure, ends the wait.
    if (saving.current || !element || !ticked.delete(element) || !was || status) return;
    // Out of sight, the motion would wait and play when the box shows.
    if (document.hidden || element.checkVisibility?.() === false) return;
    const mark = element.querySelector("svg") ?? element;
    mark.classList.add("dohc-landed");
    window.setTimeout(() => mark.classList.remove("dohc-landed"), LANDING_MS);
  }, [status]);
  return box;
}
