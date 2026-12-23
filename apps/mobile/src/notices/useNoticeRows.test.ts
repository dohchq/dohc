import { expect, it, vi } from "vitest";

vi.mock("react-native-reanimated", () => ({}));
vi.mock("react-native-worklets", () => ({}));
vi.mock("../motion", () => ({}));

import { gapMoves, gapSlides, holdLeaving, NO_GAP, openGap } from "./useNoticeRows";

const rows = (ids: string) => [...ids].map((id) => ({ id }));
const held = (shown: string, next: string, leaving: string) =>
  holdLeaving(rows(shown), rows(next), new Set(leaving))
    .map((row) => row.id)
    .join("");

it("keeps each row still leaving in its place while the store's list moves on", () => {
  expect(held("abcd", "acd", "b")).toBe("abcd");
  // Two swiped one after the other, then the last row of the list.
  expect(held("abcd", "ad", "bc")).toBe("abcd");
  expect(held("abc", "ab", "c")).toBe("abc");
  // The first row, with a new Notice arriving on top meanwhile.
  expect(held("abc", "nbc", "a")).toBe("anbc");
});

it("holds nothing the person didn't dismiss, and shows a row the store kept once", () => {
  expect(held("abcd", "ad", "b")).toBe("abd");
  expect(held("abc", "abc", "b")).toBe("abc");
  expect(held("ab", "", "b")).toBe("b");
});

it("slides each row only by the dismissed rows gone from above it, however many go at once", () => {
  const heights = new Map([
    ["a", 100],
    ["c", 140],
  ]);
  const moves = gapMoves(rows("abcd"), rows("bd"), heights);
  expect(moves).toEqual([-100, -240]);
  const gap = openGap(NO_GAP, moves, 1000);
  expect([-100, -240].map((moved) => gapSlides(gap, moved, 1010))).toEqual([true, true]);
  // A title expanded, a row measured, and a slot handed to a row further down.
  expect([42, -8, 900].map((moved) => gapSlides(gap, moved, 1010))).toEqual([false, false, false]);
  expect(gapSlides(gap, -100, 1400)).toBe(false);
  // A row gone for another reason closes at once, and one below which nothing is left moves nothing.
  expect(gapMoves(rows("abcd"), rows("acd"), heights)).toEqual([]);
  expect(gapMoves(rows("abc"), rows("ab"), heights)).toEqual([]);
});

it("turns a closing gap around for Undo without sliding a title expanded just after", () => {
  const heights = new Map([["b", 140]]);
  const closing = openGap(NO_GAP, gapMoves(rows("abc"), rows("ac"), heights), 1000);
  const back = gapMoves(rows("ac"), rows("abc"), heights);
  expect(back).toEqual([140]);
  // Undone at once, the row under it may have moved any part of the way.
  expect(gapSlides(openGap(closing, back, 1050), 20, 1060)).toBe(true);
  const opening = openGap(closing, back, 1250);
  expect(gapSlides(opening, 130, 1260)).toBe(true);
  expect(gapSlides(opening, 21, 1260)).toBe(false);
});

it("lets the last gap's slide run out while Undo's gap is still open", () => {
  const heights = new Map([
    ["a", 100],
    ["c", 140],
  ]);
  const closing = openGap(NO_GAP, gapMoves(rows("abcd"), rows("bd"), heights), 1000);
  const opening = openGap(closing, gapMoves(rows("bd"), rows("bcd"), heights), 1220);
  // The rows under it, stopped part of the way up, turn around at once.
  expect(gapSlides(opening, 100, 1230)).toBe(true);
  expect(gapSlides(opening, 140, 1230)).toBe(true);
  // A title expanded a moment later, with Undo's own gap still open.
  expect(gapSlides(opening, 21, 1470)).toBe(false);
});
