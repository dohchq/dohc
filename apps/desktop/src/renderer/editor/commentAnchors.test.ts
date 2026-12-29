import { describe, expect, it } from "vitest";
import { findQuote, quotedCommentBody, quoteForSelection } from "./commentAnchors";
import { doc, paragraph, schema } from "./testDocs";

describe("findQuote", () => {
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
});

describe("comment ranges", () => {
  it("keeps UTF-16 positions across marks and collapsed whitespace", () => {
    const bold = schema.text("\n  ca", [schema.mark("bold")]);
    const d = doc(paragraph(" \t🌿\u00a0", bold, "fe\u0301  \t終"));
    expect(findQuote(d, "🌿 cafe\u0301 終")).toEqual({ from: 3, to: 18 });
    expect(quoteForSelection(d, 7, 16)).toEqual({ quote: "cafe\u0301", from: 9, to: 14 });
    expect(quoteForSelection(d, 14, 17)).toBeNull();
    expect(findQuote(d, "終")).toEqual({ from: 17, to: 18 });
  });

  it("matches across breaks and paragraphs but stops widening at their edges", () => {
    const d = doc(paragraph("go", schema.node("hardBreak"), "go"), paragraph("go now"));
    expect(findQuote(d, "go go go")).toEqual({ from: 1, to: 10 });
    expect(quoteForSelection(d, 4, 6)).toEqual({ quote: "go", from: 4, to: 6 });
    expect(quoteForSelection(d, 8, 10)).toEqual({ quote: "go now", from: 8, to: 14 });
    expect(quoteForSelection(d, 6, 8)).toBeNull();
  });

  it("leaves a repeated sentence unplaced instead of pointing to the first paragraph", () => {
    const sentence = "Wait for approval.";
    const d = doc(paragraph(sentence), paragraph(sentence));
    const from = d.child(0).nodeSize + 1;
    const to = from + sentence.length;
    const selected = quoteForSelection(d, from, to);
    expect(selected).toEqual({ quote: sentence, from, to });
    expect(findQuote(d, selected!.quote)).toBeNull();
    expect(findQuote(d, "**Wait for approval.**")).toBeNull();
    const marked = doc(paragraph("**Wait** and **Wait**"), paragraph("Wait here"));
    expect(findQuote(marked, "**Wait**")).toBeNull();
  });

  it("widens even when the other occurrence overlaps the selection", () => {
    const d = doc(paragraph("aaaa"));
    expect(quoteForSelection(d, 1, 4)).toEqual({ quote: "aaaa", from: 1, to: 5 });
  });
});

describe("quotedCommentBody", () => {
  it("escapes the quote's punctuation, so it reads as text and names no one", () => {
    expect(quotedCommentBody("Ship *the* plan, @ada", "Why?")).toBe(
      "> Ship \\*the\\* plan\\, \\@ada\n\nWhy?",
    );
  });
});
