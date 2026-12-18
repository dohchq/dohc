import { describe, expect, it } from "vitest";
import { findQuote, quotedCommentBody, withoutMarkdownMarks } from "./commentAnchors";
import { doc, paragraph } from "./testDocs";

describe("findQuote", () => {
  it("finds nothing for a passage the document no longer has", () => {
    const d = doc(paragraph("Ship on Monday"));
    expect(findQuote(d, "Ship on Friday")).toBeNull();
    expect(findQuote(d, "   ")).toBeNull();
  });

  it("finds a passage an agent quoted from the Markdown, marks and all", () => {
    const d = doc(paragraph("Friday 14"), paragraph("Fushimi Inari at dawn, then tea"));
    for (const quote of [
      "## Friday 14",
      "- Fushimi Inari at **dawn**",
      "[Fushimi Inari](https://example.com) at dawn",
      "`Fushimi` Inari",
      // The engine joins a quote's lines, so later lines' marks sit mid-line.
      "## Friday 14 - Fushimi Inari at **dawn**",
    ])
      expect(findQuote(d, quote), quote).not.toBeNull();
    expect(findQuote(d, "## Friday 15")).toBeNull();
  });

  it("keeps a sentence's own numbers, signs and underscores", () => {
    for (const words of [
      "We moved in 2024. Then it rained.",
      "Budget: 3 * 4 = 12",
      "if a > b then",
      "Leave at 5 - or 6",
      "Use the _id field",
    ])
      expect(withoutMarkdownMarks(words)).toBe(words);
    expect(withoutMarkdownMarks("- [ ] Book the _early_ train")).toBe("Book the early train");
  });
});

describe("quotedCommentBody", () => {
  it("escapes the quote's punctuation, so it reads as text and names no one", () => {
    expect(quotedCommentBody("Ship *the* plan, @ada", "Why?")).toBe(
      "> Ship \\*the\\* plan\\, \\@ada\n\nWhy?",
    );
  });
});
