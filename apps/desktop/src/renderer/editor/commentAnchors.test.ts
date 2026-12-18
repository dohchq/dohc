import { describe, expect, it } from "vitest";
import { findQuote, quotedCommentBody } from "./commentAnchors";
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
    ])
      expect(findQuote(d, quote), quote).not.toBeNull();
    expect(findQuote(d, "## Friday 15")).toBeNull();
  });
});

describe("quotedCommentBody", () => {
  it("escapes the quote's punctuation, so it reads as text and names no one", () => {
    expect(quotedCommentBody("Ship *the* plan, @ada", "Why?")).toBe(
      "> Ship \\*the\\* plan\\, \\@ada\n\nWhy?",
    );
  });
});
