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
it("fits a rotated Sketch mark into the selection and Room picture", () => {
  const { ink } = open();
  ink.add(
    createMark(
      "Rectangle",
      [
        { x: 0, y: 0 },
        { x: 400, y: 40 },
      ],
      "#203b39",
      [],
      folder,
      0,
    ),
  );
  const [rotated] = inkScene(
    ink.current().map((e) => ({ ...e, angle: Math.PI / 2 })),
    [],
    folder,
  );
  expect(rotated!.box.height).toBeCloseTo(400);
  expect(rotated!.box.width).toBeCloseTo(40);
  expect(rotated!.box.x).toBeCloseTo(180);
  expect(rotated!.box.y).toBeCloseTo(-180);
});

it("uses the visible arrow curve and both sides of the tip for selection", () => {
  const { ink, marks } = open();
  ink.add(
    createMark(
      "Arrow",
      [
        { x: 100, y: 300 },
        { x: 500, y: 300 },
      ],
      "#203b39",
      [],
      folder,
      0,
    ),
  );
  const { x, y, width, height } = marks()[0]!.box;
  expect([x, y, width]).toEqual([100, 269, 400]);
  expect(y + height).toBeGreaterThan(303);
  expect(y + height).toBeLessThan(305);
});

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
it("reviews an attached label with its whole suggestion and follows the kept widget", () => {
  const { doc, ink, marks } = open();
  const plan = planDrawingEdit(
    doc,
    {
      add: [
        {
          id: "route",
          type: "arrow",
          x: 310,
          y: 120,
          points: [
            [0, 0],
            [190, -80],
          ],
        },
        { type: "text", text: "By ferry?", containerId: "route", x: 400, y: 80 },
      ],
    },
    Date.now(),
    { folder, suggestion: "reply" },
  );
  if (!("update" in plan) || !plan.update) throw Error("Missing edit");
  Y.applyUpdate(doc, plan.update);
  expect(marks()).toHaveLength(2);
  expect(() => ink.review(marks().slice(1), cards, true)).toThrow("Review it again");
  ink.review(marks(), cards, true);
  expect(marks().every((m) => !m.proposal)).toBe(true);
  expect(marks()[0]?.canvas).toMatchObject({ start: { id: card.id }, end: { id: other.id } });
  ink.reverse(ink.undo, ink.redo);
  ink.review(marks(), cards, false);
  expect(marks()).toHaveLength(0);
  ink.reverse(ink.undo, ink.redo);
  expect(marks()).toHaveLength(2);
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
it("shows the same wrapped label as the portable Sketch", () => {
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
  ink.add(
    createMark(
      "Text",
      [{ x: 10, y: 10 }],
      "#203b39",
      [],
      folder,
      0,
      "What should we build together?",
      undefined,
      marks()[0]!.id,
    ),
  );
  expect(marks()[1]?.text).toContain("\n");
  expect(marks()[1]?.text).toEqual(ink.current()[1]?.text);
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
