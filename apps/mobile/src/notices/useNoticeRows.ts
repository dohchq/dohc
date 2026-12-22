import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useReducedMotion,
  useSharedValue,
  withSpring,
  type LayoutAnimationFunction,
} from "react-native-reanimated";
import { runOnUISync } from "react-native-worklets";
import { SETTLE } from "../motion";
import type { PhoneNotice } from "./phoneNotice";

// The rows Notices shows, a beat behind the store's: a dismissed row keeps its slot until it has flown off, then the
// rows under it close up, and Undo opens the slot again. The store's list is never held back, only its picture.

/** How long after a row goes or comes back the list's moves are its gap's, and not a measurement's. */
const GAP_MS = 300;

/** The store's rows, with each one still leaving kept in the place it had in `shown`. */
export function holdLeaving<Row extends { readonly id: string }>(
  shown: readonly Row[],
  next: readonly Row[],
  leaving: ReadonlySet<string>,
): readonly Row[] {
  if (leaving.size === 0) return next;
  const rows = [...next];
  const ids = new Set(next.map((row) => row.id));
  shown.forEach((row, index) => {
    if (!leaving.has(row.id) || ids.has(row.id)) return;
    let at = 0;
    for (let before = index - 1; before >= 0 && at === 0; before--)
      at = rows.findIndex((other) => other.id === shown[before]?.id) + 1;
    rows.splice(at, 0, row);
  });
  return rows;
}

export interface NoticeRowMotion {
  /** The person dismissed this row. While it `travels`, it keeps its slot until `gone`. */
  leave(id: string, height: number, travels: boolean): void;
  gone(id: string): void;
  /** Whether the row is mounting because Undo just brought it back. */
  returns(id: string): boolean;
}

/** `onLosing` hears how tall a dismissed row was just before the list loses it, unless motion is reduced. */
export function useNoticeRows(notices: readonly PhoneNotice[], onLosing: (height: number) => void) {
  const reduced = useReducedMotion();
  const [rows, setRows] = useState(notices);
  const shown = useRef(notices);
  const latest = useRef(notices);
  const leaving = useRef(new Set<string>());
  // The height of each row dismissed here, by ID, until it comes back.
  const heights = useRef(new Map<string, number>());
  const returning = useRef({ ids: new Set<string>(), until: 0 });
  // While open, the rows may slide by up to `by`. Everything else the list moves, such as a row measured or a slot
  // handed to a row further down, goes straight to its place.
  const gap = useSharedValue({ by: 0, until: 0 });

  const sync = useCallback(() => {
    const before = shown.current;
    const next = holdLeaving(before, latest.current, leaving.current);
    if (next === before) return;
    const was = new Set(before.map((row) => row.id));
    const now = new Set(next.map((row) => row.id));
    let by = 0;
    for (const id of was) if (!now.has(id)) by += heights.current.get(id) ?? 0;
    if (by > 0 && !reduced) onLosing(by);
    const back = [...now].filter((id) => !was.has(id) && heights.current.has(id));
    for (const id of back) {
      by += heights.current.get(id) ?? 0;
      heights.current.delete(id);
    }
    if (back.length > 0) returning.current = { ids: new Set(back), until: Date.now() + GAP_MS };
    // Before the list commits: a plain write would reach the UI thread after the rows had already jumped.
    if (by > 0 && !reduced)
      runOnUISync((more: number) => {
        "worklet";
        const at = Date.now();
        const open = at < gap.value.until ? gap.value.by : 0;
        gap.value = { by: open + more, until: at + GAP_MS };
      }, by);
    shown.current = next;
    setRows(next);
  }, [gap, reduced, onLosing]);

  useLayoutEffect(() => {
    latest.current = notices;
    sync();
  }, [notices, sync]);

  const motion = useMemo<NoticeRowMotion>(
    () => ({
      leave(id, height, travels) {
        heights.current.set(id, height);
        if (travels) leaving.current.add(id);
      },
      gone(id) {
        if (leaving.current.delete(id)) sync();
      },
      returns: (id) => Date.now() < returning.current.until && returning.current.ids.has(id),
    }),
    [sync],
  );

  const layout = useCallback<LayoutAnimationFunction>(
    (values) => {
      "worklet";
      const from = values.currentOriginY;
      const to = values.targetOriginY;
      const slides =
        from !== to && Date.now() < gap.value.until && Math.abs(to - from) <= gap.value.by + 1;
      const place = {
        originX: values.targetOriginX,
        width: values.targetWidth,
        height: values.targetHeight,
      };
      return {
        initialValues: { ...place, originY: slides ? from : to },
        animations: { ...place, originY: slides ? withSpring(to, SETTLE) : to },
      };
    },
    [gap],
  );

  return { rows, motion, layout };
}
