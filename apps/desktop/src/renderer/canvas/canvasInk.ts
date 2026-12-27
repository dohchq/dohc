import {
  createIncrementalSceneFold,
  insertElementRevision,
  keysAbove,
  putSceneAsset,
  revisionDominates,
  validateSceneElements,
  type ElementSnapshot,
  type SceneAsset,
} from "@dohc/excalidraw-scene";
import { drawingRevisions } from "@dohc/excalidraw-scene/agent";
import type { CanvasMark } from "@dohc/workspace-contracts/drawing";
import type * as Y from "yjs";
import type { z } from "zod";
import { inkScene, type Mark } from "@dohc/excalidraw-scene/canvas";
export { inkScene, type Mark };
import type { Bounds, Placement, Point } from "./types";

export type Binding = z.infer<typeof CanvasMark>;
type Anchor = NonNullable<Binding["start"]>;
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

export function revise(e: ElementSnapshot, base = e): ElementSnapshot {
  return {
    ...e,
    version: base.version + 1,
    versionNonce: crypto.getRandomValues(new Uint32Array(1))[0]! >>> 1,
    updated: Date.now(),
  };
}

export type LiveInk = ReturnType<typeof liveInk>;
export function liveInk(doc: Y.Doc, folder: string) {
  const fold = createIncrementalSceneFold(doc);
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
  // Returns the undo, which refuses once anyone has changed what it would put back.
  function commit(after: ElementSnapshot[]) {
    const before = after.map((e) => fold.element(e.id)!);
    publish(after);
    return () =>
      publish(
        before.map((e, i) => {
          const now = fold.element(e.id);
          if (now?.version !== after[i]!.version || now.versionNonce !== after[i]!.versionNonce)
            throw Error("This mark changed elsewhere. Your undo would overwrite another edit.");
          return revise(e, now);
        }),
      );
  }
  return {
    doc,
    current,
    // The whole Sketch, with where its images are stored.
    scene: () => fold.current(),
    element: (id: string) => fold.element(id),
    addAsset(asset: SceneAsset) {
      doc.transact(() => putSceneAsset(doc, asset));
    },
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
    // Saves what someone drew. A revision the drawing already has, or has moved
    // past, changes nothing, and neither does deleting what was never saved.
    write(elements: readonly ElementSnapshot[]) {
      const written = elements.filter((e) => {
        const now = fold.element(e.id);
        if (!now) return !e.isDeleted;
        return (
          !(now.version === e.version && now.versionNonce === e.versionNonce) &&
          !revisionDominates(now, e.version, e.versionNonce)
        );
      });
      if (written.length) publish(written);
    },
    // Keeps or dismisses one suggestion. Returns the undo.
    review(marks: readonly Mark[], cards: readonly Placement[], keep: boolean) {
      const suggestion = marks[0]?.proposal;
      if (!suggestion) throw Error("There is no suggestion to review.");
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
        return commit(written);
      }
      // People draw without seeing where a suggestion sits in the order, so a
      // kept one goes on top instead of sharing a place with a newer mark.
      const keys = keysAbove(current(), members.length);
      return commit(
        members.map((m, i) => {
          const e = fold.element(m.id);
          if (!e || e.isDeleted) throw Error("This suggestion changed. Review it again.");
          const bind: Binding = { folder, version: 1 };
          if (m.type === "arrow" && m.points.length > 1) {
            const start = snap(m.points[0]!, cards, 12),
              end = snap(m.points.at(-1)!, cards, 12);
            if (start) bind.start = start;
            if (end) bind.end = end;
          }
          const extra = e.customData;
          return revise({
            ...e,
            index: keys[i]!,
            customData: {
              ...(extra && typeof extra === "object" && !Array.isArray(extra) ? extra : {}),
              dohc: bind,
            },
          });
        }),
      );
    },
  };
}
