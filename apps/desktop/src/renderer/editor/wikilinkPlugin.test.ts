import { EditorState } from "@tiptap/pm/state";
import { describe, it, expect } from "vitest";
import {
  computeWikilinkRanges,
  detectAutocomplete,
  makeWikilinkPlugin,
  wikilinkPluginKey,
} from "./wikilinkPlugin";
import { codeBlock, codeMarkText, doc, paragraph, randomEdit, seededRandom } from "./testDocs";

// Wikilink decoration regex tests over real ProseMirror documents
// (testDocs.ts). A single paragraph's text starts at pos 1, so the
// hand-computed positions below match the doc-root-offset convention.

describe("computeWikilinkRanges — wikilink decoration scanner", () => {
  it("finds bare [[path]] in plain text", () => {
    const r = computeWikilinkRanges(doc(paragraph("see [[playground/a]] here")));
    expect(r).toHaveLength(1);
    expect(r[0]?.target).toBe("playground/a");
  });

  it("strips the .md suffix from the resolved target", () => {
    const r = computeWikilinkRanges(doc(paragraph("[[notes/a.md]]")));
    expect(r[0]?.target).toBe("notes/a");
  });

  it("skips text inside inline-code marks", () => {
    expect(computeWikilinkRanges(doc(paragraph(codeMarkText("[[no]]"))))).toHaveLength(0);
  });
});

describe("detectAutocomplete — wikilink picker trigger", () => {
  it("does not open inside fenced code blocks", () => {
    expect(detectAutocomplete(doc(codeBlock("[[nope")), 7)).toEqual({
      active: false,
    });
  });
});

describe("makeWikilinkPlugin — edits", () => {
  it("keeps the same ranges as a full scan after every edit", () => {
    const random = seededRandom(2522);
    let state = EditorState.create({
      doc: doc(
        paragraph("see [[notes/a]] and [[b.md]]"),
        paragraph("plain text"),
        codeBlock("[[not/a/link]]"),
        paragraph("\\[\\[escaped]] then [[c]]"),
      ),
      plugins: [
        makeWikilinkPlugin(
          () => new Map(),
          () => {},
        ),
      ],
    });
    for (let step = 0; step < 400; step += 1) {
      state = state.apply(randomEdit(state, random, ["[[", "]]", "p", "/", " ", "[[d]]", ".md"]));
      expect(wikilinkPluginKey.getState(state)?.ranges, `step ${step}`).toEqual(
        computeWikilinkRanges(state.doc),
      );
    }
  });
});
