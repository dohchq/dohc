import { describe, expect, it } from "vitest";
import { splitMatchSegments } from "./searchHighlight";

describe("splitMatchSegments", () => {
  it("returns the whole text unmatched for a blank query", () => {
    expect(splitMatchSegments("Trip plan", "")).toEqual([{ text: "Trip plan", match: false }]);
    expect(splitMatchSegments("Trip plan", "   ")).toEqual([{ text: "Trip plan", match: false }]);
  });

  it("matches without regard to case, and keeps the text's own case", () => {
    expect(splitMatchSegments("Lisbon trip", "  LISBON ")).toEqual([
      { text: "Lisbon", match: true },
      { text: " trip", match: false },
    ]);
  });

  it("marks every match, of every word in the query", () => {
    expect(splitMatchSegments("plan the plan in Alfama", "plan alfama")).toEqual([
      { text: "plan", match: true },
      { text: " the ", match: false },
      { text: "plan", match: true },
      { text: " in ", match: false },
      { text: "Alfama", match: true },
    ]);
  });

  it("prefers the longer word where one starts another", () => {
    expect(splitMatchSegments("planning", "plan planning")).toEqual([
      { text: "planning", match: true },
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

  it("leaves text that does not match whole", () => {
    expect(splitMatchSegments("Packing list", "museum")).toEqual([
      { text: "Packing list", match: false },
    ]);
  });
});
