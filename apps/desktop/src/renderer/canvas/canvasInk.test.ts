import * as Y from "yjs";
import { expect, it } from "vitest";
import { exportPortableScene, insertElementRevision } from "@dohc/excalidraw-scene";
import { drawingRevisions, planDrawingEdit } from "@dohc/excalidraw-scene/agent";
import { inkScene, liveInk } from "./canvasInk";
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
