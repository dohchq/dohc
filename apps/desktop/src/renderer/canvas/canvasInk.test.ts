import * as Y from "yjs";
import { expect, it } from "vitest";
import { exportPortableScene, insertElementRevision } from "@dohc/excalidraw-scene";
import { drawingRevisions, planDrawingEdit } from "@dohc/excalidraw-scene/agent";
import { createMark, inkScene, liveInk } from "./canvasInk";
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
const arrow = createMark(
  "Arrow",
  [
    { x: 308, y: 120 },
    { x: 504, y: 40 },
  ],
  "#203b39",
  cards,
  folder,
  10,
);
function open() {
  const doc = new Y.Doc();
  const ink = liveInk(doc, folder);
  ink.subscribe(() => {});
  const marks = () => inkScene(ink.current(), cards, folder);
  return { doc, ink, marks };
}

it("preserves distinct placements through export and never rebinds a missing endpoint by source", () => {
  const { ink, doc } = open();
  ink.add(arrow);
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
it("can erase, undo twice and redo twice after an independent agent reply", () => {
  const { doc, ink, marks } = open();
  ink.add(arrow);
  const result = planDrawingEdit(
    doc,
    { add: [{ type: "text", x: 80, y: 60, text: "By ferry?" }] },
    Date.now(),
    { folder, suggestion: "reply" },
  );
  if (!("update" in result) || !result.update) throw Error("No reply");
  Y.applyUpdate(doc, result.update);
  expect(marks()[1]).toMatchObject({ proposal: "reply", text: "By ferry?" });
  ink.erase([marks()[0]!]);
  expect(marks()).toHaveLength(1);
  ink.reverse(ink.undo, ink.redo);
  expect(marks()).toHaveLength(2);
  ink.reverse(ink.undo, ink.redo);
  expect(marks().map((m) => m.text)).toEqual(["By ferry?"]);
  ink.reverse(ink.redo, ink.undo);
  ink.reverse(ink.redo, ink.undo);
  expect(marks().map((m) => m.text)).toEqual(["By ferry?"]);
  ink.review(marks(), cards, true);
  expect(marks()[0]?.proposal).toBe(false);
  ink.reverse(ink.undo, ink.redo);
  expect(marks()[0]?.proposal).toBe("reply");
});

it("leaves a concurrent edit alone when undo becomes stale", () => {
  const { doc, ink, marks } = open();
  ink.add(arrow);
  const first = marks()[0]!;
  const [change] = drawingRevisions(
    ink.current(),
    { update: [{ id: first.id, expectedVersion: first.version, strokeColor: "#326eac" }] },
    Date.now(),
  );
  insertElementRevision(doc, change);
  expect(() => ink.reverse(ink.undo, ink.redo)).toThrow("changed elsewhere");
  expect(marks()[0]?.strokeColor).toBe("#326eac");
});

it("does not treat marks from the full Sketch editor as suggestions", () => {
  const { doc, marks } = open();
  const edit = planDrawingEdit(
    doc,
    { add: [{ type: "text", x: 40, y: 20, text: "A person's note" }] },
    Date.now(),
  );
  if (!("update" in edit) || !edit.update) throw Error("Missing edit");
  Y.applyUpdate(doc, edit.update);
  expect(marks()[0]?.proposal).toBeFalsy();
});

it("keeps an intervening change when undo restores a locally erased mark", () => {
  const { doc, ink, marks } = open();
  ink.add(arrow);
  const original = marks()[0]!;
  const [changed] = drawingRevisions(
    ink.current(),
    { update: [{ id: original.id, expectedVersion: original.version, strokeColor: "#bf4c34" }] },
    Date.now(),
  );
  insertElementRevision(doc, changed!);
  ink.erase(marks());
  ink.reverse(ink.undo, ink.redo);
  expect(marks()[0]?.strokeColor).toBe("#bf4c34");
  expect(() => ink.reverse(ink.undo, ink.redo)).toThrow("changed elsewhere");
  expect(marks()[0]?.strokeColor).toBe("#bf4c34");
});

it("folds once when nothing changes before the first subscriber and catches up otherwise", () => {
  const doc = new Y.Doc();
  liveInk(doc, folder).add(arrow);
  const quiet = liveInk(doc, folder);
  const folded = quiet.current();
  const stop = quiet.subscribe(() => {});
  expect(quiet.current()).toBe(folded);
  stop();

  const late = liveInk(doc, folder);
  liveInk(doc, folder).add(
    createMark(
      "Pen",
      [
        { x: 0, y: 0 },
        { x: 9, y: 9 },
      ],
      "#203b39",
      [],
      folder,
      0,
    ),
  );
  expect(late.current()).toHaveLength(1);
  let notified = 0;
  const unsubscribe = late.subscribe(() => notified++);
  expect(late.current()).toHaveLength(2);
  // A change while nobody listens still reaches the next subscriber.
  unsubscribe();
  liveInk(doc, folder).add(
    createMark(
      "Pen",
      [
        { x: 5, y: 0 },
        { x: 9, y: 9 },
      ],
      "#203b39",
      [],
      folder,
      0,
    ),
  );
  late.subscribe(() => notified++);
  expect(late.current()).toHaveLength(3);
  expect(notified).toBe(0);
  late.add(
    createMark(
      "Pen",
      [
        { x: 7, y: 0 },
        { x: 9, y: 9 },
      ],
      "#203b39",
      [],
      folder,
      0,
    ),
  );
  expect(late.current()).toHaveLength(4);
  expect(notified).toBe(1);
});

it("keeps unchanged marks and redraws only arrows bound to a moved or removed widget", () => {
  const { doc, ink } = open();
  ink.add(arrow);
  for (let i = 0; i < 4; i++)
    ink.add(
      createMark(
        "Rectangle",
        [
          { x: i * 50, y: 400 },
          { x: i * 50 + 40, y: 440 },
        ],
        "#203b39",
        [],
        folder,
        0,
      ),
    );
  const before = inkScene(ink.current(), cards, folder);
  const [bound, first, second] = before;
  const [change] = drawingRevisions(
    ink.current(),
    { update: [{ id: second!.id, expectedVersion: second!.version, strokeColor: "#bf4c34" }] },
    Date.now(),
  );
  insertElementRevision(doc, change!);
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
  ink.add(
    createMark(
      "Rectangle",
      [
        { x: 0, y: 0 },
        { x: 130, y: 100 },
      ],
      "#203b39",
      [],
      folder,
      0,
    ),
  );
  const box = marks()[0]!;
  ink.add(
    createMark("Text", [{ x: 10, y: 10 }], "#203b39", [], folder, 0, "Hi", undefined, box.id),
  );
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
  ink.add(arrow);
  stop();
  expect(held.size).toBe(0);
  // A change while nobody listens still reaches a later subscriber.
  liveInk(doc, folder).add(
    createMark(
      "Pen",
      [
        { x: 0, y: 0 },
        { x: 9, y: 9 },
      ],
      "#203b39",
      [],
      folder,
      0,
    ),
  );
  ink.subscribe(() => {});
  expect(ink.current()).toHaveLength(2);
});
