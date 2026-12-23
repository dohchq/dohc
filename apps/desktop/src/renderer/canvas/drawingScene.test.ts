import { expect, it } from "vitest";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import {
  ArrowEnds,
  byIndex,
  canvasMark,
  concealed,
  detached,
  followWidgets,
  pictureRuns,
} from "./drawingScene";
import { arrowMark, edit, mark } from "./drawingScene.fixture";
import type { Placement } from "./types";

const folder = "Fair";
const stock: Placement = {
  id: "stock",
  source: { kind: "app", path: "inventory" },
  z: 1,
  bounds: { x: 0, y: 0, width: 300, height: 200 },
};
const orders: Placement = { ...stock, id: "orders", bounds: { ...stock.bounds, x: 500 } };
const cards = [stock, orders];
const to = (card: Placement, x: number, y = 0): Placement => ({
  ...card,
  bounds: { ...card.bounds, x, y },
});
const attach = (e: ElementSnapshot, ends = new ArrowEnds(), at = cards) =>
  ends.attach(e, at, folder, 10);
const places = (e: ElementSnapshot) =>
  (e.points as unknown as [number, number][]).map(([x, y]) => [Number(e.x) + x, Number(e.y) + y]);
const bound = (e: ElementSnapshot) => {
  const at = canvasMark(e, folder);
  return [at?.start?.id, at?.end?.id];
};

it("attaches an arrow to the widget frames its ends are left on", () => {
  const drawn = arrowMark([304, 100], [495, 50]);
  const saved = attach(drawn);
  expect(bound(saved)).toEqual(["stock", "orders"]);
  expect(places(saved)).toEqual([
    [300, 100],
    [500, 50],
  ]);
  expect(saved.version).toBe(drawn.version + 1);
  // One end in the open stays there.
  const loose = attach(arrowMark([304, 100], [400, 400]));
  expect(bound(loose)).toEqual(["stock", undefined]);
  expect(places(loose)[1]).toEqual([400, 400]);
  // Nothing to attach means nothing to change.
  const free = arrowMark([350, 400], [400, 450]);
  expect(attach(free)).toBe(free);
});

it("leaves ends alone that follow a shape, turn corners or were rotated", () => {
  const shape = arrowMark([304, 100], [495, 50], { startBinding: { elementId: "box" } });
  expect(bound(attach(shape))).toEqual([undefined, "orders"]);
  for (const over of [{ elbowed: true }, { angle: 1 }]) {
    const e = arrowMark([304, 100], [495, 50], over);
    expect(attach(e)).toBe(e);
  }
});

it("moves attached ends with their widgets without changing the saved arrow", () => {
  const saved = attach(arrowMark([304, 100], [495, 50]));
  const other = mark("rectangle");
  expect(followWidgets([saved, other], cards, folder)).toEqual([saved, other]);

  const moved = [stock, to(orders, 700, 300)];
  const [shown, same] = followWidgets([saved, other], moved, folder);
  expect(places(shown!)).toEqual([
    [300, 100],
    [700, 350],
  ]);
  expect(shown).toMatchObject({ version: saved.version, width: 400, height: 250 });
  expect(same).toBe(other);
  expect(places(saved)[1]).toEqual([500, 50]);
  // The same frames give the same object, so nothing is drawn again.
  expect(followWidgets([saved], [...moved], folder)[0]).toBe(shown);
  // Another canvas's widgets never move it.
  expect(followWidgets([saved], moved, "Other")[0]).toBe(saved);
});

it("tells an arrow whose widget has left", () => {
  const saved = attach(arrowMark([304, 100], [495, 50]));
  expect(detached(saved, cards, folder)).toBe(false);
  expect(detached(saved, [stock], folder)).toBe(true);
  expect(detached(mark("rectangle"), [], folder)).toBe(false);
});

it("lets go of a widget when an end is dragged away, and takes it back on undo", () => {
  const ends = new ArrowEnds();
  const saved = attach(arrowMark([304, 100], [495, 50]), ends);
  ends.remember(saved, folder);
  const away = attach(
    edit(saved, {
      points: [
        [0, 0],
        [100, 200],
      ],
    }),
    ends,
  );
  expect(bound(away)).toEqual(["stock", undefined]);
  ends.remember(away, folder);
  const undone = attach(edit(away, { points: saved.points, customData: saved.customData }), ends);
  expect(bound(undone)).toEqual(["stock", "orders"]);
});

it("keeps an attachment when undo returns an arrow to where its widget used to be", () => {
  const ends = new ArrowEnds();
  const saved = attach(arrowMark([304, 100], [495, 50]), ends);
  ends.remember(saved, folder);
  const moved = [stock, to(orders, 900)];
  // Recolored where it follows the widget now, then undone to its first place.
  const [shown] = followWidgets([saved], moved, folder);
  const red = attach(edit(shown!, { strokeColor: "#e03131" }), ends, moved);
  ends.remember(red, folder);
  const undone = attach(
    edit(red, { x: saved.x, points: saved.points, strokeColor: "#1e1e1e" }),
    ends,
    moved,
  );
  expect(bound(undone)).toEqual(["stock", "orders"]);
  expect(places(undone)[1]).toEqual([900, 50]);
});

it("keeps an agent's suggestions and web frames out of the editor", () => {
  const suggested = mark("text", {
    customData: { dohc: { version: 1, folder, suggestion: "reply" } },
  });
  expect(concealed(suggested, folder)).toBe(true);
  expect(concealed(suggested, "Other")).toBe(false);
  expect(concealed(mark("iframe"), folder)).toBe(true);
  expect(concealed(mark("rectangle"), folder)).toBe(false);
});

it("splits the picture so arrows that follow widgets redraw on their own", () => {
  const [a, b, d, gone] = [
    mark("rectangle"),
    mark("ellipse"),
    mark("diamond"),
    mark("rectangle", { isDeleted: true }),
  ];
  const arrow = attach(arrowMark([304, 100], [495, 50]));
  const ids = (elements: ElementSnapshot[]) =>
    pictureRuns(elements, folder).map((run) => run.map((e) => e.id));
  expect(ids([])).toEqual([]);
  expect(ids([a!, gone!, b!])).toEqual([[a!.id, b!.id]]);
  expect(ids([a!, arrow, b!, d!])).toEqual([[a!.id], [arrow.id], [b!.id, d!.id]]);
});

it("never splits a label from its arrow or a mark from its frame", () => {
  const arrow = attach(arrowMark([304, 100], [495, 50]));
  const label = mark("text", { containerId: arrow.id });
  const between = mark("rectangle");
  const frame = mark("frame");
  const inside = mark("rectangle", { frameId: frame.id });
  const after = mark("ellipse");
  const ids = (elements: ElementSnapshot[]) =>
    pictureRuns(elements, folder).map((run) => run.map((e) => e.id));
  expect(ids([arrow, between, label, after])).toEqual([
    [arrow.id, between.id, label.id],
    [after.id],
  ]);
  expect(ids([inside, arrow, frame, after])).toEqual([[inside.id, arrow.id, frame.id], [after.id]]);
});

it("orders marks as Excalidraw does", () => {
  const order = [
    { id: "d" },
    { id: "b", index: "a1" },
    { id: "a", index: "a1" },
    { id: "c", index: "Zz" },
  ];
  expect(order.sort(byIndex).map((e) => e.id)).toEqual(["c", "a", "b", "d"]);
});
