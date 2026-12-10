import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import { describe, it, expect } from "vitest";
import { codeBlock, codeMarkText, doc, paragraph, randomEdit, seededRandom } from "./testDocs";
import { computeAtomRanges, inlineAtomKey, makeInlineAtomPlugin } from "./inlineAtomPlugin";

const commonmark = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    code_block: { group: "block", content: "text*", code: true },
    text: { group: "inline" },
  },
  marks: {
    inlineCode: {},
    verbatim: { code: true },
  },
});

describe("computeAtomRanges — offsets", () => {
  it("maps atom offsets into absolute doc coordinates", () => {
    // paragraph("abc") is nodeSize 5, so the second paragraph's text node
    // starts at pos 6; the atom sits at text indices 7..17.
    const d = doc(paragraph("abc"), paragraph("Logged {hours: 6} ok"));
    expect(computeAtomRanges(d)).toEqual([{ from: 6 + 7, to: 6 + 17, kind: "value" }]);
  });
});

describe("computeAtomRanges — code is verbatim", () => {
  it("skips text carrying the dohc schema inline-code mark", () => {
    expect(computeAtomRanges(doc(paragraph(codeMarkText("{hours: 6}"))))).toEqual([]);
  });
  it("skips text inside a code_block / codeBlock parent", () => {
    expect(
      computeAtomRanges(
        commonmark.node("doc", null, [
          commonmark.node("code_block", null, commonmark.text("{hours: 6}")),
        ]),
      ),
    ).toEqual([]);
    expect(computeAtomRanges(doc(codeBlock("{hours: 6}")))).toEqual([]);
  });
});

describe("makeInlineAtomPlugin — edits", () => {
  it("matches a full scan after every edit while rescanning only changed blocks", () => {
    const random = seededRandom(2522);
    let state = EditorState.create({
      doc: doc(
        paragraph("Logged {hours: 6} today"),
        paragraph("plain text"),
        codeBlock("{hours: 1}"),
        paragraph("{done: true} and {left: 2}"),
      ),
      plugins: [makeInlineAtomPlugin()],
    });
    for (let step = 0; step < 400; step += 1) {
      state = state.apply(randomEdit(state, random, ["{", "}", "n", ": ", "7", " ", "{x: 1}"]));
      const shown = (inlineAtomKey.getState(state) as DecorationSet)
        .find()
        .map((decoration) => ({ from: decoration.from, to: decoration.to }))
        .sort((a, b) => a.from - b.from);
      expect(shown, `step ${step}`).toEqual(
        computeAtomRanges(state.doc).map(({ from, to }) => ({ from, to })),
      );
    }
  });
});
