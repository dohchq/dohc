import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { resolveMarkdownSource } from "./artifact-markdown.js";
import { bodySequenceEngineNodes } from "./bodySequenceIntake.js";
import { newBodyWeight } from "./bodySequenceWriter.js";
import { readBodySequence } from "./bodySequenceYjs.js";
import { documentEditUpdate } from "./document-edit.js";
import {
  getDohcProseMirrorSchema,
  markdownToYDoc,
  NoteDoesNotFitError,
  yDocToMarkdown,
} from "./import-export.js";
import { liveNoteWeight } from "./liveValidationPolicy.js";
import { checkMarkdownWitness } from "./lossy-markdown.js";

const schema = getDohcProseMirrorSchema();
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

const typedNote = (
  JSON.parse(readFileSync(new URL("./fixtures/body-sequence.json", import.meta.url), "utf8")) as {
    name: string;
    markdown?: string;
  }[]
).find((fixture) => fixture.name === "punctuation typed as text, beside every escape")!.markdown!;

/** Each text block's text, with literal punctuation in brackets and inline items by name. */
function reread(markdown: string, literalPunctuation = true) {
  const doc = markdownToYDoc(markdown, { literalPunctuation });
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
      "stray: ab*[*]xx",
    ]);
    expect(first.markdown).toBe(typedNote);
    expect(reread(first.markdown)).toEqual(first);
  });

  it("reads as plain text without the proof's reading, as files are read today", () => {
    expect(reread(typedNote, false).lines.join("")).not.toMatch(/\[[*_`\\]+\]/u);
  });

  it("reads a doubled slash as a literal one only where the writer would double it", () => {
    for (const [markdown, line, written] of [
      // A doubled slash a single one could replace keeps its atom and bytes.
      ["a\\\\b\n", "a<escapedPunctuation>b", "a\\\\b\n"],
      ["a\\\\\n", "a<escapedPunctuation>", "a\\\\\n"],
      ["a\\\\\\\\\\\\* b\n", "a[\\\\\\]* b", "a\\\\\\\\\\\\* b\n"],
      ["**a\\\\**\n", "a[\\]", "**a\\\\**\n"],
      ["a\\\\&amp; b\n", "a[\\]& b", "a\\\\&amp; b\n"],
      ["x\\\\&#42;\n", "x[\\*]", "x\\\\*\n"],
    ] as const) {
      const first = reread(markdown);
      expect([first.lines, first.markdown]).toEqual([[line], written]);
      expect(reread(written).markdown).toBe(written);
    }
  });

  it("leaves a file's &#92; as both readings read it", () => {
    for (const literalPunctuation of [false, true])
      expect(reread("a &#92; b\n", literalPunctuation)).toEqual({
        lines: ["a &#92; b"],
        markdown: "a &amp;#92; b\n",
      });
  });

  it("proves a witness that recorded the proof's projection", () => {
    const doc = markdownToYDoc(typedNote, { literalPunctuation: true });
    const meta = doc.getMap("meta");
    meta.set("dohcMarkdownSource", typedNote);
    meta.set("dohcMarkdownSourceSha256", sha(typedNote));
    meta.set("dohcMarkdownSourceProjectionSha256", sha(typedNote));
    expect(resolveMarkdownSource(doc, typedNote)).toEqual({
      kind: "verified",
      markdown: typedNote,
    });
    expect(checkMarkdownWitness(typedNote, sha(typedNote), sha(typedNote))).toBe(true);
    doc.destroy();
  });

  it("still proves a witness that recorded the link reading's projection", () => {
    const source = "* item <https://a.example>\n\nx&#96;`c`\n";
    const doc = markdownToYDoc(source, { linkSpelling: true });
    const canonical = yDocToMarkdown(doc);
    expect(reread(source).markdown).not.toBe(canonical);
    const meta = doc.getMap("meta");
    meta.set("dohcMarkdownSource", source);
    meta.set("dohcMarkdownSourceSha256", sha(source));
    meta.set("dohcMarkdownSourceProjectionSha256", sha(canonical));
    expect(resolveMarkdownSource(doc, canonical)).toEqual({ kind: "verified", markdown: source });
    doc.destroy();
  });

  it("costs one run for each change of marks, and dense punctuation reaches the struct limit first", () => {
    const weigh = (markdown: string) => {
      const doc = markdownToYDoc(markdown, { literalPunctuation: true });
      try {
        const counts = newBodyWeight(schema, readBodySequence(schema, doc), (_node, index) =>
          index.toString(36),
        )!;
        expect(bodySequenceEngineNodes(doc)).toBe(counts.engineNodes);
        return { engineNodes: counts.engineNodes, ...liveNoteWeight(doc) };
      } finally {
        doc.destroy();
      }
    };
    expect(weigh("a&#42;&#42;&#95;&#96;\n")).toEqual(weigh("a&#42;\n"));
    // Each `a*` pair adds a run of each kind: four structs.
    expect(weigh(`${"a&#42;".repeat(24_998)}\n`)).toEqual({
      engineNodes: 74_995,
      structs: 99_996,
      elements: 1,
    });
    expect(() =>
      markdownToYDoc(`${"a&#42;".repeat(24_999)}\n`, { literalPunctuation: true }),
    ).toThrow(NoteDoesNotFitError);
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

  it("replaces text beside a doubled slash under either reading", () => {
    for (const markdown of ["a\\\\! old\n", "a\\\\b old\n"])
      for (const literalPunctuation of [false, true]) {
        const doc = markdownToYDoc(markdown, { literalPunctuation });
        const update = documentEditUpdate(
          Y.encodeStateAsUpdate(doc),
          { find: "old", replacement: "new" },
          { keepBlocks: true },
        );
        expect(update).toBeDefined();
        Y.applyUpdate(doc, update!);
        expect(yDocToMarkdown(doc)).toBe(markdown.replace("old", "new"));
        doc.destroy();
      }
  });
});
