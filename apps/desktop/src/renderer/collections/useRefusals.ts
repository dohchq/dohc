import { useCallback, useEffect, useReducer, useRef, type RefObject } from "react";
import { refuse } from "../reducedMotion";

/** What the person asked a list to do that it said no to. Without a record, it is a new one. */
export interface Refused {
  recordId?: string;
  fields?: readonly string[];
}

function inView(element: Element, frame: Element): boolean {
  const a = element.getBoundingClientRect(),
    b = frame.getBoundingClientRect();
  return !(a.right < b.left || a.left > b.right || a.bottom < b.top || a.top > b.bottom);
}

/** What shows the refused thing now: its cells, its row or card, or the nearest thing that stands for it. */
function shownFor(root: HTMLElement, { recordId, fields = [] }: Refused): Element[] {
  const frame = root.closest("section") ?? root;
  const all = (within: Element, selector: string) =>
    [...within.querySelectorAll(selector)].filter((element) => inView(element, frame));
  if (recordId === undefined) {
    const form = all(frame, "[data-invalid]");
    if (form.length) return form;
    const actions = frame.querySelector("[data-form-actions]");
    if (actions) return [actions];
  } else {
    const records = all(frame, `[data-record-id="${CSS.escape(recordId)}"]`);
    const cells = records.flatMap((record) =>
      fields.flatMap((field) => {
        const name = CSS.escape(field);
        return all(record, `[data-field="${name}"], [data-property="${name}"]`);
      }),
    );
    if (cells.length) return cells;
    if (records.length) return records;
  }
  const kept = all(frame, "[data-unshown-changes]");
  return kept.length ? kept : [root.closest(".cv-card")?.querySelector(".cv-head") ?? root];
}

/**
 * Shakes what the list just refused, once the page shows it back where it was. Call it only as the
 * refusal happens, so a refused value that shows again later stays still.
 */
export function useRefusals(root: RefObject<HTMLElement | null>): (refused: Refused) => void {
  const waiting = useRef<Refused[]>([]);
  const [, show] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    for (const refused of waiting.current.splice(0))
      if (root.current) for (const element of shownFor(root.current, refused)) refuse(element);
  });
  return useCallback((refused) => {
    waiting.current.push(refused);
    show();
  }, []);
}
