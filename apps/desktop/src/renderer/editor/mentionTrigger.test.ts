import { describe, it, expect } from "vitest";
import { detectMentionAutocomplete } from "./mentionTrigger";
import { codeBlock, doc, paragraph } from "./testDocs";

// @-mention trigger tests over real ProseMirror documents (testDocs.ts).
// Cursor position convention (matches wikilinkPlugin.test.ts): a block's
// text starts at pos 1, so `1 + text.length` puts the cursor right after
// the full text (i.e. the whole string is "typed so far").

describe("detectMentionAutocomplete — @mention picker trigger", () => {
  it('opens right after typing "@" at the start of a block', () => {
    expect(detectMentionAutocomplete(doc(paragraph("@x")), 3)).toEqual({
      active: true,
      from: 1,
      query: "x",
    });
  });

  it("does not open mid-word (e.g. an email address)", () => {
    expect(detectMentionAutocomplete(doc(paragraph("user@example")), 13)).toEqual({
      active: false,
    });
  });

  it("does not open inside fenced code blocks", () => {
    expect(detectMentionAutocomplete(doc(codeBlock("@nope")), 6)).toEqual({
      active: false,
    });
  });
});
