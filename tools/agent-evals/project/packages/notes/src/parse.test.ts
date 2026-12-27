import { expect, it } from "vitest";
import { parseNote } from "./parse";

it("reads tags once each", () => {
  expect(parseNote("# Trip\n\nPack #travel and #todo, then #travel").tags).toEqual([
    "travel",
    "todo",
  ]);
});
