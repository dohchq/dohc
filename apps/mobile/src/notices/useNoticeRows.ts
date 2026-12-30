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

/**
 * How far each row that stays moves, once per distance: up by the dismissed rows gone from above it, down by the ones
 * come back. `heights` has only those rows.
 */
export function gapMoves(
  before: readonly { readonly id: string }[],
  next: readonly { readonly id: string }[],
  heights: ReadonlyMap<string, number>,
): readonly number[] {
  const now = new Set(next.map((row) => row.id));
  const lostAbove = new Map<string, number>();
  let lost = 0;
  for (const { id } of before) {
    if (now.has(id)) lostAbove.set(id, lost);
    else lost += heights.get(id) ?? 0;
  }
  const moves = new Set<number>();
  let regained = 0;
  for (const { id } of next) {
    const above = lostAbove.get(id);
    if (above === undefined) regained += heights.get(id) ?? 0;
    else if (regained !== above) moves.add(regained - above);
  }
  return [...moves];
}

/**
 * The slides the list may make: by one of `moves`, opened `at`, plus what a row still sliding for the gap before, opened
 * at `since`, has left of its `min` to `max`.
 */
export interface Gap {
  readonly moves: readonly number[];
  readonly at: number;
  readonly min: number;
  readonly max: number;
  readonly since: number;
}
export const NO_GAP: Gap = { moves: [], at: 0, min: 0, max: 0, since: 0 };

/** How much of a gap's slide a row may still have to go: all of it at first, since it may not have started. */
function slideLeft(age: number): number {
  "worklet";
  return Math.min(1, Math.max(0, (GAP_MS - age) / (GAP_MS / 2)));
}

export function openGap(last: Gap, moves: readonly number[], at: number): Gap {
  "worklet";
  const left = slideLeft(at - last.since);
  return {
    moves,
    at,
    min: Math.min(0, ...last.moves) + last.min * left,
    max: Math.max(0, ...last.moves) + last.max * left,
    since: last.at,
  };
}

export function gapSlides(gap: Gap, moved: number, at: number): boolean {
  "worklet";
  if (at - gap.at >= GAP_MS) return false;
  const left = slideLeft(at - gap.since);
  return gap.moves.some(
    (move) => moved >= move + gap.min * left - 1 && moved <= move + gap.max * left + 1,
  );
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
  // Everything else the list moves, such as a row measured, a title expanded or a slot handed to a row further down,
  // goes straight to its place.
  const gap = useSharedValue(NO_GAP);

  const sync = useCallback(() => {
    const before = shown.current;
    const next = holdLeaving(before, latest.current, leaving.current);
    if (next === before) return;
    const was = new Set(before.map((row) => row.id));
    const now = new Set(next.map((row) => row.id));
    const moves = gapMoves(before, next, heights.current);
    let lost = 0;
    for (const row of before) {
      if (now.has(row.id)) continue;
      lost += heights.current.get(row.id) ?? 0;
      // Only Undo brings a row back, and a failure held on this phone has none: the same one later is a new row.
      if (row.relayId === undefined) heights.current.delete(row.id);
    }
    if (lost > 0 && next.length < before.length && !reduced) onLosing(lost);
    const back = [...now].filter((id) => !was.has(id) && heights.current.has(id));
    for (const id of back) heights.current.delete(id);
    if (back.length > 0) returning.current = { ids: new Set(back), until: Date.now() + GAP_MS };
    // Before the list commits: a plain write would reach the UI thread after the rows had already jumped.
    // Never start an animation in here, nor set a value that an animated style reads: both ask for a frame, which can
    // deadlock Android while a view mounts (software-mansion/react-native-reanimated#11539).
    if (moves.length > 0 && !reduced)
      runOnUISync((by: readonly number[]) => {
        "worklet";
        gap.value = openGap(gap.value, by, Date.now());
      }, moves);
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
      const slides = gapSlides(gap.value, to - from, Date.now());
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
