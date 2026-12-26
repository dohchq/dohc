// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { EditorState } from "@tiptap/pm/state";
import { doc, paragraph, schema } from "./testDocs";
import { buildReplaceAllTransaction, computeMatches } from "./findReplace";

describe("buildReplaceAllTransaction", () => {
  function stateFor(text: string): EditorState {
    return EditorState.create({ schema, doc: doc(paragraph(text)) });
  }

  it("replaces every match in reverse order without changing the match list", () => {
    const text = "the cat sat on the mat";
    const state = stateFor(text);
    const matches = computeMatches(state.doc, "the", true);
    expect(matches).toHaveLength(2);

    const tr = buildReplaceAllTransaction(state, { matches, replacement: "a" });
    expect(tr.steps).toHaveLength(2);
    expect(matches.map(({ from }) => from)).toEqual([1, 16]);
    const next = state.apply(tr);
    expect(next.doc.textContent).toBe("a cat sat on a mat");
  });
});
