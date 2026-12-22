import { expect, it } from "vitest";
import { snapTo } from "./stageGeometry";

const card = { x: 0, y: 0, width: 400, height: 300 };
const neighbor = { x: 600, y: 10, width: 300, height: 500 };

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

it("takes the nearest line, then the closer card, whatever order the cards come in", () => {
  const near = { ...neighbor, x: 100, y: 340, width: 900 };
  const far = { ...neighbor, x: 108, y: 2000, width: 900 };
  for (const cards of [
    [near, far],
    [far, near],
  ]) {
    expect(snapTo(card, undefined, 103, 0, cards, 8).bounds.x).toBe(100);
    expect(snapTo(card, undefined, 106, 0, cards, 8).bounds.x).toBe(108);
    expect(snapTo(card, undefined, 104, 0, cards, 8).bounds.x).toBe(100);
  }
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

it("keeps the size limits over a snap and shows no guide for a line it cannot reach", () => {
  const narrow = { ...card, width: 260 };
  const inside = { x: 0, y: 400, width: 230, height: 200 };
  expect(snapTo(narrow, "e", -28, 0, [inside], 8)).toEqual({
    bounds: { ...narrow, width: 240 },
    guides: [],
  });
});
