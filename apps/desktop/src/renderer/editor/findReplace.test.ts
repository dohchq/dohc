// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { EditorState } from "@tiptap/pm/state";
import { doc, hardBreak, paragraph, schema } from "./testDocs";
import { buildReplaceAllTransaction, computeMatches } from "./findReplace";

// Real ProseMirror documents built through the shared dohc schema
// (testDocs.ts). A single paragraph's text starts at pos 1, matching the
// hand-computed positions below.

describe("computeMatches", () => {
  it("does not merge across a block boundary or a non-text gap", () => {
    // "end" at 1..4 in the first paragraph (nodeSize 5); "start" resumes at
    // 6 in the second — not contiguous.
    const d = doc(paragraph("end"), paragraph("start"));
    expect(computeMatches(d, "endstart", false)).toEqual([]);
    expect(computeMatches(d, "end", false)).toEqual([{ from: 1, to: 4 }]);
    expect(computeMatches(d, "start", false)).toEqual([{ from: 6, to: 11 }]);

    const withBreak = doc(paragraph("end", hardBreak(), "start"));
    expect(computeMatches(withBreak, "endstart", false)).toEqual([]);
  });
});

describe("buildReplaceActiveTransaction / buildReplaceAllTransaction", () => {
  function stateFor(text: string): EditorState {
    return EditorState.create({ schema, doc: doc(paragraph(text)) });
  }

  it("replace-all replaces every match and reports the count", () => {
    const text = "the cat sat on the mat";
    const state = stateFor(text);
    const matches = computeMatches(state.doc, "the", true);
    expect(matches).toHaveLength(2);

    const { tr, count } = buildReplaceAllTransaction(state, { matches, replacement: "a" });
    expect(count).toBe(2);
    const next = state.apply(tr);
    expect(next.doc.textContent).toBe("a cat sat on a mat");
  });
});
