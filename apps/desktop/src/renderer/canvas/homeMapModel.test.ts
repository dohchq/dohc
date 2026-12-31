import assert from "node:assert/strict";
import { test } from "vitest";
import {
  acrossCanvases,
  projectWidgets,
  routesFrom,
  routeTo,
  type MapWidget,
} from "./homeMapModel.ts";

const board: MapWidget = {
  title: "Orders",
  card: "a",
  canvas: "Counter",
  reference: "orders",
  sourceId: "orders-list",
  kind: "board",
  bounds: { x: -710, y: -100, width: 748, height: 470 },
  z: 1,
};

test("a trace follows one List across views and counts distinct canvases, never names or Rooms", () => {
  const table: MapWidget = {
    ...board,
    card: "b",
    canvas: "Dispatch",
    kind: "table",
    reference: "merged-orders",
  };
  const routes = acrossCanvases([
    board,
    { ...board, card: "c", kind: "calendar" },
    table,
    { ...table, canvas: "Garden", reference: "another-list", sourceId: "another-list" },
    { ...board, kind: "room", reference: "room", sourceId: undefined },
    { ...table, kind: "room", reference: "room", sourceId: undefined },
    { ...board, kind: "unknown", reference: "missing", sourceId: undefined },
    { ...table, kind: "unknown", reference: "missing", sourceId: undefined },
  ]);
  assert.equal(routes.length, 1);
  assert.deepEqual([...routes[0]!.canvases.keys()], ["Counter", "Dispatch"]);
});

test("a route crosses at the right cards, shortens when a shortcut appears and retires when broken", () => {
  const dispatch: MapWidget = { ...board, canvas: "Dispatch", card: "b", kind: "table" };
  const ink: MapWidget = {
    ...board,
    kind: "file",
    reference: "ink",
    sourceId: "ink-file",
    card: "c",
  };
  const stall = { ...ink, canvas: "Stall", card: "d" };
  const path = (widgets: MapWidget[]) =>
    routeTo(routesFrom("Dispatch", acrossCanvases(widgets)), "Stall");
  const links = [board, dispatch, ink, stall];
  assert.deepEqual(
    path(links)?.map(({ canvas, enter, leave }) => [canvas, enter?.card, leave?.card]),
    [
      ["Dispatch", undefined, "b"],
      ["Counter", "a", "c"],
      ["Stall", "d", undefined],
    ],
  );
  assert.equal(path([...links, { ...ink, canvas: "Dispatch" }])?.length, 2);
  assert.equal(path([board, dispatch, stall]), undefined);
});

test("the map fits off-origin layouts with one scale and keeps the gap and stacking order", () => {
  const room: MapWidget = {
    ...board,
    card: "room",
    kind: "room",
    reference: "room",
    sourceId: undefined,
    bounds: { x: 58, y: -100, width: 434, height: 610 },
    z: 2,
  };
  const { buttons, marks } = projectWidgets([board, room], 320, 152.5);
  assert.equal(marks, "");
  assert.deepEqual(
    buttons.map(({ widget }) => widget.card),
    ["a", "room"],
  );
  assert.deepEqual(buttons[0]!.rect, { x: 9.75, y: 0, width: 187, height: 117.5 });
  assert.deepEqual(buttons[1]!.rect, { x: 201.75, y: 0, width: 108.5, height: 152.5 });
});

test("a tiny search hit stays clickable at the edge of a dense layout", () => {
  const notes = Array.from({ length: 40 }, (_, index) => ({
    ...board,
    card: String(index),
    bounds: { x: (index % 10) * 356, y: Math.floor(index / 10) * 264, width: 336, height: 244 },
  }));
  const { buttons: targets } = projectWidgets(notes, 320, 145);
  assert.equal(targets.length, 40);
  assert.ok(targets.every(({ rect }) => rect.width >= 24 && rect.height >= 24));
  const pile = Array.from({ length: 1000 }, (_, i) => ({
    ...board,
    card: String(i),
    bounds: { ...board.bounds, x: 1_000_000 },
  }));
  const target = { ...board, bounds: { ...board.bounds, x: -1_000_000 } };
  const { buttons, marks } = projectWidgets([target, ...pile], 300, 160, target);
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0]!.widget, target);
  assert.deepEqual(buttons[0]!.rect, { x: 0, y: 68, width: 24, height: 24 });
  assert.equal(marks.split("M").length - 1, 1000);
  assert.deepEqual(projectWidgets([], 300, 160), { buttons: [], marks: "", view: undefined });
});

test("the viewfinder marks the visible part of the current layout and hides at fit", () => {
  const screen = { width: 796, height: 632, camera: { x: 734, y: 172, zoom: 1 } };
  assert.equal(projectWidgets([board], 374, 235, undefined, screen).view, undefined);
  const zoomed = { ...screen, camera: { x: 1444, y: 272, zoom: 2 } };
  assert.deepEqual(projectWidgets([board], 374, 235, undefined, zoomed).view, {
    x: 0,
    y: 0,
    width: 187,
    height: 117.5,
  });
});
