import { describe, expect, it } from "vitest";
import { findQuote, quoteForSelection, quotedCommentBody } from "./commentAnchors";
import { boldText, doc, paragraph } from "./testDocs";

const textAt = (d: ReturnType<typeof doc>, range: { from: number; to: number } | null) =>
  range ? d.textBetween(range.from, range.to, " ", " ").replace(/\s+/g, " ") : null;

describe("findQuote", () => {
  it("finds a passage across marks and returns its document range", () => {
    const d = doc(paragraph("Ship the ", boldText("launch"), " plan on Monday"));
    const range = findQuote(d, "the launch plan");
    expect(range).toEqual({ from: 6, to: 21 });
    expect(textAt(d, range)).toBe("the launch plan");
  });

  it("finds nothing for a passage the document no longer has", () => {
    const d = doc(paragraph("Ship on Monday"));
    expect(findQuote(d, "Ship on Friday")).toBeNull();
    expect(findQuote(d, "   ")).toBeNull();
  });
});

describe("quoteForSelection", () => {
  it("widens a repeated word until the quote reads once, and the quote finds that passage", () => {
    const d = doc(paragraph("the plan is late"), paragraph("but the plan is good"));
    const from = 19 + "but the ".length;
    const picked = quoteForSelection(d, from, from + 4)!;
    expect(picked.quote).toBe("but the plan is good");
    expect(findQuote(d, picked.quote)).toEqual({ from: picked.from, to: picked.to });
    expect(textAt(d, picked)).toBe("but the plan is good");
  });

  it("trims whitespace at the selection's edges and refuses a selection with no text", () => {
    const d = doc(paragraph("alpha beta"), paragraph("gamma"));
    expect(quoteForSelection(d, 6, 11)?.quote).toBe("beta");
    expect(quoteForSelection(d, 6, 7)).toBeNull();
  });
});

describe("quotedCommentBody", () => {
  it("escapes the quote's punctuation, so it reads as text and names no one", () => {
    expect(quotedCommentBody("Ship *the* plan, @ada", "Why?")).toBe(
      "> Ship \\*the\\* plan\\, \\@ada\n\nWhy?",
    );
  });
});
