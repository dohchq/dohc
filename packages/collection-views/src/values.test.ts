import { describe, expect, it } from "vitest";
import { groupedNumber, optionColor } from "./values";

describe("optionColor", () => {
  it("uses the chosen color, and an own key only", () => {
    const field = {
      name: "s",
      type: "select" as const,
      options: ["a", "constructor"],
      colors: { a: "rose" as const },
    };
    expect(optionColor(field, "a")).toBe("rose");
    expect(optionColor(field, "constructor")).not.toBe(undefined);
    expect(typeof optionColor(field, "constructor")).toBe("string");
  });
});

describe("groupedNumber", () => {
  it("keeps a number too small to group exactly as written", () => {
    expect(groupedNumber(1e-21)).toBe("1e-21");
    expect(groupedNumber(-1.5e-7)).toBe("-1.5e-7");
  });
});
