import {
  createIncrementalSceneFold,
  insertElementRevision,
  validateSceneElements,
  type ElementSnapshot,
} from "@dohc/excalidraw-scene";
import { drawingRevisions } from "@dohc/excalidraw-scene/agent";
import type { CanvasMark, DrawingElementInput } from "@dohc/workspace-contracts/drawing";
import type * as Y from "yjs";
import type { z } from "zod";
import { anchorPoint, inkScene, type Mark } from "@dohc/excalidraw-scene/canvas";
export { inkScene, type Mark };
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
