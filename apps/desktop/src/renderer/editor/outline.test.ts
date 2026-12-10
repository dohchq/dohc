import { EditorState } from "@tiptap/pm/state";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { describe, expect, it, vi } from "vitest";
import {
  extractOutline,
  resolveActiveHeadingIndex,
  updateOutline,
  type OutlineHeading,
} from "./outline";
import { doc, heading, paragraph, randomEdit, schema, seededRandom } from "./testDocs";

// Extraction over real ProseMirror documents (testDocs.ts). Positions are
// hand-computed from node sizes: a textblock's nodeSize is text length + 2,
// and the first top-level block starts at pos 0.

describe("extractOutline", () => {
  it("extracts headings with level, text, and pos in document order", () => {
    // "Title" (nodeSize 7) → paragraph "intro copy" at 7 (nodeSize 12) →
    // "Section A" at 19 (nodeSize 11) → "Subsection" at 30.
    const d = doc(
      heading(1, "Title"),
      paragraph("intro copy"),
      heading(2, "Section A"),
      heading(3, "Subsection"),
    );

    expect(extractOutline(d)).toEqual([
      { level: 1, text: "Title", pos: 0 },
      { level: 2, text: "Section A", pos: 19 },
      { level: 3, text: "Subsection", pos: 30 },
    ]);
  });

  it("finds a heading nested in a container block", () => {
    // blockquote at 0 opens; its heading starts at 1.
    const d = doc(schema.node("blockquote", null, [heading(2, "Quoted")]));
    expect(extractOutline(d)).toEqual([{ level: 2, text: "Quoted", pos: 1 }]);
  });
});

describe("resolveActiveHeadingIndex", () => {
  const headings = [0, 200, 500, 900].map((pos) => ({ pos }));

  it("picks the last heading at or before the reading position", () => {
    expect(resolveActiveHeadingIndex(headings, 250)).toBe(1);
    expect(resolveActiveHeadingIndex(headings, 899)).toBe(2);
    expect(resolveActiveHeadingIndex(headings, 900)).toBe(3);
    expect(resolveActiveHeadingIndex(headings, 5000)).toBe(3);
  });
});

describe("updateOutline", () => {
  const quote = (...blocks: ProseMirrorNode[]) => schema.node("blockquote", null, blocks);

  it("matches a full read after every edit", () => {
    const random = seededRandom(2260);
    let state = EditorState.create({
      doc: doc(
        heading(1, "Title"),
        paragraph("intro copy"),
        quote(heading(2, "Quoted"), paragraph("inside")),
        heading(2, "Section"),
        paragraph("body"),
        heading(3, "Sub"),
      ),
    });
    let outline: readonly OutlineHeading[] = extractOutline(state.doc);
    for (let step = 0; step < 400; step += 1) {
      const next = state.apply(randomEdit(state, random, ["Head", " ", "x", "\n"]));
      outline = updateOutline(outline, state.doc, next.doc);
      state = next;
      expect(outline, `step ${step}`).toEqual(extractOutline(state.doc));
    }
  });

  it("reads only the edited heading when typing in a note with 2,000 headings", () => {
    const before = doc(
      ...Array.from({ length: 2000 }, (_, index) => heading(2, `Section ${index}`)),
    );
    const outline = extractOutline(before);
    const state = EditorState.create({ doc: before });
    const middle = outline[1000]!.pos + 2;
    const after = state.apply(state.tr.insertText("x", middle)).doc;

    const reads = vi.spyOn(ProseMirrorNode.prototype, "textContent", "get");
    try {
      const next = updateOutline(outline, before, after);
      expect(reads.mock.calls.length).toBeLessThan(5);
      expect(next[1000]!.text).toBe("Sxection 1000");
      expect(next).toEqual(extractOutline(after));
    } finally {
      reads.mockRestore();
    }
  });
});
