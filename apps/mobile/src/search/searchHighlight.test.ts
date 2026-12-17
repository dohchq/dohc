import { describe, expect, it } from "vitest";
import { splitMatchSegments } from "./searchHighlight";

describe("splitMatchSegments", () => {
  it("matches without regard to case, and keeps the text's own case", () => {
    expect(splitMatchSegments("Lisbon trip", "  LISBON ")).toEqual([
      { text: "Lisbon", match: true },
      { text: " trip", match: false },
    ]);
  });

  it("treats regular expression characters literally", () => {
    expect(splitMatchSegments("Costs (USD) $1.50 a+b", "(usd) $1.50 a+b")).toEqual([
      { text: "Costs ", match: false },
      { text: "(USD)", match: true },
      { text: " ", match: false },
      { text: "$1.50", match: true },
      { text: " ", match: false },
      { text: "a+b", match: true },
    ]);
    expect(splitMatchSegments("a.b", ".*")).toEqual([{ text: "a.b", match: false }]);
  });
});
