import { expect, it } from "vitest";
import { countWords } from "./words";

it("counts words", () => {
  expect(countWords("one two three")).toBe(3);
});
