import { expect, it } from "vitest";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import { ArrowEnds, canvasMark, concealed, followWidgets } from "./drawingScene";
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

it("keeps an agent's suggestions and web frames out of the editor", () => {
  const suggested = mark("text", {
    customData: { dohc: { version: 1, folder, suggestion: "reply" } },
  });
  expect(concealed(suggested, folder)).toBe(true);
  expect(concealed(suggested, "Other")).toBe(false);
  expect(concealed(mark("iframe"), folder)).toBe(true);
  expect(concealed(mark("rectangle"), folder)).toBe(false);
});
