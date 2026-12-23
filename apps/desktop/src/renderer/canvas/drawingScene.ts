import { type ElementSnapshot } from "@dohc/excalidraw-scene";
import { anchorPoint } from "@dohc/excalidraw-scene/canvas";
import { CanvasMark } from "@dohc/workspace-contracts/drawing";
import type { z } from "zod";
import { revise, snap } from "./canvasInk";
import type { Placement, Point } from "./types";

type Binding = z.infer<typeof CanvasMark>;
type End = "start" | "end";
const ENDS = ["start", "end"] as const;

export const revision = (e: { version: number; versionNonce: number }) =>
  e.version + ":" + e.versionNonce;

export function canvasMark(e: ElementSnapshot, folder: string): Binding | undefined {
  const extra = e.customData;
  if (!extra || typeof extra !== "object" || Array.isArray(extra) || !extra.dohc) return;
  const mark = CanvasMark.safeParse(extra.dohc);
  return mark.success && mark.data.folder === folder ? mark.data : undefined;
}
export const suggestionOf = (e: ElementSnapshot, folder: string) =>
  canvasMark(e, folder)?.suggestion;

// An agent's suggestion waits for Keep or Dismiss, and an iframe never runs on
// a canvas. The editor holds neither.
export const concealed = (e: ElementSnapshot, folder: string) =>
  e.type === "iframe" || e.type === "magicframe" || !!suggestionOf(e, folder);

type Pair = [number, number];
const pointsOf = (e: ElementSnapshot) => e.points as unknown as Pair[];

// An end follows a widget only on an arrow whose ends are its first and last
// points. An elbow arrow routes itself, and a turned arrow keeps its points
// elsewhere. An end bound to a shape follows that shape.
const followable = (e: ElementSnapshot) =>
  e.type === "arrow" &&
  e.elbowed !== true &&
  !e.angle &&
  Array.isArray(e.points) &&
  e.points.length > 1;
const boundToShape = (e: ElementSnapshot, end: End) => !!e[`${end}Binding`];
function endPoint(e: ElementSnapshot, end: End): Point {
  const [x, y] = pointsOf(e).at(end === "start" ? 0 : -1)!;
  return { x: Number(e.x) + x, y: Number(e.y) + y };
}
const near = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y) < 0.01;

function withEnds(
  e: ElementSnapshot,
  start: Point | undefined,
  end: Point | undefined,
): ElementSnapshot {
  if ((!start || near(start, endPoint(e, "start"))) && (!end || near(end, endPoint(e, "end"))))
    return e;
  const all = pointsOf(e).map(([x, y]): Point => ({ x: Number(e.x) + x, y: Number(e.y) + y }));
  if (start) all[0] = start;
  if (end) all[all.length - 1] = end;
  const { x, y } = all[0]!;
  const xs = all.map((p) => p.x),
    ys = all.map((p) => p.y);
  return {
    ...e,
    x,
    y,
    points: all.map((p) => [p.x - x, p.y - y]),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

type Followed = { folder: string; start?: Point; end?: Point; shown: ElementSnapshot };
const followed = new WeakMap<ElementSnapshot, Followed>();

// The drawing with each attached arrow end where its widget is now. An element
// that needs no change is the same object, and so is an arrow whose widgets
// have not moved since the last call.
export function followWidgets(
  elements: readonly ElementSnapshot[],
  cards: readonly Placement[],
  folder: string,
): ElementSnapshot[] {
  return elements.map((e) => {
    if (e.isDeleted || !followable(e)) return e;
    const mark = canvasMark(e, folder);
    if (!mark?.start && !mark?.end) return e;
    const [start, end] = ENDS.map((side) =>
      boundToShape(e, side) ? undefined : anchorPoint(mark[side], cards),
    );
    const last = followed.get(e);
    if (
      last?.folder === folder &&
      last.start?.x === start?.x &&
      last.start?.y === start?.y &&
      last.end?.x === end?.x &&
      last.end?.y === end?.y
    )
      return last.shown;
    const shown = withEnds(e, start, end);
    followed.set(e, { folder, start, end, shown });
    return shown;
  });
}

// An attached end whose widget has left the canvas.
export function detached(e: ElementSnapshot, cards: readonly Placement[], folder: string) {
  const mark = canvasMark(e, folder);
  return ENDS.some((side) => mark?.[side] && !cards.some((c) => c.id === mark[side]!.id));
}

const endKey = (mark: Binding | undefined, side: End, at: Point) => {
  const a = mark?.[side];
  return `${side}:${a ? `${a.id}:${a.u}:${a.v}` : "-"}@${at.x.toFixed(1)},${at.y.toFixed(1)}`;
};

// Where each arrow's ends have been, and what they were attached to there. Undo
// puts an arrow back where it was drawn, which can be where its widget used to
// be. An end back in a place it had with an attachment keeps that attachment.
export class ArrowEnds {
  private readonly places = new Map<string, Set<string>>();

  remember(e: ElementSnapshot, folder: string) {
    if (e.isDeleted || !followable(e)) return;
    let places = this.places.get(e.id);
    if (!places) this.places.set(e.id, (places = new Set()));
    const mark = canvasMark(e, folder);
    for (const side of ENDS) places.add(endKey(mark, side, endPoint(e, side)));
  }

  // The element to save for an arrow someone just drew or changed. An end that
  // was moved attaches to the widget frame it was left on, or to nothing.
  attach(
    e: ElementSnapshot,
    cards: readonly Placement[],
    folder: string,
    radius: number,
  ): ElementSnapshot {
    if (e.isDeleted || e.type !== "arrow") return e;
    const before = canvasMark(e, folder);
    const next: Binding = { version: 1, folder };
    if (before?.suggestion) next.suggestion = before.suggestion;
    let result = e;
    if (followable(e)) {
      const places = this.places.get(e.id);
      const at: Partial<Record<End, Point>> = {};
      for (const side of ENDS) {
        if (boundToShape(e, side)) continue;
        const point = endPoint(e, side);
        const old = before?.[side];
        const spot = anchorPoint(old, cards);
        const stays = places?.has(endKey(before, side, point)) || (spot && near(spot, point));
        const anchor = stays ? old : snap(point, cards, radius);
        if (!anchor) continue;
        next[side] = anchor;
        at[side] = anchorPoint(anchor, cards);
      }
      result = withEnds(e, at.start, at.end);
    }
    const same = ENDS.every((side) => {
      const a = before?.[side],
        b = next[side];
      return a?.id === b?.id && a?.u === b?.u && a?.v === b?.v;
    });
    if (same && result === e) return e;
    const extra = e.customData;
    return revise({
      ...result,
      customData: {
        ...(extra && typeof extra === "object" && !Array.isArray(extra) ? extra : {}),
        dohc: next,
      },
    });
  }
}

const follows = (e: ElementSnapshot, folder: string) => {
  const mark = followable(e) ? canvasMark(e, folder) : undefined;
  return !!(mark?.start || mark?.end);
};

// The marks in drawing order, split so that arrows following widgets are apart
// from the rest. Moving a widget then redraws its arrows and not every mark. A
// label stays with its shape, and a mark with the frame that clips it.
export function pictureRuns(elements: readonly ElementSnapshot[], folder: string) {
  const marks = elements.filter((e) => !e.isDeleted);
  const at = new Map(marks.map((e, i) => [e.id, i]));
  const reach = marks.map((_, i) => i);
  marks.forEach((e, i) => {
    for (const id of [e.containerId, e.frameId]) {
      const j = at.get(id as string);
      if (j === undefined) continue;
      const first = Math.min(i, j);
      reach[first] = Math.max(reach[first]!, i, j);
    }
  });
  const runs: ElementSnapshot[][] = [];
  let following: boolean | undefined;
  for (let i = 0; i < marks.length;) {
    let last = i;
    for (let k = i; k <= last; k++) last = Math.max(last, reach[k]!);
    const together = marks.slice(i, last + 1);
    const moves = together.some((e) => follows(e, folder));
    if (moves === following) for (const e of together) runs.at(-1)!.push(e);
    else runs.push(together);
    following = moves;
    i = last + 1;
  }
  return runs;
}

// Excalidraw orders elements by index, and by id where two share one.
export function byIndex(a: { id: string; index?: unknown }, b: { id: string; index?: unknown }) {
  const x = typeof a.index === "string" ? a.index : null,
    y = typeof b.index === "string" ? b.index : null;
  if (x === y) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  if (x === null) return 1;
  if (y === null) return -1;
  return x < y ? -1 : 1;
}
