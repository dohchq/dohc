import { expect, it } from "vitest";
import { enclosingBounds, snapTo, tidySome } from "./stageGeometry";

const card = { x: 0, y: 0, width: 400, height: 300 };
const neighbor = { x: 600, y: 10, width: 300, height: 500 };

it("keeps the top left of a group when tidying widgets on both sides of the origin", () => {
  const cards = [
    { id: "a", bounds: { ...card, x: -500, y: 400 } },
    { id: "b", bounds: { ...neighbor, y: -200 } },
  ];
  const picked = new Set(["a", "b"]);
  const bounds = cards.map((c) => c.bounds);
  expect(enclosingBounds(bounds)).toEqual({ x: -500, y: -200, width: 1400, height: 900 });
  const tidied = tidySome(cards, picked, { width: 1000, height: 900 });
  expect(tidied.map((c) => c.bounds)).toEqual([
    { ...card, x: -500, y: -200 },
    { ...neighbor, x: -80, y: -200 },
  ]);
});

it("pulls a moved card to a neighbor's edge or one gap beside it, each axis on its own", () => {
  expect(snapTo(card, undefined, 175, 4, [neighbor], 8)).toEqual({
    bounds: { ...card, x: 180, y: 10 },
    guides: [
      { axis: "x", at: 580, from: 10, to: 510 },
      { axis: "y", at: 10, from: 180, to: 900 },
    ],
  });
  expect(snapTo(card, undefined, 171, -100, [neighbor], 8)).toEqual({
    bounds: { ...card, x: 171, y: -100 },
    guides: [],
  });
  // Below the neighbor, but too far down to sit one gap beside it.
  const below = { ...card, y: 900 };
  expect(snapTo(below, undefined, 175, 0, [neighbor], 8).bounds.x).toBe(175);
  expect(snapTo(below, undefined, 596, 0, [neighbor], 8).bounds.x).toBe(600);
});

it("snaps only the edge being resized and keeps the opposite one", () => {
  expect(snapTo(card, "e", 177, 0, [neighbor], 8).bounds).toEqual({ ...card, width: 580 });
  const west = { ...card, x: 1000 };
  expect(snapTo(west, "w", -83, 0, [neighbor], 8).bounds).toEqual({
    ...west,
    x: 920,
    width: 480,
  });
  expect(snapTo(card, "s", 177, 205, [neighbor], 8).bounds).toEqual({ ...card, height: 510 });
});
