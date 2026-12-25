import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { readBodySequence } from "./bodySequenceYjs.js";
import { documentEditUpdate } from "./document-edit.js";
import { getDohcProseMirrorSchema, markdownToYDoc, yDocToMarkdown } from "./import-export.js";

const schema = getDohcProseMirrorSchema();

const typedNote = (
  JSON.parse(readFileSync(new URL("./fixtures/body-sequence.json", import.meta.url), "utf8")) as {
    name: string;
    markdown?: string;
  }[]
).find((fixture) => fixture.name === "punctuation typed as text, beside every escape")!.markdown!;

/** Each text block's text, with literal punctuation in brackets and inline items by name. */
function reread(markdown: string) {
  const doc = markdownToYDoc(markdown, { literalPunctuation: true });
  try {
    const lines: string[] = [];
    readBodySequence(schema, doc).descendants((node) => {
      if (!node.isTextblock) return true;
      let line = "";
      node.forEach((child) => {
        const literal = child.marks.some((mark) => mark.type.name === "literalPunctuation");
        line += !child.isText ? `<${child.type.name}>` : literal ? `[${child.text}]` : child.text;
      });
      lines.push(line);
      return false;
    });
    return { lines, markdown: yDocToMarkdown(doc) };
  } finally {
    doc.destroy();
  }
}

describe("literal punctuation", () => {
  it("reads back as typed from the spellings the writer gives it, and writes the same file twice", () => {
    const first = reread(typedNote);
    expect(first.lines).toEqual([
      "[*]a b[*]",
      "[_]a b[_]",
      "a[\\*]b[*]",
      // Harmless punctuation is written as typed and reloads without its mark.
      "foo_bar C:\\Users 2*3",
      // Block-start escapes keep their escaped-punctuation atoms.
      "<escapedPunctuation> a",
      "<escapedPunctuation>``",
      "<escapedPunctuation> x",
      "a [`] b x and a [\\]x",
      "[ref]: https://example.com/a_b",
      "a[\\]\nb, a[\\]\\b [\\\\]* c",
      "a\\<hardBreak>b <b>*x*</b> <mathInline>",
      "x [*]y[*] z [*]in[*] bold a_b",
      "[*]a[*]",
      "h",
      "[*]a b[*] [`]c`",
      "x ` [`]y [`]",
      "a !*_ [*] _",
      "stray: ab*[*]xx",
    ]);
    expect(first.markdown).toBe(typedNote);
    expect(reread(first.markdown)).toEqual(first);
  });
});

describe("a Markdown edit beside literal punctuation", () => {
  it("replaces only the text asked for and keeps the punctuation typed as text", () => {
    const doc = markdownToYDoc("foo&#95;bar &#42;then&#42; old\n", { literalPunctuation: true });
    const update = documentEditUpdate(
      Y.encodeStateAsUpdate(doc),
      { find: "old", replacement: "new *x*" },
      { keepBlocks: true },
    )!;
    Y.applyUpdate(doc, update);
    const shown: string[] = [];
    readBodySequence(schema, doc).descendants((node) => {
      if (node.isText)
        shown.push(node.marks.map((mark) => mark.type.name).join("+") + ":" + node.text);
    });
    expect(shown).toEqual([
      ":foo",
      "literalPunctuation:_",
      ":bar ",
      "literalPunctuation:*",
      ":then",
      "literalPunctuation:*",
      ": new ",
      "italic:x",
    ]);
    expect(yDocToMarkdown(doc)).toBe("foo_bar &#42;then&#42; new *x*\n");
    doc.destroy();
  });

  it("replaces text beside a doubled slash under either reading, and writes the slash asked for", () => {
    for (const [markdown, find, replacement] of [
      ["a\\\\! old\n", "old", "new"],
      ["a\\\\b old\n", "old", "new"],
      ["a\\\\! old\n", "a\\\\! old", "a\\\\b new"],
      // An edit that starts right after the slash.
      ["a\\\\! old\n", "!", "?"],
      ["a\\\\! old\n", "! old", "? new"],
      [
        "x\\\\![a](https://a.example/i.png) z\n",
        "![a](https://a.example/i.png)",
        "![b](https://a.example/i.png)",
      ],
      // Code writes each slash as it is.
      ["`a\\\\b`\n", "\\\\", "x"],
      ['```js\nconst s = "\\\\n";\n```\n', '"\\\\', '"/'],
      ["> ```\n> a\\\\b\n> ```\n", "\\\\", "x"],
    ])
      for (const literalPunctuation of [false, true]) {
        const doc = markdownToYDoc(markdown!, { literalPunctuation });
        const update = documentEditUpdate(
          Y.encodeStateAsUpdate(doc),
          { find: find!, replacement: replacement! },
          { keepBlocks: true },
        );
        expect(update).toBeDefined();
        Y.applyUpdate(doc, update!);
        expect(yDocToMarkdown(doc)).toBe(markdown!.replace(find!, replacement!));
        doc.destroy();
      }
  });
});
