import * as Y from "yjs";
import { expect, it } from "vitest";
import {
  exportPortableScene,
  insertElementRevision,
  type ElementSnapshot,
} from "@dohc/excalidraw-scene";
import { drawingRevisions, planDrawingEdit } from "@dohc/excalidraw-scene/agent";
import { inkScene, liveInk, snap } from "./canvasInk";
import { ArrowEnds } from "./drawingScene";
import { arrowMark, edit, mark } from "./drawingScene.fixture";
import type { Placement } from "./types";

const folder = "canvas-test";
const card: Placement = {
  id: "widget",
  bounds: { x: 10, y: 20, width: 300, height: 200 },
  source: { kind: "file", path: "todo.md" },
  z: 1,
};
const other = { ...card, id: "second", bounds: { ...card.bounds, x: 500 } };
const cards = [card, other];
// Drawn from just inside one widget's right edge to just inside the other's left.
const arrow = new ArrowEnds().attach(arrowMark([308, 120], [504, 40]), cards, folder, 10);

function open() {
  const doc = new Y.Doc();
  const ink = liveInk(doc, folder);
  ink.subscribe(() => {});
  const marks = () => inkScene(ink.current(), cards, folder);
  return { doc, ink, marks };
}
function suggest(doc: Y.Doc, add: object[]) {
  const result = planDrawingEdit(doc, { add } as never, Date.now(), {
    folder,
    suggestion: "reply",
  });
  if (!("update" in result) || !result.update) throw Error("No suggestion");
  Y.applyUpdate(doc, result.update);
}

it("preserves distinct placements through export and never rebinds a missing endpoint by source", () => {
  const { ink, doc } = open();
  ink.write([arrow]);
  const saved = JSON.parse(exportPortableScene(doc)).elements;
  const moved = { ...other, bounds: { ...other.bounds, x: 700, height: 400 } };
  expect(inkScene(saved, [card, moved], folder)[0]?.points).toEqual([
    { x: 310, y: 120 },
    { x: 700, y: 60 },
  ]);
  expect(inkScene(saved, [moved], folder)[0]).toMatchObject({
    detached: true,
    points: [
      { x: 310, y: 120 },
      { x: 700, y: 60 },
    ],
  });
  expect(inkScene(saved, [moved], "canvas-other")[0]?.points[1]?.x).toBe(500);
});

it("saves only what is new to the drawing", () => {
  const { doc, ink } = open();
  let transactions = 0;
  doc.on("update", () => (transactions += 1));
  const box = mark("rectangle");
  ink.write([box]);
  expect(transactions).toBe(1);
  // The same revision again, and a mark that was undone before it was ever saved.
  ink.write([box, mark("ellipse", { isDeleted: true })]);
  expect(transactions).toBe(1);
  const moved = edit(box, { x: 90 });
  ink.write([moved]);
  // An older copy never replaces a newer one.
  ink.write([box]);
  expect(transactions).toBe(2);
  expect(ink.element(box.id)?.x).toBe(90);
  ink.write([edit(moved, { isDeleted: true })]);
  expect(ink.element(box.id)?.isDeleted).toBe(true);
});

it("keeps a suggestion on top, attached to the widgets it reaches, and undoes both ways", () => {
  const { doc, ink, marks } = open();
  suggest(doc, [
    { type: "text", x: 80, y: 60, text: "By ferry?" },
    {
      type: "arrow",
      x: 310,
      y: 120,
      points: [
        [0, 0],
        [190, -80],
      ],
    },
  ]);
  ink.write([mark("rectangle", { index: "b00V" })]);
  const suggested = () => marks().filter((m) => m.type !== "rectangle");
  expect(suggested()[0]).toMatchObject({ proposal: "reply", text: "By ferry?" });

  const undoKeep = ink.review(suggested(), cards, true);
  expect(suggested().map((m) => m.proposal)).toEqual([false, false]);
  expect(suggested()[1]?.bind).toMatchObject({
    start: { id: "widget" },
    end: { id: "second" },
  });
  for (const { id } of suggested()) expect((ink.element(id)!.index as string) > "b00V").toBe(true);
  undoKeep();
  expect(suggested().map((m) => m.proposal)).toEqual(["reply", "reply"]);

  const undoDismiss = ink.review(suggested(), cards, false);
  expect(suggested()).toHaveLength(0);
  undoDismiss();
  expect(suggested().map((m) => m.proposal)).toEqual(["reply", "reply"]);
});

it("leaves a concurrent edit alone when undoing a review becomes stale", () => {
  const { doc, ink, marks } = open();
  suggest(doc, [{ type: "text", x: 80, y: 60, text: "By ferry?" }]);
  const undo = ink.review(marks(), cards, true);
  const [kept] = marks();
  const [change] = drawingRevisions(
    ink.current(),
    { update: [{ id: kept!.id, expectedVersion: kept!.version, strokeColor: "#326eac" }] },
    Date.now(),
  );
  insertElementRevision(doc, change!);
  expect(undo).toThrow("changed elsewhere");
  expect(marks()[0]?.strokeColor).toBe("#326eac");
});

it("refuses to review a suggestion that changed after it was shown", () => {
  const { doc, ink, marks } = open();
  suggest(doc, [{ type: "text", x: 80, y: 60, text: "By ferry?" }]);
  const seen = marks();
  ink.write([edit(ink.element(seen[0]!.id)!, { x: 300 })]);
  expect(() => ink.review(seen, cards, true)).toThrow("Review it again");
  expect(marks()[0]?.proposal).toBe("reply");
});

it("does not treat marks from the full Sketch editor as suggestions", () => {
  const { doc, marks } = open();
  const change = planDrawingEdit(
    doc,
    { add: [{ type: "text", x: 40, y: 20, text: "A person's note" }] },
    Date.now(),
  );
  if (!("update" in change) || !change.update) throw Error("Missing edit");
  Y.applyUpdate(doc, change.update);
  expect(marks()[0]?.proposal).toBeFalsy();
});

it("folds once when nothing changes before the first subscriber and catches up otherwise", () => {
  const doc = new Y.Doc();
  const add = (e: ElementSnapshot) => liveInk(doc, folder).write([e]);
  add(arrow);
  const quiet = liveInk(doc, folder);
  const folded = quiet.current();
  const stop = quiet.subscribe(() => {});
  expect(quiet.current()).toBe(folded);
  stop();

  const late = liveInk(doc, folder);
  add(mark("rectangle"));
  expect(late.current()).toHaveLength(1);
  let notified = 0;
  const unsubscribe = late.subscribe(() => notified++);
  expect(late.current()).toHaveLength(2);
  // A change while nobody listens still reaches the next subscriber.
  unsubscribe();
  add(mark("rectangle"));
  late.subscribe(() => notified++);
  expect(late.current()).toHaveLength(3);
  expect(notified).toBe(0);
  late.write([mark("rectangle")]);
  expect(late.current()).toHaveLength(4);
  expect(notified).toBe(1);
});

it("keeps unchanged marks and changes only arrows bound to a moved or removed widget", () => {
  const { ink } = open();
  ink.write([arrow, ...[0, 50, 100, 150].map((x) => mark("rectangle", { x, y: 400 }))]);
  const before = inkScene(ink.current(), cards, folder);
  const [bound, first, second] = before;
  ink.write([edit(ink.element(second!.id)!, { strokeColor: "#bf4c34" })]);
  const after = inkScene(ink.current(), cards, folder);
  expect(after.filter((m, i) => m !== before[i]).map((m) => m.id)).toEqual([second!.id]);
  expect(after[2]?.strokeColor).toBe("#bf4c34");

  const moved = { ...other, bounds: { ...other.bounds, y: 300 } };
  const followed = inkScene(ink.current(), [card, moved], folder);
  expect(followed.filter((m, i) => m !== after[i]).map((m) => m.id)).toEqual([bound!.id]);
  expect(followed[0]?.points.at(-1)).toEqual({ x: 500, y: 320 });
  expect(followed[1]).toBe(first);

  const removed = inkScene(ink.current(), [card], folder);
  expect(removed[0]).toMatchObject({ detached: true });
  expect(removed[0]?.points.at(-1)).toEqual({ x: 500, y: 40 });
  expect(inkScene(ink.current(), cards, folder)[0]).toMatchObject({ detached: false });
});

it("moves a label with its container when the container changes", () => {
  const { ink, marks } = open();
  const box = mark("rectangle", { width: 130, height: 100 });
  ink.write([
    box,
    mark("text", {
      x: 10,
      y: 10,
      width: 20,
      height: 25,
      text: "Hi",
      originalText: "Hi",
      fontSize: 20,
      fontFamily: 5,
      textAlign: "center",
      verticalAlign: "middle",
      containerId: box.id,
      lineHeight: 1.25,
      autoResize: true,
    }),
  ]);
  const label = marks()[1]!;
  expect(marks()[1]).toBe(label);
  const scene = inkScene(
    ink.current().map((e) => (e.id === box.id ? { ...e, x: (e.x as number) + 200 } : e)),
    [],
    folder,
  );
  expect(scene[1]).not.toBe(label);
  expect(scene[1]!.localBox.x - label.localBox.x).toBe(200);
});

it("holds no doc listener once its last subscriber leaves", () => {
  const doc = new Y.Doc();
  const held = new Set<unknown>();
  const on = doc.on.bind(doc);
  const off = doc.off.bind(doc);
  doc.on = ((name: string, f: unknown) => {
    if (name === "afterTransaction") held.add(f);
    return on(name as "afterTransaction", f as never);
  }) as typeof doc.on;
  doc.off = ((name: string, f: unknown) => {
    if (name === "afterTransaction") held.delete(f);
    return off(name as "afterTransaction", f as never);
  }) as typeof doc.off;
  const ink = liveInk(doc, folder);
  const stop = ink.subscribe(() => {});
  ink.write([arrow]);
  stop();
  expect(held.size).toBe(0);
  // A change while nobody listens still reaches a later subscriber.
  liveInk(doc, folder).write([mark("rectangle")]);
  ink.subscribe(() => {});
  expect(ink.current()).toHaveLength(2);
});

it("snaps to the nearest widget frame, never to its contents, a Room or a missing source", () => {
  expect(snap({ x: 308, y: 120 }, cards, 10)).toEqual({ id: "widget", u: 1, v: 0.5 });
  expect(snap({ x: 160, y: 120 }, cards, 10)).toBeUndefined();
  const room = { ...card, source: { kind: "room" } } as Placement;
  expect(snap({ x: 308, y: 120 }, [room, { ...card, source: null }], 10)).toBeUndefined();
});
