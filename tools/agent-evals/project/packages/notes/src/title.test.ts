import { describe, expect, it } from "vitest";
import { noteTitle } from "./title";

describe("noteTitle", () => {
  it("uses the first heading", () => {
    expect(noteTitle("# Shopping list\n\nMilk")).toBe("Shopping list");
  });
  it("falls back to Untitled", () => {
    expect(noteTitle("\n\n")).toBe("Untitled");
  });
  it("shortens a long title", () => {
    expect(noteTitle("a".repeat(80))).toHaveLength(60);
  });
});
