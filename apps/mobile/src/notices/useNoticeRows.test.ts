import { expect, it, vi } from "vitest";

vi.mock("react-native-reanimated", () => ({}));
vi.mock("react-native-worklets", () => ({}));
vi.mock("../motion", () => ({}));

import { holdLeaving } from "./useNoticeRows";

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
