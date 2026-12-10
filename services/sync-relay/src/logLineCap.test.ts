import { expect, it } from "vitest";
import { createLogLineCap } from "./logLineCap";

it("logs a key once a window and counts what it held back in the next line", () => {
  const cap = createLogLineCap(1000, 4);
  expect(cap("a", 0)).toBe(0);
  expect([cap("a", 1), cap("a", 999)]).toEqual([undefined, undefined]);
  expect(cap("a", 1000)).toBe(2);
  expect(cap("a", 1999)).toBeUndefined();
  expect(cap("a", 2000)).toBe(1);
  expect(cap("a", 3000)).toBe(0);
});
