import {
  createIncrementalSceneFold,
  insertElementRevision,
  validateSceneElements,
  type ElementSnapshot,
} from "@dohc/excalidraw-scene";
import { drawingRevisions, summarizeDrawing } from "@dohc/excalidraw-scene/agent";
import type {
  CanvasMark,
  DrawingElementInput,
  DrawingElementSummary,
} from "@dohc/workspace-contracts/drawing";
import type * as Y from "yjs";
import type { z } from "zod";
import { strokeBounds } from "./inkGeometry";
import type { Bounds, Placement, Point } from "./types";

export type InkTool = "Pen" | "Arrow" | "Rectangle" | "Ellipse" | "Text" | "Erase" | "Select";
type Binding = z.infer<typeof CanvasMark>;
type Anchor = NonNullable<Binding["start"]>;
export function bounds(a: Point, b: Point): Bounds {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}
export function intersects(a: Bounds, b: Bounds) {
  return (
    a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height
  );
}
// Only the frame snaps. Dragging across the contents of a widget is still freehand.
export function snap(at: Point, cards: readonly Placement[], radius: number): Anchor | undefined {
  let nearest: Anchor | undefined;
  let top = -1;
  for (const { id, bounds: b, z, source } of cards) {
    if (!source || source.kind === "room") continue;
    const u = Math.max(0, Math.min(1, (at.x - b.x) / b.width)),
      v = Math.max(0, Math.min(1, (at.y - b.y) / b.height));
    for (const [x, y] of [
      [0, v],
      [1, v],
      [u, 0],
      [u, 1],
    ] as const) {
      const d = Math.hypot(at.x - b.x - x * b.width, at.y - b.y - y * b.height);
      if (d < radius || (d === radius && z > top)) {
        nearest = { id, u: x, v: y };
        radius = d;
        top = z;
      }
    }
  }
  return nearest;
}
function anchorPoint(a: Anchor | undefined, cards: readonly Placement[]) {
  const b = a && cards.find((p) => p.id === a.id)?.bounds;
  if (a && b) return { x: b.x + a.u * b.width, y: b.y + a.v * b.height };
}
export function createMark(
  tool: InkTool,
  points: Point[],
  color: string,
  cards: readonly Placement[],
  folder: string,
  radius: number,
  text?: string,
  fill?: string,
  containerId?: string,
) {
  const first = points[0]!,
    last = points.at(-1)!;
  const bind: Binding = { folder, version: 1 };
  let input: DrawingElementInput;
  if (tool === "Arrow" || tool === "Pen") {
    if (tool === "Arrow") {
      const start = snap(first, cards, radius),
        end = snap(last, cards, radius);
      if (start) bind.start = start;
      if (end) bind.end = end;
      points = [anchorPoint(start, cards) ?? first, anchorPoint(end, cards) ?? last];
    }
    const { x, y } = points[0]!;
    input = {
      type: tool === "Pen" ? "line" : "arrow",
      x,
      y,
      points: points.map((p) => [p.x - x, p.y - y]),
    };
  } else if (tool === "Text") {
    input = { type: "text", x: first.x, y: first.y, text, containerId };
  } else {
    input = { type: tool === "Ellipse" ? "ellipse" : "rectangle", ...bounds(first, last) };
  }
  return {
    input: {
      ...input,
      strokeColor: color,
      ...(fill && ["Rectangle", "Ellipse"].includes(tool) ? { backgroundColor: fill } : {}),
    },
    bind,
  };
}

const INK_TYPES = new Set(["line", "arrow", "freedraw", "text", "rectangle", "ellipse", "diamond"]);
export type Mark = Omit<DrawingElementSummary, "points" | "text"> & {
  localBox: Bounds;
  box: Bounds;
  points: Point[];
  bind: Binding | undefined;
  text: string | undefined;
  originalText: string | undefined;
  proposal: string | false;
  detached: boolean;
};
type InkBase = {
  e: DrawingElementSummary;
  bind: Binding | undefined;
  text: string | undefined;
  // Canvas coordinates before the bound ends follow their widgets.
  points: Point[];
};
type InkShape = { points: Point[]; localBox: Bounds };
// What one element snapshot drew last time, with the inputs it was drawn from.
// The fold keeps unchanged snapshots, so a stroke or an agent edit rebuilds only
// the marks it touched and every other Shape keeps its props.
type InkEntry = {
  folder: string;
  base: InkBase | undefined;
  start?: Point;
  end?: Point;
  shape?: InkShape;
  parent?: Bounds;
  parentArrow?: boolean;
  mark?: Mark;
};
const inkCache = new WeakMap<ElementSnapshot, InkEntry>();

function inkBase(raw: ElementSnapshot, folder: string): InkBase | undefined {
  const e = summarizeDrawing([raw], true)[0];
  if (!e || !INK_TYPES.has(e.type)) return;
  const meta = e.canvas;
  return {
    e,
    bind: meta?.folder === folder ? meta : undefined,
    text: typeof raw.text === "string" ? raw.text : e.text,
    points:
      e.points?.filter((p) => p.length >= 2).map(([x, y]) => ({ x: e.x + x!, y: e.y + y! })) ?? [],
  };
}
function inkShape({ e, points }: InkBase, start?: Point, end?: Point): InkShape {
  if (!points.length)
    return { points, localBox: { x: e.x, y: e.y, width: e.width, height: e.height } };
  points = [...points];
  if (start) points[0] = start;
  if (end) points[points.length - 1] = end;
  return { points, localBox: strokeBounds(e.type, points) };
}
function finishMark(
  { e, bind, text }: InkBase,
  shape: InkShape,
  start: Point | undefined,
  end: Point | undefined,
  parent: Bounds | undefined,
  parentArrow: boolean,
): Mark {
  let localBox = shape.localBox;
  if (parent)
    localBox = {
      ...localBox,
      x: parent.x + (parent.width - e.width) / 2,
      y: parent.y + (parent.height - e.height) / 2 - (parentArrow ? 20 : 0),
    };
  // Paint in local coordinates. Select, fit and crop in canvas coordinates.
  let box = localBox;
  if (e.angle) {
    const { x, y, width: w, height: h } = localBox;
    const cos = Math.abs(Math.cos(e.angle)),
      sin = Math.abs(Math.sin(e.angle));
    const width = w * cos + h * sin,
      height = w * sin + h * cos;
    box = { x: x + (w - width) / 2, y: y + (h - height) / 2, width, height };
  }
  return {
    ...e,
    localBox,
    box,
    points: shape.points,
    bind,
    text,
    originalText: e.text,
    proposal: bind?.suggestion ?? false,
    detached: !!((bind?.start && !start) || (bind?.end && !end)),
  };
}
const samePoint = (a?: Point, b?: Point) => a === b || (!!a && !!b && a.x === b.x && a.y === b.y);
const sameBox = (a?: Bounds, b?: Bounds) =>
  a === b ||
  (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);

// Returns the same Mark object for an element whose snapshot, folder, bound
// widget frames and container frame are unchanged.
export function inkScene(
  elements: readonly ElementSnapshot[],
  cards: readonly Placement[],
  folder: string,
): Mark[] {
  const drawn: { entry: InkEntry; base: InkBase; shape: InkShape }[] = [];
  for (const raw of elements) {
    let entry = inkCache.get(raw);
    if (!entry || entry.folder !== folder) {
      entry = { folder, base: inkBase(raw, folder) };
      inkCache.set(raw, entry);
    }
    const base = entry.base;
    if (!base) continue;
    const start = anchorPoint(base.bind?.start, cards),
      end = anchorPoint(base.bind?.end, cards);
    if (!entry.shape || !samePoint(entry.start, start) || !samePoint(entry.end, end)) {
      entry.shape = inkShape(base, start, end);
      entry.start = start;
      entry.end = end;
      entry.mark = undefined;
    }
    drawn.push({ entry, base, shape: entry.shape });
  }
  const parents = new Map(drawn.map((d) => [d.base.e.id, d]));
  // A label follows its container's frame as already laid out in this pass.
  const frames = new Map<string, Bounds>();
  for (const d of drawn) frames.set(d.base.e.id, d.shape.localBox);
  return drawn.map(({ entry, base, shape }) => {
    const { e } = base;
    const container = e.containerId ? parents.get(e.containerId) : undefined;
    const parent = container && e.type === "text" ? frames.get(container.base.e.id) : undefined;
    const parentArrow = !!parent && container!.base.e.type === "arrow";
    let mark = entry.mark;
    if (!mark || !sameBox(entry.parent, parent) || entry.parentArrow !== parentArrow) {
      mark = finishMark(base, shape, entry.start, entry.end, parent, parentArrow);
      entry.mark = mark;
      entry.parent = parent;
      entry.parentArrow = parentArrow;
    }
    frames.set(e.id, mark.localBox);
    return mark;
  });
}

type Step = { before: ElementSnapshot[]; after: ElementSnapshot[] };
export function liveInk(doc: Y.Doc, folder: string, first?: Step) {
  const fold = createIncrementalSceneFold(doc);
  const undo: Step[] =
      first && first.after.every((e) => fold.element(e.id)?.versionNonce === e.versionNonce)
        ? [first]
        : [],
    redo: Step[] = [];
  const current = () => fold.current().elements;
  // The fold above is current. Until the first subscriber, one self-removing
  // listener notes whether a transaction made it stale, so that subscriber
  // refolds only when something changed in between. Once the last subscriber
  // leaves, the session holds no listener on the doc and a later subscriber
  // refolds, so an abandoned session never keeps its fold reachable.
  let stale = false;
  const watch = () => {
    stale = true;
    doc.off("afterTransaction", watch);
  };
  doc.on("afterTransaction", watch);
  const listeners = new Set<{ notify: () => void }>();
  const update = (tr: Y.Transaction) => {
    fold.update(tr);
    for (const { notify } of listeners) notify();
  };
  function publish(written: ElementSnapshot[]) {
    validateSceneElements(written);
    doc.transact(() => {
      for (const e of written) insertElementRevision(doc, e);
    });
  }
  function commit(after: ElementSnapshot[]) {
    const before = after.map((e) => fold.element(e.id) ?? { ...e, isDeleted: true });
    publish(after);
    undo.push({ before, after });
    redo.length = 0;
  }
  function revise(e: ElementSnapshot, base: ElementSnapshot) {
    return {
      ...e,
      version: base.version + 1,
      versionNonce: crypto.getRandomValues(new Uint32Array(1))[0]! >>> 1,
      updated: Date.now(),
    };
  }
  function reverse(from: Step[], to: Step[]) {
    const step = from.at(-1);
    if (!step) return;
    const restored = step.before.map((e, i) => {
      const expected = step.after[i]!;
      const now = fold.element(e.id);
      if (!now || now.version !== expected.version || now.versionNonce !== expected.versionNonce)
        throw Error("This mark changed elsewhere. Your undo would overwrite another edit.");
      return revise(e, now);
    });
    publish(restored);
    from.pop();
    // Earlier steps for this mark now refer to the revision that undo just restored.
    for (const [i, e] of restored.entries()) {
      const prior = from.findLast((s) => s.after.some((a) => a.id === e.id));
      const before = step.before[i]!;
      if (prior)
        prior.after = prior.after.map((a) =>
          a.id === e.id && a.version === before.version && a.versionNonce === before.versionNonce
            ? e
            : a,
        );
    }
    to.push({ before: step.after, after: restored });
  }
  return {
    current,
    undo,
    redo,
    reverse,
    subscribe(notify: () => void) {
      const listener = { notify };
      if (!listeners.size) {
        doc.off("afterTransaction", watch);
        doc.on("afterTransaction", update);
        if (stale) fold.refresh();
        stale = false;
      }
      listeners.add(listener);
      return () => {
        if (!listeners.delete(listener) || listeners.size) return;
        doc.off("afterTransaction", update);
        stale = true;
      };
    },
    add(mark: ReturnType<typeof createMark>) {
      const id = crypto.randomUUID();
      const written = drawingRevisions(current(), { add: [{ ...mark.input, id }] }, Date.now());
      commit(written.map((e) => (e.id === id ? { ...e, customData: { dohc: mark.bind } } : e)));
    },
    relabel(mark: Mark, text: string) {
      commit(
        drawingRevisions(
          current(),
          { update: [{ id: mark.id, expectedVersion: mark.version, text }] },
          Date.now(),
        ),
      );
    },
    erase(marks: Mark[]) {
      commit(
        drawingRevisions(
          current(),
          { delete: marks.map(({ id, version }) => ({ id, expectedVersion: version })) },
          Date.now(),
        ),
      );
    },
    review(marks: Mark[], cards: readonly Placement[], keep: boolean) {
      const suggestion = marks[0]?.proposal;
      if (!suggestion) return;
      const members = inkScene(current(), cards, folder).filter((m) => m.proposal === suggestion);
      if (
        members.length !== marks.length ||
        !members.every((m) => marks.some((item) => item.id === m.id && item.version === m.version))
      )
        throw Error("This suggestion changed. Review it again.");
      if (!keep) {
        const written = drawingRevisions(
          current(),
          { delete: marks.map(({ id, version }) => ({ id, expectedVersion: version })) },
          Date.now(),
        );
        if (written.some((e) => !members.some((m) => m.id === e.id)))
          throw Error("This suggestion is linked to other marks. Review it in the Sketch.");
        commit(written);
        return;
      }
      commit(
        marks.map((m) => {
          const e = fold.element(m.id);
          if (!e || e.version !== m.version || e.isDeleted)
            throw Error("This suggestion changed. Review it again.");
          const bind: Binding = { folder, version: 1 };
          if (m.type === "arrow" && m.points.length > 1) {
            const start = snap(m.points[0]!, cards, 12),
              end = snap(m.points.at(-1)!, cards, 12);
            if (start) bind.start = start;
            if (end) bind.end = end;
          }
          const extra = e.customData;
          return revise(
            {
              ...e,
              customData: {
                ...(extra && typeof extra === "object" && !Array.isArray(extra) ? extra : {}),
                dohc: bind,
              },
            },
            e,
          );
        }),
      );
    },
  };
}
