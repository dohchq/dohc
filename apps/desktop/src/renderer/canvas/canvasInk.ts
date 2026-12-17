import {
  createIncrementalSceneFold,
  insertElementRevision,
  validateSceneElements,
  type ElementSnapshot,
} from "@dohc/excalidraw-scene";
import { drawingRevisions, summarizeDrawing } from "@dohc/excalidraw-scene/agent";
import type { CanvasMark, DrawingElementInput } from "@dohc/workspace-contracts/drawing";
import type * as Y from "yjs";
import type { z } from "zod";
import { arrowBend } from "./inkGeometry";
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

export function inkScene(
  elements: readonly ElementSnapshot[],
  cards: readonly Placement[],
  folder: string,
) {
  const byId = new Map(elements.map((e) => [e.id, e]));
  const marks = summarizeDrawing(elements, true).flatMap((e) => {
    if (!["line", "arrow", "freedraw", "text", "rectangle", "ellipse", "diamond"].includes(e.type))
      return [];
    const raw = byId.get(e.id)!;
    const meta = e.canvas;
    const bind = meta?.folder === folder ? meta : undefined;
    const points =
      e.points?.filter((p) => p.length >= 2).map(([x, y]) => ({ x: e.x + x!, y: e.y + y! })) ?? [];
    const start = anchorPoint(bind?.start, cards),
      end = anchorPoint(bind?.end, cards);
    let box: Bounds = { x: e.x, y: e.y, width: e.width, height: e.height };
    if (points.length) {
      if (start) points[0] = start;
      if (end) points[points.length - 1] = end;
      let left = Infinity,
        top = Infinity,
        right = -Infinity,
        bottom = -Infinity;
      for (const { x, y } of points) {
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
      if (e.type === "arrow" && points.length === 2) {
        const bend = arrowBend(points[0]!, points[1]!);
        left = Math.min(left, bend.x);
        right = Math.max(right, bend.x);
        top = Math.min(top, bend.y);
        bottom = Math.max(bottom, bend.y);
      }
      box = { x: left, y: top, width: right - left, height: bottom - top };
    }
    return [
      {
        ...e,
        box,
        points,
        bind,
        text: typeof raw.text === "string" ? raw.text : e.text,
        originalText: e.text,
        proposal: bind?.suggestion ?? false,
        detached: !!((bind?.start && !start) || (bind?.end && !end)),
      },
    ];
  });
  const parents = new Map(marks.map((m) => [m.id, m]));
  for (const mark of marks) {
    const parent = mark.containerId && parents.get(mark.containerId);
    if (parent && mark.type === "text")
      mark.box = {
        ...mark.box,
        x: parent.box.x + (parent.box.width - mark.width) / 2,
        y:
          parent.box.y + (parent.box.height - mark.height) / 2 - (parent.type === "arrow" ? 20 : 0),
      };
  }
  return marks;
}
export type Mark = ReturnType<typeof inkScene>[number];

type Step = { before: ElementSnapshot[]; after: ElementSnapshot[] };
export function liveInk(doc: Y.Doc, folder: string, first?: Step) {
  const fold = createIncrementalSceneFold(doc);
  const undo: Step[] =
      first && first.after.every((e) => fold.element(e.id)?.versionNonce === e.versionNonce)
        ? [first]
        : [],
    redo: Step[] = [];
  const current = () => fold.current().elements;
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
      const update = (tr: Y.Transaction) => {
        fold.update(tr);
        notify();
      };
      doc.on("afterTransaction", update);
      fold.refresh();
      return () => doc.off("afterTransaction", update);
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
