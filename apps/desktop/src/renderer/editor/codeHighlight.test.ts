import { describe, expect, it } from "vitest";
import { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { type DecorationSet } from "@tiptap/pm/view";
import { getDohcProseMirrorSchema } from "@dohc/ydoc-projection";
import { codeBlock, doc, paragraph, randomEdit, seededRandom } from "./testDocs";
import {
  codeHighlightKey,
  computeCodeHighlightRanges,
  highlightSpans,
  makeCodeHighlightPlugin,
} from "./codeHighlight";

// --- pure `highlightSpans` (no ProseMirror/jsdom involved) ---

describe("highlightSpans", () => {
  it("tokenizes a TypeScript snippet into keyword and string spans", () => {
    const spans = highlightSpans("typescript", 'const greeting = "hi";');
    const classNames = spans.map((s) => s.className);
    expect(classNames).toContain("hljs-keyword");
    expect(classNames).toContain("hljs-string");

    const keyword = spans.find((s) => s.className === "hljs-keyword")!;
    expect('const greeting = "hi";'.slice(keyword.start, keyword.end)).toBe("const");

    const string = spans.find((s) => s.className === "hljs-string")!;
    expect('const greeting = "hi";'.slice(string.start, string.end)).toBe('"hi"');
  });

  it("maps tsx/jsx onto the typescript/javascript grammars", () => {
    const tsx = highlightSpans("tsx", "const x = 1;");
    const jsx = highlightSpans("jsx", "const x = 1;");
    expect(tsx.map((s) => s.className)).toContain("hljs-keyword");
    expect(jsx.map((s) => s.className)).toContain("hljs-keyword");
  });
});

describe("computeCodeHighlightRanges", () => {
  it("skips blocks over the 20k-char guard", () => {
    const hugeText = `const x = 1; ${"a".repeat(20_000)}`;
    expect(hugeText.length).toBeGreaterThan(20_000);
    const d = doc(codeBlock(hugeText, "typescript"));
    expect(computeCodeHighlightRanges(d, new WeakMap())).toEqual([]);
  });
});

function stateWithCodeBlock(language: string, text: string): EditorState {
  const schema = getDohcProseMirrorSchema();
  const doc = PMNode.fromJSON(schema, {
    type: "doc",
    content: [
      {
        type: "codeBlock",
        attrs: { language },
        content: text.length > 0 ? [{ type: "text", text }] : [],
      },
    ],
  });
  return EditorState.create({ doc, plugins: [makeCodeHighlightPlugin()] });
}

// `Decoration.inline(from, to, attrs)` renders `attrs` straight into the DOM
// but does not expose it back through the public `.spec` getter (`.spec` is
// a separate, unset 4th constructor argument) — so decoration content isn't
// introspectable from outside ProseMirror/view internals. `highlightSpans`
// already covers class-name correctness (above); these plugin-level checks
// instead confirm *presence* of decorations at the doc-coordinate ranges
// `highlightSpans` says should be highlighted, i.e. that the real plugin
// wiring (schema, node walk, blockStart math, caching) matches the pure
// range math.
function decorationCount(state: EditorState, from = 0, to = state.doc.content.size): number {
  const decorations = codeHighlightKey.getState(state) as DecorationSet;
  return decorations.find(from, to).length;
}

describe("makeCodeHighlightPlugin", () => {
  const TEXT = 'const greeting = "hi";';
  // blockPos 0 -> blockStart = 1 (content starts right after the node's own
  // open token), matching computeCodeHighlightRanges' `pos + 1` convention.
  const BLOCK_START = 1;
  const expectedSpans = highlightSpans("typescript", TEXT);

  it("decorates a typescript code block with keyword/string spans", () => {
    const state = stateWithCodeBlock("typescript", TEXT);
    expect(expectedSpans.map((s) => s.className)).toEqual(
      expect.arrayContaining(["hljs-keyword", "hljs-string"]),
    );
    for (const span of expectedSpans) {
      expect(
        decorationCount(state, BLOCK_START + span.start, BLOCK_START + span.end),
      ).toBeGreaterThan(0);
    }
  });

  it("updates decorations when the language attribute changes via setNodeMarkup", () => {
    const state = stateWithCodeBlock("typescript", TEXT);
    expect(decorationCount(state)).toBeGreaterThan(0);

    // Same transaction shape as codeBlockChrome.tsx's language <select> commit().
    const blockPos = 0;
    const current = state.doc.nodeAt(blockPos)!;
    const tr = state.tr.setNodeMarkup(blockPos, undefined, {
      ...current.attrs,
      language: "",
    });
    const nextState = state.apply(tr);

    expect(decorationCount(nextState)).toBe(0);
  });
});

describe("makeCodeHighlightPlugin — edits", () => {
  const byPosition = (a: { from: number; to: number }, b: { from: number; to: number }) =>
    a.from - b.from || a.to - b.to;

  it("matches a full highlight after every edit", () => {
    const random = seededRandom(2260);
    let state = EditorState.create({
      doc: doc(
        codeBlock('const x = "a";', "typescript"),
        paragraph("plain text"),
        codeBlock("def f(): return 1", "python"),
        codeBlock("no language"),
        paragraph("const not code"),
      ),
      plugins: [makeCodeHighlightPlugin()],
    });
    for (let step = 0; step < 400; step += 1) {
      state = state.apply(
        randomEdit(state, random, ["const ", '"', "1", " ", "# c", "return ", "\n"]),
      );
      const shown = (codeHighlightKey.getState(state) as DecorationSet)
        .find()
        .map(({ from, to }) => ({ from, to }))
        .sort(byPosition);
      expect(shown, `step ${step}`).toEqual(
        computeCodeHighlightRanges(state.doc, new WeakMap())
          .map(({ from, to }) => ({ from, to }))
          .sort(byPosition),
      );
    }
  });
});
