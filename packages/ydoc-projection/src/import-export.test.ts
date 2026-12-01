import { describe, expect, it, vi } from "vitest";
import type { JSONContent } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { getDefaults, Lexer, Tokenizer } from "marked";
import pipelineFixtureJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-field-pipeline.json";
import frontmatterFixtureJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-frontmatter.json";
import rawHtml from "./fixtures/raw-html.json";
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import {
  emptyLinkRanges,
  opensBlock,
  getDohcProseMirrorSchema,
  getDohcYDocFrontmatter,
  getDohcYDocMeta,
  yDocToMarkdown,
  markdownToYDoc,
  parseRichdocMarkdown,
  plainTextToYDoc,
  serializeRichdocBody,
} from "./import-export.js";
import { getDohcYDocBodyFragment } from "./body-fragment.js";
import {
  FRONTMATTER_EDIT_REFUSED_MESSAGE,
  frontmatterEditsRefused,
  markdownFrontmatterEditsRefused,
  loadMarkdownFrontmatter,
} from "./frontmatter.js";
import { setFrontmatterValue } from "./frontmatter-map.js";

type ExpectedMarkdownFragment = string | RegExp;

const plain = (text: string): JSONContent => ({ type: "text", text });
const bold = (text: string): JSONContent => ({ type: "text", text, marks: [{ type: "bold" }] });
const italic = (text: string): JSONContent => ({ type: "text", text, marks: [{ type: "italic" }] });
const boldItalic = (text: string): JSONContent => ({
  type: "text",
  text,
  marks: [{ type: "bold" }, { type: "italic" }],
});
const marked = (text: string, ...marks: string[]): JSONContent => ({
  type: "text",
  text,
  marks: marks.map((type) => ({ type })),
});

function textWork(run: () => void): { split: number; replace: number } {
  const { split, replace } = String.prototype;
  const work = { split: 0, replace: 0 };
  const splitSpy = vi.spyOn(String.prototype, "split").mockImplementation(function (
    this: string,
    separator: unknown,
    limit?: number,
  ) {
    if (separator === "\n") work.split += this.length;
    return Reflect.apply(split, this, [separator, limit]) as string[];
  });
  const replaceSpy = vi.spyOn(String.prototype, "replace").mockImplementation(function (
    this: string,
    ...args: unknown[]
  ) {
    work.replace += this.length;
    return Reflect.apply(replace, this, args) as string;
  });
  try {
    run();
    return work;
  } finally {
    splitSpy.mockRestore();
    replaceSpy.mockRestore();
  }
}

it("scans a linear amount of text when rejecting block tokenizers for paragraphs", () => {
  const measure = (paragraphs: number) =>
    textWork(() => {
      const doc = markdownToYDoc(Array(paragraphs).fill("Ordinary paragraph.").join("\n\n"));
      expect(getDohcYDocBodyFragment(doc).length).toBe(paragraphs);
      doc.destroy();
    }).split;
  const small = measure(64);
  const large = measure(128);
  expect(large, `newline split characters: ${small} -> ${large}`).toBeLessThan(small * 2.2);
});

// With no blank line, each block starts where the last ended, and a block
// tokenizer that read the rest of the text at each would cost quadratic work.
it.each([
  ["a paragraph", "text that is not a definition\n# Heading\n", ["paragraph", "heading"]],
  [
    "a definition a person writes with &#91;",
    "&#91;x]: not a definition\n# Heading\n",
    ["paragraph", "heading"],
  ],
  [
    "text written as a definition is",
    "&#91;x&#93;&#58; not a definition\n# Heading\n",
    ["paragraph", "heading"],
  ],
  ["a table", "| a |\n| - |\n| b |\n# Heading\n", ["table", "heading"]],
  [
    "a table with a pipe in code",
    "| a | b |\n|---|---|\n| `c|e` | d |\n# Heading\n",
    ["table", "heading"],
  ],
  [
    "a table and a pipe in code after it",
    "| a | b |\n|---|---|\n| c | d |\n# H\n`x|y`\n",
    ["table", "heading", "paragraph"],
  ],
])("reads %s before a heading in a linear amount of work", (_name, unit, kinds) => {
  const measure = (repetitions: number) =>
    textWork(() => {
      const blocks = parseRichdocMarkdown(unit.repeat(repetitions)).content ?? [];
      expect(blocks.map((block) => block.type)).toEqual(
        Array.from(
          { length: kinds.length * repetitions },
          (_, index) => kinds[index % kinds.length],
        ),
      );
    });
  const small = measure(64);
  const large = measure(128);
  for (const kind of ["split", "replace"] as const) {
    expect(small[kind]).toBeGreaterThan(0);
    expect(large[kind], `${kind} characters: ${small[kind]} -> ${large[kind]}`).toBeLessThan(
      small[kind] * 2.2,
    );
  }
});

it.each([
  ["1. decimal", "orderedList"],
  ["12) decimal", "orderedList"],
  ["  2. indented\n     - nested", "orderedList"],
  ["- [ ] unchecked", "taskList"],
  ["+ [x] checked", "taskList"],
  ["* [X] checked", "taskList"],
  ["\n \t\n  - [ ] leading blank lines", "taskList"],
  ["- [ ] \n- [x] second", "taskList"],
  ["> [!note]+ Title\nlazy body", "callout"],
  ["   >[!custom]- Title\n   > body", "callout"],
  ["| Heading |\n| --- |\n| Cell |", "table"],
  ["Heading | Other\n--- | ---\nCell | Value", "table"],
  ["Ordinary paragraph.", "paragraph"],
  ["abc. not an alpha marker", "paragraph"],
  ["1\\. escaped marker", "paragraph"],
  ["> Ordinary blockquote", "blockquote"],
  ["> [!broken header", "blockquote"],
  ["Heading\n---", "heading"],
  ["Heading | Other\nnot a separator", "paragraph"],
])("preserves the block kind for %j", (markdown, type) => {
  const doc = markdownToYDoc(markdown);
  try {
    expect(yDocBodyJSON(doc).content?.[0]?.type).toBe(type);
  } finally {
    doc.destroy();
  }
});

it.each(["\n", "\n\n", "\n\n\n"])(
  "keeps a table after a paragraph with separator %j",
  (separator) => {
    const doc = markdownToYDoc(`Before${separator}| Heading |\n| --- |\n| Cell |\n\nAfter`);
    try {
      const blocks = yDocBodyJSON(doc).content ?? [];
      expect(blocks.map((block) => block.type)).toEqual(["paragraph", "table", "paragraph"]);
      expect(blocks[1]?.content?.[1]?.content?.[0]?.content?.[0]?.content?.[0]?.text).toBe("Cell");
    } finally {
      doc.destroy();
    }
  },
);

interface FrontmatterVector {
  name: string;
  markdown: string;
  expected: Record<string, unknown> | null;
}

interface PipelineVector {
  name: string;
  class: "typical" | "edge" | "flagged";
  fieldName: string;
  field: { type: string };
  valueYaml: string;
  valueYamlUtf8Hex: string;
  expectedSemantic: unknown;
  expectedIndexJson: string;
}

function decodeFixtureIntegers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeFixtureIntegers);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (
      entries.length === 1 &&
      entries[0]?.[0] === "$dohcInt64" &&
      typeof entries[0][1] === "string"
    ) {
      return BigInt(entries[0][1]);
    }
    return Object.fromEntries(entries.map(([key, child]) => [key, decodeFixtureIntegers(child)]));
  }
  return value;
}

const frontmatterVectors = frontmatterFixtureJson.vectors as FrontmatterVector[];
const pipelineVectors = pipelineFixtureJson.vectors as PipelineVector[];

function indexJson(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return `[${value.map(indexJson).join(",")}]`;
  return JSON.stringify(value);
}

function utf8Hex(value: string): string {
  return Array.from(new TextEncoder().encode(value), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function yDocFromBody(content: JSONContent[]): Y.Doc {
  const doc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(
    getDohcProseMirrorSchema(),
    { type: "doc", content },
    getDohcYDocBodyFragment(doc),
  );
  return doc;
}

it("preserves an NBSP paragraph after a task list without changing code whitespace", () => {
  const root: JSONContent = {
    type: "doc",
    content: [
      {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [
              { type: "paragraph", content: [{ type: "text", text: "Your next document" }] },
            ],
          },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "\u00a0Merge verification note. " },
          { type: "text", text: "code\u00a0space", marks: [{ type: "code" }] },
        ],
      },
      { type: "codeBlock", content: [{ type: "text", text: "\u00a0fenced code" }] },
    ],
  };
  const markdown = serializeRichdocBody(root);
  const restored = markdownToYDoc(markdown);
  try {
    const body = yXmlFragmentToProseMirrorRootNode(
      getDohcYDocBodyFragment(restored),
      getDohcProseMirrorSchema(),
    ).toJSON();
    expect(body).toMatchObject(root);
    expect(markdown).toContain("`code\u00a0space`");
    expect(markdown).toContain("\n\u00a0fenced code\n");
    expect(yDocToMarkdown(restored)).toBe(`${markdown}\n`);
  } finally {
    restored.destroy();
  }
});

function yDocBodyJSON(doc: Y.Doc): JSONContent {
  return yXmlFragmentToProseMirrorRootNode(
    getDohcYDocBodyFragment(doc),
    getDohcProseMirrorSchema(),
  ).toJSON() as JSONContent;
}

// The editors keep an empty text piece someone may be typing into, so lines can hold one
// beside a line break or alone. It shows nothing and must save nothing.
it("saves the same Markdown for a line holding an empty text piece as for the line without it", () => {
  const saved = (pieces: boolean) => {
    const doc = markdownToYDoc("One.\n");
    try {
      const body = getDohcYDocBodyFragment(doc);
      for (const [before, after, lineBreak] of [
        ["", "", false],
        ["", "", true],
        ["Two.", "", true],
        ["", "Three.", true],
      ] as const) {
        const line = new Y.XmlElement("paragraph");
        body.push([line]);
        const parts: (Y.XmlText | Y.XmlElement)[] = [];
        if (before) parts.push(new Y.XmlText(before));
        else if (pieces && (after || !lineBreak)) parts.push(new Y.XmlText());
        if (lineBreak) parts.push(new Y.XmlElement("hardBreak"));
        if (after) parts.push(new Y.XmlText(after));
        else if (pieces && lineBreak) parts.push(new Y.XmlText());
        line.push(parts);
      }
      return yDocToMarkdown(doc);
    } finally {
      doc.destroy();
    }
  };
  const without = saved(false);
  expect(without).toContain("Three.");
  expect(saved(true)).toBe(without);
});

// Raw HTML is sealed as the file spells it. The desktop tests read the same
// fixture where a DOM exists and must get this same document.
it("keeps raw HTML as the file spells it", () => {
  expect(parseRichdocMarkdown(rawHtml.markdown)).toEqual(rawHtml.document);
  const doc = markdownToYDoc(rawHtml.markdown);
  try {
    expect(yDocBodyJSON(doc)).toEqual(
      getDohcProseMirrorSchema().nodeFromJSON(rawHtml.document).toJSON(),
    );
    const saved = yDocToMarkdown(doc);
    for (const source of sealedPieces(rawHtml.document).sources) expect(saved).toContain(source);
    expect(parseRichdocMarkdown(saved)).toEqual(rawHtml.document);
    const reopened = markdownToYDoc(saved);
    try {
      expect(yDocToMarkdown(reopened)).toBe(saved);
    } finally {
      reopened.destroy();
    }
  } finally {
    doc.destroy();
  }
});

// The live document the engine settles, built as the editor writes it. The
// engine's projector (crates/dohc-engine-collab/src/ydoc.rs,
// raw_html_text_settles_as_inert_text_the_importer_reopens) and the
// cross-engine fixture raw-html-literal-text expect these same bytes.
const RAW_HTML_SETTLED = [
  "Lit &lt;span title&#61;&#34;q &#39;é&#39; &amp;&#35;92&#59;&#34;&gt;&#92;&#42; &#123;&#123;atom&#58;a&#125;&#125; https&#58;//in&#46;example/a&#95;b www&#46;in&#46;example a&#64;b&#46;co &lt;https&#58;//auto&#46;example&gt; &amp;&#35;123&#59;**x**&#42; &#32;\nnext&lt;/span&gt; and [out](https://out.example) end {{atom:rate 150}} ü.",
  "",
  "==&lt;b&gt;a\\=b &#92;&#42;c&lt;/b&gt;==",
  "",
  "code `<b>*x*</b>`",
  "",
  "&lt;!&#45;&#45; &#36;x&#36; &#61;&#61;y&#61;&#61; &#45;&#45;&gt; $z$.",
  "",
  "&lt;b&gt;x&lt;/b&gt; &amp;&#35;123&#59; &amp;&#35;92&#59; &lt;i&gt;y&lt;/i&gt;",
  "",
  "&lt;!&#45;&#45; a&#58; b&#44;",
  "&#10; \t",
  "&#123;&#123;atom&#58;a&#125;&#125; &#92;&#42; https&#58;//in&#46;example &#42;y&#42; &#45;&#45;&gt; **real**.",
  "",
  "**&lt;pre&gt;one",
  "  &#32;**",
  "two&lt;/pre&gt; and **real**.",
  "",
].join("\n");

function rawHtmlLiveDocument(): Y.Doc {
  const doc = new Y.Doc();
  const paragraph = (children: Array<Y.XmlText | Y.XmlElement>) => {
    const element = new Y.XmlElement("paragraph");
    element.insert(0, children);
    return element;
  };
  const runs = (parts: Array<[string, Record<string, unknown>?]>) => {
    const text = new Y.XmlText();
    let offset = 0;
    for (const [value, marks] of parts) {
      text.insert(offset, value, marks ?? {});
      offset += value.length;
    }
    return text;
  };
  const element = (name: string, attrs: Record<string, string>) => {
    const node = new Y.XmlElement(name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  };
  getDohcYDocBodyFragment(doc).insert(0, [
    paragraph([
      runs([
        [
          "Lit <span title=\"q 'é' &#92;\">\\* {{atom:a}} https://in.example/a_b www.in.example a@b.co <https://auto.example> &#123;",
        ],
        ["x", { bold: {} }],
        ["*  \nnext</span> and "],
        [
          "out",
          {
            link: {
              href: "https://out.example",
              target: "_blank",
              rel: "noopener noreferrer nofollow",
              class: null,
              title: null,
            },
          },
        ],
        [" end "],
      ]),
      element("inlineAtom", { atomId: "rate", params: "150", source: "atom:rate 150" }),
      runs([[" ü."]]),
    ]),
    paragraph([runs([["<b>a=b \\*c</b>", { highlight: {} }]])]),
    paragraph([runs([["code "], ["<b>*x*</b>", { code: {} }]])]),
    paragraph([
      runs([["<!-- $x$ ==y== --> "]]),
      element("mathInline", { tex: "z" }),
      runs([["."]]),
    ]),
    paragraph([runs([["<b>x</b> &#123; &#92; <i>y</i>"]])]),
    paragraph([
      runs([
        ["<!-- a: b,\n\n \t\n{{atom:a}} \\* https://in.example *y* --> "],
        ["real", { bold: {} }],
        ["."],
      ]),
    ]),
    paragraph([
      runs([["<pre>one\n   ", { bold: {} }], ["\ntwo</pre> and "], ["real", { bold: {} }], ["."]]),
    ]),
  ]);
  return doc;
}

it("settles raw HTML in a live document as inert text that reopens as the same document", () => {
  const doc = rawHtmlLiveDocument();
  try {
    const settled = yDocToMarkdown(doc);
    expect(settled).toBe(RAW_HTML_SETTLED);
    expect(getDohcProseMirrorSchema().nodeFromJSON(parseRichdocMarkdown(settled)).toJSON()).toEqual(
      yDocBodyJSON(doc),
    );
    const reopened = markdownToYDoc(settled);
    try {
      expect(yDocBodyJSON(reopened)).toEqual(yDocBodyJSON(doc));
      expect(yDocToMarkdown(reopened)).toBe(settled);
    } finally {
      reopened.destroy();
    }
  } finally {
    doc.destroy();
  }
});

function expectSavedAsTheSameDocument(document: JSONContent): void {
  const saved = serializeRichdocBody(document);
  expect(parseRichdocMarkdown(saved)).toEqual(document);
  expect(serializeRichdocBody(parseRichdocMarkdown(saved))).toBe(saved);
}

// #4110: a hard break's two spaces on a line with nothing else read back as a
// blank line, so a hard break that starts a line is written as a backslash.
it("keeps a hard break that starts a line", () => {
  const breakThen = (text: string): JSONContent => ({
    type: "paragraph",
    content: [{ type: "hardBreak" }, { type: "text", text }],
  });
  const document: JSONContent = {
    type: "doc",
    content: [
      breakThen("after a leading break"),
      {
        type: "paragraph",
        content: [
          { type: "hardBreak" },
          { type: "hardBreak" },
          { type: "text", text: "after two" },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a" },
          { type: "hardBreak" },
          { type: "hardBreak" },
          { type: "text", text: "b" },
        ],
      },
      {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [
              { type: "paragraph", content: [{ type: "text", text: "first" }] },
              breakThen(" in a task item"),
            ],
          },
        ],
      },
      {
        type: "paragraph",
        content: [{ type: "hardBreak" }, { type: "text", text: " ", marks: [{ type: "code" }] }],
      },
    ],
  };
  expect(serializeRichdocBody(document)).toBe(
    "\\\nafter a leading break\n\n\\\n\\\nafter two\n\na  \n\\\nb\n\n- [ ] first\n\n  \\\n   in a task item\n\n\\\n` `",
  );
  expectSavedAsTheSameDocument(document);
});

// A backslash before a blank line ends the paragraph and reads back as a
// literal backslash.
it.each([
  ["another break", [{ type: "hardBreak" }, { type: "hardBreak" }]],
  [
    "more breaks",
    [
      { type: "text", text: "a" },
      { type: "hardBreak" },
      { type: "hardBreak" },
      { type: "hardBreak" },
    ],
  ],
  ["a space", [{ type: "hardBreak" }, { type: "text", text: " " }]],
  [
    "a line of a space and a break",
    [
      { type: "hardBreak" },
      { type: "text", text: " " },
      { type: "hardBreak" },
      { type: "text", text: "x" },
    ],
  ],
  [
    "a break and a line of a space",
    [
      { type: "text", text: "a" },
      { type: "hardBreak" },
      { type: "hardBreak" },
      { type: "text", text: " " },
      { type: "hardBreak" },
      { type: "text", text: "x" },
    ],
  ],
  ["a line of a space in the text", [{ type: "hardBreak" }, { type: "text", text: " \nx" }]],
  ["an ideographic space", [{ type: "hardBreak" }, { type: "text", text: "　" }]],
  [
    "a break and an em space",
    [
      { type: "text", text: "a" },
      { type: "hardBreak" },
      { type: "hardBreak" },
      { type: "text", text: " " },
    ],
  ],
] satisfies Array<[string, JSONContent[]]>)(
  "writes no backslash for a hard break followed by %s",
  (_name, content) => {
    expect(
      serializeRichdocBody({ type: "doc", content: [{ type: "paragraph", content }] }),
    ).not.toContain("\\");
  },
);

// Markdown reads no delimiter beside only whitespace as a mark, so it would
// read back as literal asterisks. Whitespace keeps a mark that continues
// through it, or opens or closes beside text, and is written without the
// others. The engine writer's test has the same cases.
it.each([
  ["between plain text", [plain("a"), bold(" "), plain("b")], "a b"],
  ["at the end", [plain("a"), bold(" ")], "a "],
  ["inside bold", [bold("x"), boldItalic(" "), bold("y")], "**x y**"],
  ["after bold", [bold("x"), boldItalic(" "), plain("y")], "**x** y"],
  ["before bold", [plain("x"), boldItalic(" "), bold("y")], "x **y**"],
  [
    "struck through",
    [plain("a"), { type: "text", text: " ", marks: [{ type: "strike" }] }, plain("b")],
    "a b",
  ],
  ["of a tab", [plain("a"), bold("\t"), plain("b")], "a\tb"],
  ["starting a paragraph", [bold(" "), plain("b")], "&#32;b"],
  // Written as a reference, it is no longer whitespace, so it keeps its mark.
  ["of a non-breaking space", [plain("a"), bold(" "), plain("b")], "a**&#160;**b"],
  ["closing bold after another", [bold("x"), bold(" "), boldItalic(" "), plain("y")], "**x**  y"],
  ["opening bold before another", [plain("x"), boldItalic(" "), bold(" "), bold("y")], "x  **y**"],
  ["closing bold after a space", [bold("x "), boldItalic(" "), plain("y")], "**x**  y"],
  ["closing italic and opening bold", [italic("a"), boldItalic(" "), bold("b")], "*a* **b**"],
  ["opening bold before a space", [plain("x"), boldItalic(" "), bold(" y")], "x  **y**"],
] satisfies Array<[string, JSONContent[], string]>)(
  "writes a marked run of only whitespace %s as its text",
  (_name, content, saved) => {
    const document = { type: "doc", content: [{ type: "paragraph", content }] };
    expect(serializeRichdocBody(document)).toBe(saved);
    const reopened = parseRichdocMarkdown(saved);
    expect(serializeRichdocBody(reopened)).toBe(saved);
    expect(textContentOf(reopened)).toBe(content.map((node) => node.text).join(""));
  },
);

// #4947: marked reads a delimiter with punctuation inside as a mark only when
// whitespace or punctuation is outside it.
it.each([
  ["bold ending in punctuation before a letter", [bold("a!"), plain("b")], "**a!**&#x62;"],
  ["bold starting with punctuation after a letter", [plain("a"), bold("!")], "&#x61;**!**"],
  ["italic ending in punctuation", [italic("a!"), plain("b")], "*a!*&#x62;"],
  ["strike ending in punctuation", [marked("a!", "strike"), plain("b")], "~~a!~~&#x62;"],
  ["strike starting with punctuation", [plain("a"), marked("!b", "strike")], "&#x61;~~!b~~"],
  ["bold before a non-breaking space", [bold("a!"), plain("\u00a0x")], "**a!**&#xA0;x"],
  ["bold after a non-breaking space", [plain("x\u00a0"), bold("!")], "x&#xA0;**!**"],
  ["bold before a carriage return", [bold("a!"), plain("\rb")], "**a!**&#xD;b"],
  ["bold on both sides of a letter", [bold("a!"), plain("b"), bold("!c")], "**a!**&#x62;**!c**"],
  ["bold before a tilde", [bold("!"), plain("~x")], "**!**&#x7E;x"],
  ["bold after a typed star", [plain("a*"), bold("!")], "a&#x2A;**!**"],
  ["bold between backticks", [plain("a`"), bold("!"), plain("`")], "a&#x60;**!**&#x60;"],
  [
    "bold between equals signs",
    [plain("a=="), bold("!"), plain("==")],
    "a&#61;&#x3D;**!**&#x3D;&#61;",
  ],
  ["bold after a combining accent", [plain("a\u0301"), bold("!")], "a&#x301;**!**"],
  ["bold after a letter outside the BMP", [plain("\u{1D518}"), bold("!")], "&#x1D518;**!**"],
  ["bold ending in a backslash", [bold("a\\"), plain("b")], "**a\\\\**&#x62;"],
  ["bold starting with a typed star", [plain("a"), bold("*b")], "a**&#42;b**"],
  ["bold of a letter", [plain("a"), bold("b"), plain("c")], "a**b**c"],
  ["bold after a mention", [plain("@alice"), bold("!")], "@alic&#x65;**!**"],
  ["bold before a plus sign", [bold("Value:"), plain("x+y")], "**Value:**&#x78;+y"],
  [
    "bold before code that holds an address",
    [bold("a!"), plain("b"), marked("https://example.com", "code")],
    "**a!**&#x62;`https://example.com`",
  ],
] satisfies Array<[string, JSONContent[], string]>)(
  "writes %s so it reads back marked",
  (_name, content, saved) => {
    const document = { type: "doc", content: [{ type: "paragraph", content }] };
    expect(serializeRichdocBody(document)).toBe(saved);
    const reopened = parseRichdocMarkdown(saved);
    expect(markedCharactersOf(reopened)).toEqual(markedCharactersOf(document));
    expect(serializeRichdocBody(reopened)).toBe(saved);
  },
);

it.each([
  ["after a backslash", [plain("C:\\a"), bold("!")], "C:\\a**!**"],
  ["after a web address", [plain("https://example.com"), bold("!")], "https://example.com**!**"],
  ["after a www address", [plain("www.example.com"), bold("!")], "www.example.com**!**"],
  ["after an email address", [plain("me@example.com"), bold("!")], "me@example.com**!**"],
  [
    "in a web address with an earlier mark",
    [plain("https://example.com/"), bold("a"), plain("b"), bold("!")],
    "https://example.com/**a**b**!**",
  ],
  [
    "closing in a www address",
    [plain("www.example.com/"), bold("!"), plain("b")],
    "www.example.com/**!**b",
  ],
  ["before an email address", [bold("a!"), plain("bob@example.com")], "**a!**bob@example.com"],
  ["before a www address", [bold("a!"), plain("www.example.com")], "**a!**www.example.com"],
  [
    "after an email address and before a mention",
    [plain("me@example.com"), bold("!"), plain("@foo")],
    "me@example.com**!**@foo",
  ],
  ["before a typed underscore", [bold("a!"), plain("b_c_")], "**a!**b_c_"],
  ["after a typed underscore", [plain("_c_b"), bold("!")], "_c_b**!**"],
  ["before a typed strike", [bold("a!"), plain("b~~!c~~")], "**a!**b~~!c~~"],
] satisfies Array<[string, JSONContent[], string]>)(
  "writes the neighbour of a mark %s as typed",
  (_name, content, saved) => {
    expect(serializeRichdocBody({ type: "doc", content: [{ type: "paragraph", content }] })).toBe(
      saved,
    );
  },
);

it("keeps a hex reference in image alt text as the file holds it", () => {
  const file = "![&#x62;](assets/pic.png)";
  expect(serializeRichdocBody(parseRichdocMarkdown(file))).toBe(file);
});

it("reads a hex reference to a letter as the letter and keeps other hex references", () => {
  expect(textContentOf(parseRichdocMarkdown("&#x62;&#xE9;&#x2A;&#x3C;"))).toBe("bé*&#x3C;");
});

// Each character of a paragraph with the marks it holds. A typed backslash
// written as an escape reads back as one. Whitespace is compared without its
// marks, since a run of only whitespace is written without them.
function markedCharactersOf(document: JSONContent): string[] {
  return (document.content ?? []).flatMap((block) =>
    (block.content ?? []).flatMap((node) => {
      const text = node.type === "escapedPunctuation" ? String(node.attrs?.value) : node.text;
      const marks = (node.marks ?? []).map((mark) => mark.type).sort();
      return Array.from(text ?? "", (character) =>
        /\s/u.test(character) ? character : `${character}${marks.join(",")}`,
      );
    }),
  );
}

// #4139: marks nest in an order whose delimiters the reader reads back. In a
// paragraph with a mark other than code, a typed `*`, `_`, or backtick the
// reader would pair is written as a reference, and a typed backslash before
// punctuation is doubled. Typed characters that pair with nothing keep their
// bytes. The engine writer's test has the same cases.
it.each([
  [
    "bold and underline inside a word",
    [plain("un"), marked("do", "bold", "underline"), plain("ne")],
    "un++**do**++ne",
  ],
  ["italic and underline at the end", [plain("a"), marked("b", "italic", "underline")], "a++*b*++"],
  [
    "italic stopping inside bold",
    [boldItalic("a"), bold("b"), boldItalic("c")],
    "***a***__b__***c***",
  ],
  [
    "plain text between bold and underline and bold",
    [marked("a", "bold", "underline"), plain("b"), bold("c")],
    "++**a**++b**c**",
  ],
  [
    "bold and italic between bold and underline and bold",
    [marked("a", "bold", "underline"), boldItalic("b"), bold("c")],
    "++**a**++***b***__c__",
  ],
  [
    "strike over bold",
    [plain("a"), marked("b", "bold", "strike"), marked("c", "strike")],
    "a**~~b~~**~~c~~",
  ],
  [
    "typed pluses before bold and underline",
    [plain("a++"), marked("x", "bold", "underline")],
    "a&#43;&#43;++**x**++",
  ],
  [
    "bold ending on a space after italic",
    [italic("a"), boldItalic("b"), bold(" "), plain("c")],
    "*a**b*** c",
  ],
  [
    "highlight ending on a space after italic",
    [italic("a"), marked("b", "italic", "highlight"), marked(" ", "highlight"), plain("c")],
    "*a==b==* c",
  ],
  ["strike inside bold", [plain("a"), marked("x", "bold", "strike"), plain("b")], "a**~~x~~**b"],
  [
    "italic inside highlight",
    [plain("a"), marked("x", "italic", "highlight"), plain("b")],
    "a==*x*==b",
  ],
  ["bold closing inside italic", [boldItalic("x"), italic("y")], "***x**y*"],
  ["typed asterisks around words", [bold("b"), plain(" *a b*")], "**b** &#42;a b&#42;"],
  ["typed underscores around words", [bold("b"), plain(" _a b_")], "**b** &#95;a b&#95;"],
  ["typed asterisks inside a word", [bold("b"), plain(" a*b*")], "**b** a&#42;b&#42;"],
  [
    "typed asterisks around bold",
    [plain("**"), bold("_x"), plain("**")],
    "&#42;&#42;**&#95;x**&#42;&#42;",
  ],
  ["a struck asterisk after a backtick", [plain("`"), marked("*", "strike")], "&#96;~~&#42;~~"],
  ["an italic underscore after a space", [plain(" "), italic("_")], "&#32;*&#95;*"],
  [
    "a typed backtick before code",
    [bold("b"), plain(" a ` b "), marked("x", "code")],
    "**b** a &#96; b `x`",
  ],
  [
    "a typed backslash before code",
    [bold("b"), plain(" a \\"), marked("x", "code")],
    "**b** a \\\\`x`",
  ],
  ["a typed backslash before bold", [plain("a\\"), bold("b")], "a\\\\**b**"],
  [
    "a typed backtick in underline inside italic, then a space and code",
    [
      marked("don`t", "italic", "underline"),
      marked(" ", "underline"),
      plain("run "),
      marked("ls", "code"),
    ],
    "*++don&#96;t++* run `ls`",
  ],
  [
    "a typed backtick in underline inside italic, then code",
    [marked("don`t", "italic", "underline"), plain(" run "), marked("ls", "code")],
    "*++don&#96;t++* run `ls`",
  ],
  [
    "a typed backtick in underline inside bold, then code",
    [marked("`", "bold", "underline"), marked("x", "code")],
    "**++&#96;++**`x`",
  ],
  [
    "a typed backtick in underline inside italic, between code ending in a backslash and code",
    [marked("\\", "code"), marked("`a", "italic", "underline"), marked("x", "code")],
    "`\\`*++`a++*`x`",
  ],
  ["a typed backslash before an asterisk", [bold("b"), plain(" a\\*b*")], "**b** a\\\\&#42;b&#42;"],
  ["a multiplication", [bold("b"), plain(" 2 * 3")], "**b** 2 * 3"],
  ["a name in snake case", [bold("b"), plain(" snake_case_name")], "**b** snake_case_name"],
  ["two asterisks between spaces", [bold("b"), plain(" a ** b")], "**b** a ** b"],
  ["typed underscores between emoji", [bold("b"), plain(" 😀_b_😀")], "**b** 😀&#95;b&#95;😀"],
  [
    "an asterisk that pairs with nothing",
    [plain("*Terms apply. Also "), italic("em")],
    "*Terms apply. Also *em*",
  ],
  ["a struck tilde that starts the strike", [marked("~50", "strike")], "~~&#126;50~~"],
  ["a struck tilde that ends the strike", [marked("50~", "strike")], "~~50&#126;~~"],
  ["a struck tilde alone", [plain("a"), marked("~", "strike"), plain("b")], "a~~&#126;~~b"],
  ["a typed tilde inside a strike", [marked("a~b", "strike")], "~~a~b~~"],
  ["an underlined plus that ends the underline", [marked("x+", "underline")], "++x&#43;++"],
  ["an underlined plus that starts the underline", [marked("+x", "underline")], "++&#43;x++"],
  ["typed pluses inside an underline", [marked("a++b", "underline")], "++a&#43;&#43;b++"],
  ["typed double tildes", [bold("b"), plain(" ~~a~~")], "**b** &#126;&#126;a&#126;&#126;"],
  ["typed single tildes", [bold("b"), plain(" ~a~")], "**b** &#126;a&#126;"],
  ["typed equals signs", [bold("b"), plain(" ==a==")], "**b** &#61;&#61;a=="],
  ["typed pluses", [bold("b"), plain(" ++a++")], "**b** &#43;&#43;a++"],
  ["typed tildes inside bold", [bold("a ~~b~~ c")], "**a &#126;&#126;b&#126;&#126; c**"],
  ["a language name twice", [bold("b"), plain(" c++ and c++")], "**b** c&#43;&#43; and c++"],
  [
    "a language name before an underline",
    [plain("c++ "), marked("x", "underline")],
    "c&#43;&#43; ++x++",
  ],
  ["a language name once", [bold("b"), plain(" c++ is fine")], "**b** c++ is fine"],
  ["home folder paths", [bold("b"), plain(" ~/a and ~/b")], "**b** ~/a and ~/b"],
  ["comparisons", [bold("b"), plain(" a = b == c == d")], "**b** a = b == c == d"],
  ["a tilde before a strike", [plain("~/a "), marked("x", "strike")], "~/a ~~x~~"],
  ["a tilde against a strike", [plain("a~"), marked("b", "strike")], "a&#126;~~b~~"],
  ["a plus against an underline", [plain("a+"), marked("b", "underline")], "a&#43;++b++"],
  ["an equals sign against a highlight", [plain("a="), marked("b", "highlight")], "a&#61;==b=="],
  [
    "three equals signs that start a paragraph",
    [plain("===x== "), bold("B")],
    "&#61;&#61;&#61;x== **B**",
  ],
  [
    "pluses before code with pluses",
    [bold("B"), plain(" ++a "), marked("++", "code")],
    "**B** &#43;&#43;a `++`",
  ],
  [
    "equals signs before code with equals signs",
    [bold("B"), plain(" ==a "), marked("x==y", "code")],
    "**B** &#61;&#61;a `x==y`",
  ],
  [
    "equals signs that would pair once later ones are escaped",
    [bold("B"), plain(" ==x ==y==")],
    "**B** &#61;&#61;x &#61;&#61;y==",
  ],
  ["a tilde before code", [bold("B"), plain(" ~"), marked("code", "code")], "**B** &#126;`code`"],
  ["tildes that can't open", [plain("a~"), bold("!"), plain(" b~")], "a~**!** b~"],
  [
    "a language name after code",
    [bold("B"), marked("c++", "code"), plain(" c++")],
    "**B**`c++` c++",
  ],
] satisfies Array<[string, JSONContent[], string]>)(
  "writes %s so it reads back",
  (_name, content, saved) => {
    const document = { type: "doc", content: [{ type: "paragraph", content }] };
    expect(serializeRichdocBody(document)).toBe(saved);
    const reopened = parseRichdocMarkdown(saved);
    expect(markedCharactersOf(reopened)).toEqual(markedCharactersOf(document));
    expect(serializeRichdocBody(reopened)).toBe(saved);
  },
);

const linked = (text: string, href: string, ...marks: string[]): JSONContent => ({
  type: "text",
  text,
  marks: [...marks.map((type) => ({ type })), { type: "link", attrs: { href } }],
});
const addressesOf = (document: JSONContent): Array<string | undefined> =>
  (document.content?.[0]?.content ?? []).map(
    (node) => node.marks?.find((mark) => mark.type === "link")?.attrs?.href,
  );

it.each([
  [
    "pluses in a link inside underline",
    [marked("a", "underline"), linked("b", "x++y", "underline"), marked("c", "underline")],
    "++a++[++b++](x++y)++c++",
  ],
  [
    "equals signs in a link inside highlight",
    [
      marked("a", "highlight"),
      linked("b", "https://e.example/?t=YQ==", "highlight"),
      marked("c", "highlight"),
    ],
    "==a==[==b==](https://e.example/?t=YQ==)==c==",
  ],
  [
    "equals signs that start a highlighted link",
    [linked("b", "==y", "highlight"), marked("c", "highlight")],
    "[==b==](==y)==c==",
  ],
  [
    "pluses in a bold link inside underline",
    [
      marked("a", "bold", "underline"),
      linked("b", "x++y", "bold", "underline"),
      marked("c", "underline"),
    ],
    "++**a**++[++**b**++](x++y)++c++",
  ],
  [
    "equals signs in a link inside underline",
    [marked("a", "underline"), linked("b", "x==y", "underline"), marked("c", "underline")],
    "++a[b](x==y)c++",
  ],
] satisfies Array<[string, JSONContent[], string]>)(
  "writes %s so the link reads back",
  (_name, content, saved) => {
    const document = { type: "doc", content: [{ type: "paragraph", content }] };
    expect(serializeRichdocBody(document)).toBe(saved);
    const reopened = parseRichdocMarkdown(saved);
    expect(markedCharactersOf(reopened)).toEqual(markedCharactersOf(document));
    expect(addressesOf(reopened)).toEqual(addressesOf(document));
    expect(serializeRichdocBody(reopened)).toBe(saved);
  },
);

const linksOf = (document: JSONContent): unknown[] =>
  (document.content ?? []).flatMap((block) =>
    (block.content ?? []).flatMap((node) => node.marks?.filter((mark) => mark.type === "link")),
  );

it.each([
  ["an address with a closing parenthesis", "[x](<a)>) y", "[x](a\\)) y"],
  ["an address with a space", "[x](<a b>) y", "[x](<a b>) y"],
  ["an address with an opening parenthesis", "[x](<a(b>) y", "[x](a\\(b) y"],
  ["an address with an escaped parenthesis", "[x](a\\)b) y", "[x](a\\)b) y"],
  ["an address with balanced parentheses", "[x](a_(b)) y", "[x](a_(b)) y"],
  ["an address with nested parentheses", "[x](a((b))) y", "[x](a\\(\\(b\\)\\)) y"],
  ["an address that starts with an angle bracket", "[x](\\<a) y", "[x](\\<a) y"],
  ["an address with a backslash before punctuation", "[x](a\\\\.b) y", "[x](a\\\\.b) y"],
  ["an address with a backslash before a letter", "[x](a\\b) y", "[x](a\\b) y"],
  [
    "an address with a backslash before other punctuation",
    "[x](a\\\\。b\\\\€) y",
    "[x](a\\\\。b\\\\€) y",
  ],
  ["no address and a title", '[x](<> "t") y', '[x](<> "t") y'],
  ["an address with spaces and angle brackets", "[x](<a \\<b\\>>) y", "[x](<a \\<b\\>>) y"],
  ["a title with a quote", '[x](u "a\\"b") y', '[x](u "a\\"b") y'],
  ["a title with a parenthesis", "[x](u 'a)b') y", '[x](u "a\\)b") y'],
  ["a title with balanced parentheses", '[x](u "a (b) c") y', '[x](u "a (b) c") y'],
  ["a title that ends in a backslash", '[x](u "a\\\\") y', '[x](u "a\\\\") y'],
  [
    "bold around a link whose title holds a parenthesis",
    '**a**[**b**](x "a)z**y")**c**',
    '**a[b](x "a\\)z**y")c**',
  ],
  [
    "italics around a link whose title holds a parenthesis",
    '*a*[*b*](x "a)z*y")*c*',
    '*a[b](x "a\\)z*y")c*',
  ],
  [
    "strikethrough around a link whose title holds a parenthesis",
    '~~a~~[~~b~~](x "a(z~~y")~~c~~',
    '~~a[b](x "a\\(z~~y")c~~',
  ],
  ["text with a closing bracket", "[a\\]b](u) y", "[a\\]b](u) y"],
  ["text with an opening bracket", "[a\\[b](u) y", "[a\\[b](u) y"],
  ["text that is only a closing bracket", "[\\]](u) y", "[\\]](u) y"],
  ["text with a closing bracket and a title", '[a\\]b](u "t") y', '[a\\]b](u "t") y'],
  ["text with balanced brackets", "[x [y] z](u) y", "[x \\[y\\] z](u) y"],
  ["text with nested brackets", "[a \\[b \\[c\\] d\\] e](u) y", "[a \\[b \\[c\\] d\\] e](u) y"],
  ["text with a backslash before a bracket", "[a\\\\\\]b](u) y", "[a\\\\\\]b](u) y"],
  ["text with a bracket in code", "[a `[` b](u) y", "[a `[` b](u) y"],
  ["text with a bracket beside code", "[a `]` \\] b](u) y", "[a `]` \\] b](u) y"],
  ["bold text with a closing bracket", "[**a\\]**b](u) y", "[**a\\]**b](u) y"],
  ["brackets around code with a bracket", "[a \\[ `]` \\] b](u) y", "[a \\[ `]` \\] b](u) y"],
  ["text that starts with brackets", "[\\[x\\]](u) y", "[\\[x\\]](u) y"],
  ["text that starts with a bracket pair", "[\\[x\\] z](u) y", "[\\[x\\] z](u) y"],
  ["text that starts with a space and brackets", "p [ \\[x\\]](u) y", "p  [\\[x\\]](u) y"],
])("saves a link with %s so it reads back", (_name, markdown, saved) => {
  const document = parseRichdocMarkdown(markdown);
  expect(serializeRichdocBody(document)).toBe(saved);
  const reopened = parseRichdocMarkdown(saved);
  expect(linksOf(reopened)).toEqual(linksOf(document));
  expect(markedCharactersOf(reopened)).toEqual(markedCharactersOf(document));
  expect(serializeRichdocBody(reopened)).toBe(saved);
});

it("writes a long paragraph that closes and reopens marks in one pass", { timeout: 60_000 }, () => {
  const content = [boldItalic("a"), bold("b"), boldItalic("c"), plain(" ")];
  for (let at = 0; at < 8_000; at += 1) content.push(bold("y"), plain(" z "));
  const document = { type: "doc", content: [{ type: "paragraph", content }] };
  const started = performance.now();
  const saved = serializeRichdocBody(document);
  const elapsed = performance.now() - started;
  expect(saved).toBe(`***a***__b__***c*** ${"**y** z ".repeat(8_000)}`);
  expect(elapsed).toBeLessThan(1_000);
});

// The engine keeps a paragraph it can't read as the Markdown the file spells,
// with no mark but code, so a paragraph like that keeps the bytes it had. The
// engine writer's test has the same cases.
it.each([
  ["typed asterisks", [plain("*a b*")], "*a b*"],
  ["a typed backslash before code", [plain("a \\"), marked("x", "code")], "a \\`x`"],
  ["an escaped bracket", [plain("\\[x] task")], "\\[x] task"],
] satisfies Array<[string, JSONContent[], string]>)(
  "writes %s in a paragraph without other marks as typed",
  (_name, content, saved) => {
    const document = { type: "doc", content: [{ type: "paragraph", content }] };
    expect(serializeRichdocBody(document)).toBe(saved);
  },
);

// Modeling how the reader pairs these characters takes more steps than the
// writer's limit of 2,097,152, so each of them is written as typed. The engine
// writer's test has the same cases.
it.each([
  ["globs", [plain(" *.txt *.md".repeat(8_000))], " *.txt *.md".repeat(8_000)],
  [
    "globs and tildes",
    [plain(`${" *.txt *.md".repeat(8_000)} ~x~`)],
    `${" *.txt *.md".repeat(8_000)} &#126;x&#126;`,
  ],
  [
    "a backslash before punctuation",
    [plain(` ${"*_`\\x ".repeat(106)}\\!`)],
    ` ${"*_`\\x ".repeat(106)}\\!`,
  ],
  [
    "a backtick before code",
    [plain(`${" *.txt *.md".repeat(8_000)} \``), marked("x", "code")],
    `${" *.txt *.md".repeat(8_000)} \`\`x\``,
  ],
] satisfies Array<[string, JSONContent[], string]>)(
  "writes typed %s as typed in a paragraph past the pairing limit",
  (_name, content, typed) => {
    const document = {
      type: "doc",
      content: [{ type: "paragraph", content: [bold("b"), ...content] }],
    };
    expect(serializeRichdocBody(document)).toBe(`**b**${typed}`);
  },
);

// The writer models a block of at most 65,536 cells. The first paragraph has
// 65,536, so its typed asterisks are written as references. The second has
// 65,537, so they are written as typed. The engine writer's test has the same
// cases.
it.each([
  ["at", " a_b".repeat(32_763) + " *x*_", " a_b".repeat(32_763) + " &#42;x&#42;_"],
  ["one past", " a_b".repeat(32_764) + " *x*", " a_b".repeat(32_764) + " *x*"],
  [
    "one past, with tildes",
    " a_b".repeat(32_764) + " ~x~",
    " a_b".repeat(32_764) + " &#126;x&#126;",
  ],
])("writes the typed characters of a paragraph %s the cell limit", (_name, typed, saved) => {
  const document = {
    type: "doc",
    content: [{ type: "paragraph", content: [bold("b"), plain(typed)] }],
  };
  expect(serializeRichdocBody(document)).toBe(`**b**${saved}`);
});

const typedBacktickRuns = Array.from({ length: 40 }, (_, at) => "`".repeat(at + 2));
it.each([
  [
    "typed backtick runs before code with no backticks",
    ` ${typedBacktickRuns.join(" ")} `,
    "x".repeat(20),
    ` ${typedBacktickRuns.join(" ")} \`${"x".repeat(20)}\``,
  ],
  [
    "typed backtick runs before code full of backticks",
    ` ${typedBacktickRuns.join(" ")} `,
    "a`".repeat(10),
    ` &#96;&#96; ${typedBacktickRuns.slice(1).join(" ")} \`\` ${"a`".repeat(10)} \`\``,
  ],
  ["a typed backtick that pairs inside code", " ` ", "a`b", " &#96; ``a`b``"],
  ["typed backticks that pair inside code", " `` x ", "a`b``c", " &#96;&#96; x ```a`b``c```"],
])("writes %s", (_name, typed, code, saved) => {
  const document = {
    type: "doc",
    content: [{ type: "paragraph", content: [bold("b"), plain(typed), marked(code, "code")] }],
  };
  expect(serializeRichdocBody(document)).toBe(`**b**${saved}`);
});

it.each([
  [
    "bold and underline on text and the image after it",
    [marked("hello", "bold", "underline")],
    ["bold", "underline"],
    "**++hello++**![A](https://example.com/a.png)",
  ],
  [
    "a link and bold on text and the image after it",
    [
      {
        ...marked("hello", "bold"),
        marks: [{ type: "link", attrs: { href: "https://x.test" } }, { type: "bold" }],
      },
    ],
    ["link", "bold"],
    "[**hello**](https://x.test)![A](https://example.com/a.png)",
  ],
  [
    "bold on text ending in a space and on the image after it",
    [bold("hello ")],
    ["bold"],
    "**hello** ![A](https://example.com/a.png)",
  ],
  [
    "bold and underline on text, the image after it, and the text after that",
    [marked("a", "bold", "underline")],
    ["bold", "underline"],
    "**++a++**![A](https://example.com/a.png)**++b++**",
    [marked("b", "bold", "underline")],
  ],
] satisfies Array<[string, JSONContent[], string[], string, JSONContent[]?]>)(
  "writes %s so the text reads back",
  (_name, before, imageMarks, saved, after = []) => {
    const image: JSONContent = {
      type: "image",
      attrs: { src: "https://example.com/a.png", alt: "A", title: null },
      marks: before[0]!.marks!.filter((mark) => imageMarks.includes(mark.type)),
    };
    const document = getDohcProseMirrorSchema()
      .nodeFromJSON({
        type: "doc",
        content: [{ type: "paragraph", content: [...before, image, ...after] }],
      })
      .toJSON() as JSONContent;
    expect(serializeRichdocBody(document)).toBe(saved);
    const reopened = parseRichdocMarkdown(saved);
    expect(markedCharactersOf(reopened)).toEqual(markedCharactersOf(document));
    expect(serializeRichdocBody(reopened)).toBe(saved);
  },
);

it("closes bold and underline in order before a marked line break", () => {
  const document = getDohcProseMirrorSchema()
    .nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            marked("a", "bold", "underline"),
            { type: "hardBreak", marks: [{ type: "bold" }, { type: "underline" }] },
            plain("b"),
          ],
        },
      ],
    })
    .toJSON() as JSONContent;
  expect(serializeRichdocBody(document)).toBe("**++a++**  \nb");
});

it("keeps the spelling a note had when its marks read back that way", () => {
  const saved = "**++a++~~==b==~~**~~c~~";
  expect(serializeRichdocBody(parseRichdocMarkdown(saved))).toBe(saved);
});

it("writes an underlined image after an asterisk without reopening the underline", () => {
  const schema = getDohcProseMirrorSchema();
  const doc = schema.nodeFromJSON({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [plain("a*"), { type: "image", attrs: { src: "/a.png", alt: "A", title: null } }],
      },
    ],
  });
  const state = EditorState.create({ schema, doc });
  const underlined = state.apply(
    state.tr.addMark(1, doc.content.size - 1, schema.marks.underline!.create()),
  );
  expect(
    underlined.doc
      .child(0)
      .child(1)
      .marks.map((mark) => mark.type.name),
  ).toEqual(["underline"]);
  expect(serializeRichdocBody(underlined.doc.toJSON())).toBe("++a*++![A]()");
});

// The underline opens on the space and is written outside the italic. Opened
// with the italic at the text instead, it would read back as literal asterisks.
it("keeps a mark that opens on whitespace and continues into text", () => {
  const content: JSONContent[] = [
    boldItalic("x"),
    { type: "text", text: " ", marks: [{ type: "bold" }, { type: "underline" }] },
    {
      type: "text",
      text: "y",
      marks: [{ type: "bold" }, { type: "italic" }, { type: "underline" }],
    },
  ];
  const saved = serializeRichdocBody({ type: "doc", content: [{ type: "paragraph", content }] });
  expect(saved).toBe("***x* ++*y*++**");
  expect(textContentOf(parseRichdocMarkdown(saved))).toBe("x y");
});

// The pieces a document holds as the file spells them, and whether it holds
// anything else.
function sealedPieces(node: JSONContent): { sources: string[]; other: boolean } {
  if (node.type === "rawBlock" || node.type === "rawInline") {
    return { sources: [String(node.attrs?.source)], other: false };
  }
  const children = (node.content ?? []).map(sealedPieces);
  return {
    sources: children.flatMap((child) => child.sources),
    other: node.type === "text" || children.some((child) => child.other),
  };
}

function expectSealedAsWritten(markdown: string): JSONContent {
  const document = parseRichdocMarkdown(markdown);
  expect(sealedPieces(document)).toEqual({ sources: [markdown], other: false });
  expect(serializeRichdocBody(document)).toBe(markdown);
  expectSavedAsTheSameDocument(document);
  return document;
}

function textContentOf(node: JSONContent): string {
  return (node.text ?? "") + (node.content ?? []).map(textContentOf).join("");
}

it.each([
  ["a backslash escape", "<b>\\*</b>"],
  ["a backslash line break", "<b>a\\\nb</b>"],
  ["a spaces line break", "<b>a  \nb</b>"],
  ["a space and a tab around lines", "<b>a \n  b\t\nc</b>"],
  ["an inline atom", "<span>{{atom:rate 150}}</span>"],
  ["a bare URL", "<span>https://example.com/a_b</span>"],
  ["a www link", "<span>www.example.com</span>"],
  ["an email address", "<span>a@b.co</span>"],
  ["an autolink", "<span><https://auto.example></span>"],
  ["quoted attributes and entities", "<span title=\"a 'q' &amp; b\">&lt; &amp;lt; x</span>"],
  ["a line that continues", "<b>one\ntwo *x* | y</b>"],
  ["a comment", "<!-- *x* {{atom:a}} https://c.example -->"],
  ["math and highlight", "<i>$x$ ==y== ~~z~~</i>"],
  [
    "numeric references",
    "<b>&#42; &#35; &#92; &#123; &#58; &#32; &amp;#92; &amp;#42; &amp;amp;#42;</b>",
  ],
  ["numeric references in a comment", "<!-- &#42; &#92; &#123; &amp;#35; -->"],
  [
    "numeric references in quoted attributes",
    "<span title=\"&#42; &#92;\" data-x='&#123; &amp;#61;'>x</span>",
  ],
  ["numeric references in a block of HTML", '<div title="&#42;">&#92; &#36; &amp;#92;</div>'],
])("keeps %s in raw HTML as the file spells it", (_name, markdown) => {
  expectSealedAsWritten(markdown);
});

it.each([
  ["a comment", "<!-- TODO: fix this,\n\nsee: later -->"],
  [
    "a comment over lines of spaces and tabs",
    "<!-- a: b,\n \t\n  \n\t\n\n \t\n\n  \n\n\t\nc; d -->",
  ],
  [
    "a pre block",
    "<pre>\n*x* {{atom:rate 150}} \\* https://in.example a@b.co [l](u)\n\n  $y$ ==h== &#42; &#59;\n</pre>",
  ],
  ["a script", '<script>\nif (a < b) { f("x: y"); }\n\n\nreturn;\n</script>'],
  ["a style", '<style>\na { color: red; }\n\t\nb::after { content: "*"; }\n</style>'],
  ["a textarea", "<textarea>\nx: _y_,\n\n# z\n</textarea>"],
  ["a processing instruction", "<?php echo \"a: b\";\n\necho 'c'; ?>"],
  ["a declaration", '<!DOCTYPE html\n\nSYSTEM "a: b, {{atom:c}}">'],
  ["CDATA", "<![CDATA[ a: [b],\n\n- c ]]>"],
])("keeps %s with a blank line in it as one sealed block", (_name, markdown) => {
  expect(expectSealedAsWritten(markdown).content).toEqual([
    { type: "rawBlock", attrs: { source: markdown } },
  ]);
});

it.each([
  ["a tag on a list item's first line", '- <img src="x.png">\n- next\n'],
  ["a tag in a heading", "# Release <small>v2</small>\n"],
  ["raw HTML in a quote", "> <kbd>Ctrl</kbd>\n>\n> <div>note</div>\n"],
  ["a picture link", "[![build](https://img.example/b.svg)](https://ci.example/run)\n"],
  ["bold around a picture link", "**[![a](https://img.example/a.png)](https://a.example)** done\n"],
  ["links through references", "See [docs][x], [x] and [x][].\n\n[x]: https://example.com\n"],
  ["definitions grouped together", '[a]: https://a.example\n[b]: <https://b.example> "B"\n'],
  ["comments with no blank line between", "<!-- one -->\n<!-- two -->\n"],
  ["definitions with no blank line between in a list item", "- [x]: /x\n  [y]: /y\n"],
  ["comments with no blank line between in a list item", "- <!-- a -->\n  <!-- b -->\n"],
])("saves %s as the file spells it", (_name, markdown) => {
  const doc = markdownToYDoc(markdown);
  try {
    expect(yDocToMarkdown(doc)).toBe(markdown);
  } finally {
    doc.destroy();
  }
});

it.each([
  ["", "<?a ?>\n   \n<?b ?>\n"],
  ["in a list item", "- <?a ?>\n   \n  <?b ?>\n"],
])("keeps a blank line with spaces between sealed blocks %s", (_where, markdown) => {
  expect(yDocToMarkdown(markdownToYDoc(markdown))).toBe(markdown.replace("   \n", "\n"));
});

it("keeps a mark around a picture link in the sealed piece", () => {
  expect(
    parseRichdocMarkdown("**[![a](https://img.example/a.png)](https://a.example)** done").content,
  ).toEqual([
    {
      type: "paragraph",
      content: [
        {
          type: "rawInline",
          attrs: { source: "**[![a](https://img.example/a.png)](https://a.example)**" },
        },
        { type: "text", text: " done" },
      ],
    },
  ]);
});

it.each([
  [
    "typed raw HTML",
    "&lt;b&gt;&amp;&#35;59&#59;&lt;/b&gt;",
    "<b>&#59;</b>",
    "&lt;b&gt;&amp;&#35;59&#59;&lt;/b&gt;",
  ],
  [
    "typed text between raw runs",
    "&lt;b&gt;x&lt;/b&gt; &amp;&#35;123&#59; &lt;i&gt;y&lt;/i&gt;",
    "<b>x</b> &#123; <i>y</i>",
    "&lt;b&gt;x&lt;/b&gt; &amp;&#35;123&#59; &lt;i&gt;y&lt;/i&gt;",
  ],
  [
    "text after a non-tag <",
    "Map<K, &#59; V>",
    "Map<K, &#59; V>",
    "Map&lt;K&#44; &amp;&#35;59&#59; V&gt;",
  ],
  [
    "text between text angles",
    "a <b, &#59; c> d",
    "a <b, &#59; c> d",
    "a &lt;b&#44; &amp;&#35;59&#59; c&gt; d",
  ],
  [
    "text before a > after an encoded tag",
    "&lt;b&gt;x&lt;/b&gt; &#59; 3 > 2",
    "<b>x</b> &#59; 3 > 2",
    "&lt;b&gt;x&lt;/b&gt; &amp;&#35;59&#59; 3 &gt; 2",
  ],
])("keeps the spelling of a reference in %s", (_name, markdown, text, saved) => {
  const document: JSONContent = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
  expect(parseRichdocMarkdown(markdown)).toEqual(document);
  expect(serializeRichdocBody(document)).toBe(saved);
  expectSavedAsTheSameDocument(document);
});

it.each([
  ["a list item", (text: string) => `- ${text}`],
  ["a heading", (text: string) => `# ${text}`],
  ["a quote", (text: string) => `> ${text}`],
  ["link text", (text: string) => `[${text}](https://e.example)`],
  ["emphasis", (text: string) => `*${text}*`],
  ["a table cell", (text: string) => `| H |\n| --- |\n| ${text} |`],
])("keeps the spelling of a reference beside text angles in %s", (_name, markdown) => {
  const document = parseRichdocMarkdown(markdown("Map<K, &#59; V>"));
  expect(document).toEqual(parseRichdocMarkdown(markdown("Map<K, &amp;#59; V>")));
  expectSavedAsTheSameDocument(document);
});

function expectParagraphText(markdown: string, text: string, saved: string): void {
  const document: JSONContent = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
  expect(parseRichdocMarkdown(markdown)).toEqual(document);
  expect(serializeRichdocBody(document)).toBe(saved);
  expectSavedAsTheSameDocument(document);
}

it.each([
  ["text angles in its title", '[](https://e.example "Map<K, &#59; V>")'],
  ["a title", '[](https://h.example "kept")'],
  ["no title", "[](https://h.example)"],
  ["a destination in angles", '[](<https://e.example> "t")'],
  ["a reference in a destination in angles", "[](<https://e.example/&#59;>)"],
  [
    "a closing angle after encoded tags",
    '[](https://e.example "&lt;b&gt;x&lt;/b&gt; &#59; 3 > 2")',
  ],
  ["named references", '[](https://e.example "a &amp; b &lt;i&gt; &quot;q&quot;")'],
  ["block escape references", '[](https://e.example "&#35; &amp;#35; &#42;")'],
  ["an NBSP", '[](https://e.example "a\u00a0b")'],
  ["a line before it", 'before\n[](https://e.example "Map<K, &#59; V>")'],
  ["text before it", 'See [](https://e.example "Map<K, &#59; V>")'],
])("keeps an empty link with %s as the text the file holds", (_name, markdown) => {
  expectParagraphText(markdown, markdown, markdown);
});

it("reads text beside an empty link as text, and its syntax as syntax", () => {
  expectParagraphText("[](a b &amp; c)", "[](a b & c)", "[](a b &amp; c)");
  const document = parseRichdocMarkdown(
    '&lt;i&gt; [](https://e.example "<b>") **real** https://e.example',
  );
  expect(document.content?.[0]?.content).toEqual([
    { type: "text", text: '<i> [](https://e.example "<b>") ' },
    { type: "text", marks: [{ type: "bold" }], text: "real" },
    { type: "text", text: " " },
    {
      type: "text",
      marks: [{ type: "link", attrs: { href: "https://e.example", title: null } }],
      text: "https://e.example",
    },
  ]);
  expectSavedAsTheSameDocument(document);
});

it("saves an empty link inside a tag span as the same text", () => {
  const document = parseRichdocMarkdown(
    '&lt;b&gt; [](https://e.example "Map<K, &#59; V>") x&lt;/b&gt;',
  );
  expect(document).toEqual({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: '<b> [](https://e.example "Map<K, &#59; V>") x</b>' }],
      },
    ],
  });
  expectSavedAsTheSameDocument(document);
});

it.each([
  ["a list item", (text: string) => `- ${text}`],
  ["a heading", (text: string) => `# ${text}`],
  ["a quote", (text: string) => `> ${text}`],
  ["emphasis", (text: string) => `*${text}*`],
  ["a table cell", (text: string) => `| H |\n| --- |\n| ${text} |`],
])("keeps an empty link as the text the file holds in %s", (_name, markdown) => {
  const link = '[](https://e.example "Map<K, &#59; &amp; V>")';
  const document = parseRichdocMarkdown(markdown(link));
  expect(JSON.stringify(document)).toContain(JSON.stringify(link));
  expectSavedAsTheSameDocument(document);
});

it.each([
  "[a]: <https://e.example/?q=&#59;>",
  '[x]: <a b> "t"',
  '[x]: <https://e.example/a b> "t"',
  '[x]: https://e.example "Map<K, &#59; V>"',
  '[x]: https://h.example "kept"',
  '[x]: https://e.example "a &amp; b &#35; &amp;#35; *c*"',
  '[x]:\nhttps://e.example\n"t"',
])("keeps the link reference definition %j as the file spells it", (markdown) => {
  expect(expectSealedAsWritten(markdown).content).toEqual([
    { type: "rawBlock", attrs: { source: markdown } },
  ]);
});

it.each([
  [
    "[a]: <https://e.example/?q=&#59;>",
    "&#91;a&#93;&#58; &lt;https&#58;//e&#46;example/?q&#61;&amp;&#35;59&#59;&gt;",
  ],
  ['[x]: <a b> "t"', "&#91;x&#93;&#58; &lt;a b&gt; &#34;t&#34;"],
  [
    '[x]: <https://e.example/a b> "t"',
    "&#91;x&#93;&#58; &lt;https&#58;//e&#46;example/a b&gt; &#34;t&#34;",
  ],
  [
    '[x]: https://e.example "Map<K, &#59; V>"',
    "&#91;x&#93;&#58; https&#58;//e&#46;example &#34;Map&lt;K&#44; &amp;&#35;59&#59; V&gt;&#34;",
  ],
  ['[x]: https://h.example "kept"', "&#91;x&#93;&#58; https&#58;//h&#46;example &#34;kept&#34;"],
  [
    '[x]: https://e.example "a &amp; b &#35; &amp;#35; *c*"',
    "&#91;x&#93;&#58; https&#58;//e&#46;example &#34;a &amp;amp&#59; b &amp;&#35;35&#59; &amp;amp&#59;&#35;35&#59; &#42;c&#42;&#34;",
  ],
  ['[x]:\nhttps://e.example\n"t"', "&#91;x&#93;&#58;\nhttps&#58;//e&#46;example\n&#34;t&#34;"],
  [
    "[x]: u \"[](v '&amp; <b>')\"",
    "&#91;x&#93;&#58; u &#34;&#91;&#93;&#40;v &#39;&amp;amp&#59; &lt;b&gt;&#39;&#41;&#34;",
  ],
  [
    '[x]: <a b> "https://e.example *y*"',
    "&#91;x&#93;&#58; &lt;a b&gt; &#34;https&#58;//e&#46;example &#42;y&#42;&#34;",
  ],
  [
    '[x]: u "one\n# two\n- three\n| four |\n---"',
    "&#91;x&#93;&#58; u &#34;one\n&#35; two\n&#45; three\n&#124; four &#124;\n&#45;&#45;&#45;&#34;",
  ],
  ["[multi\nline label]: u 't'", "&#91;multi\nline label&#93;&#58; u &#39;t&#39;"],
])("saves text that spells the link reference definition %j as the same text", (text, saved) => {
  expectParagraphText(saved, text, saved);
});

const exampleLink = {
  type: "text",
  text: "https://e.example",
  marks: [{ type: "link", attrs: { href: "https://e.example", title: null } }],
};

it.each([
  ["&#91;x]: https://e.example", [{ type: "text", text: "[x]: " }, exampleLink]],
  [
    '&#91;x]: https://e.example "kept"',
    [{ type: "text", text: "[x]: " }, exampleLink, { type: "text", text: ' "kept"' }],
  ],
  ["&#91;x&#93;&#58; https://e.example", [{ type: "text", text: "[x&#93;&#58; " }, exampleLink]],
  [
    "&#91;x]: https://e.example\nmore",
    [{ type: "text", text: "[x]: " }, exampleLink, { type: "text", text: "\nmore" }],
  ],
  ["&#91;x] https://e.example", [{ type: "text", text: "[x] " }, exampleLink]],
  ["a\n&#91;x]: https://e.example", [{ type: "text", text: "a\n[x]: " }, exampleLink]],
])("reads %j as it reads any text", (markdown, content) => {
  expect(parseRichdocMarkdown(markdown)).toEqual({
    type: "doc",
    content: [{ type: "paragraph", content }],
  });
});

it.each([
  ['&#91;x&#93;&#58; u &#34;t"', '[x&#93;&#58; u &#34;t"'],
  ["&#91;x&#93;&#58; u&#33;", "[x&#93;&#58; u&#33;"],
  ["&#91;x&#93;&#58; u\nmore", "[x&#93;&#58; u\nmore"],
  [" &#91;x&#93;&#58; u", " [x&#93;&#58; u"],
])("reads the changed definition bytes %j as any text", (markdown, text) => {
  expect(parseRichdocMarkdown(markdown)).toEqual({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
});

it("saves definitions beside other blocks as the same document", () => {
  const document = parseRichdocMarkdown(
    [
      '[x]: u "a\n# b"',
      "| a | b |\n|---|---|\n| [y]: v | d |",
      '> [z]: https://e.example "q"',
      '- [w]: <a b>\n  "multi\n  line"',
      "# [v]: not a definition here",
    ].join("\n\n"),
  );
  expect(document.content?.map((block) => block.type)).toEqual([
    "rawBlock",
    "table",
    "blockquote",
    "bulletList",
    "heading",
  ]);
  expect(document.content?.[0]).toEqual({
    type: "rawBlock",
    attrs: { source: '[x]: u "a\n# b"' },
  });
  expectSavedAsTheSameDocument(document);
});

it.each([
  ['[x]: u "a\u00a0b"', "&#91;x&#93;&#58; u &#34;a&#160;b&#34;"],
  ['[x]: u "a\rb"', "&#91;x&#93;&#58; u &#34;a&#13;b&#34;"],
  [
    '[x]: https://e.example/日本 "😀 é"',
    "&#91;x&#93;&#58; https&#58;//e&#46;example/日本 &#34;😀 é&#34;",
  ],
])("saves the definition %j with its whitespace as references", (text, saved) => {
  const document: JSONContent = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
  expect(serializeRichdocBody(document)).toBe(saved);
  expectSavedAsTheSameDocument(document);
});

it.each(['[](u "a\n2. b")', '[](u "a\n[x] b")', '[](u "x\n    y")'])(
  "keeps each line of the link with no text %j",
  (markdown) => {
    expectParagraphText(markdown, markdown, markdown);
  },
);

it("keeps the Markdown around a link with no text across lines", () => {
  const document = parseRichdocMarkdown('x [](u "a\n2. b") y\n2. not');
  expect(serializeRichdocBody(document)).toBe('x [](u "a\n2. b") y\n2&#46; not');
  expectSavedAsTheSameDocument(document);
  for (const markdown of ['> [](u "a\n> [x] b")', '- x [](u "a\n  2. b")']) {
    expectSavedAsTheSameDocument(parseRichdocMarkdown(markdown));
  }
});

function typedParagraph(runs: Array<{ text: string; mark?: string }>, heading = false): Y.Doc {
  const doc = markdownToYDoc(heading ? "placeholder\n\n# Outside" : "placeholder");
  const paragraph = getDohcYDocBodyFragment(doc).get(0) as Y.XmlElement;
  const live = paragraph.get(0) as Y.XmlText;
  doc.transact(() => {
    live.delete(0, live.length);
    live.insert(0, runs.map((run) => run.text).join(""));
    let at = 0;
    for (const run of runs) {
      if (run.mark) live.format(at, run.text.length, { [run.mark]: {} });
      at += run.text.length;
    }
  });
  return doc;
}

// The file holds such a link as it is when no line in it would end the
// paragraph. When one would, the link is written as references, the way a
// definition is, so no Markdown reads in it, and the parser reads exactly
// those bytes back as the link's text. Either way the document reopens as
// itself and saves the same again, marks and the heading after it included.
it.each([
  [[{ text: '[](u "a\n# b")' }], "&#91;&#93;&#40;u &#34;a\n&#35; b&#34;&#41;"],
  [[{ text: '[](u "a\n- b")' }], "&#91;&#93;&#40;u &#34;a\n&#45; b&#34;&#41;"],
  [[{ text: '[](u "a\n> b")' }], "&#91;&#93;&#40;u &#34;a\n&gt; b&#34;&#41;"],
  [
    [{ text: 'x [](u "a\n# b") y\n2. not' }],
    "x &#91;&#93;&#40;u &#34;a\n&#35; b&#34;&#41; y\n2&#46; not",
  ],
  [[{ text: '[](u "*b*\n# b")' }], "&#91;&#93;&#40;u &#34;&#42;b&#42;\n&#35; b&#34;&#41;"],
  [[{ text: '[](u "`b`\n# b")' }], "&#91;&#93;&#40;u &#34;&#96;b&#96;\n&#35; b&#34;&#41;"],
  [[{ text: '[](u "&#59;\n# b")' }], "&#91;&#93;&#40;u &#34;&amp;&#35;59&#59;\n&#35; b&#34;&#41;"],
  [
    [{ text: '[](https://e.example "t\n# b")' }],
    "&#91;&#93;&#40;https&#58;//e&#46;example &#34;t\n&#35; b&#34;&#41;",
  ],
  [
    [{ text: '[](u "a\\"b \\* c\n# b")' }],
    "&#91;&#93;&#40;u &#34;a&#92;&#34;b &#92;&#42; c\n&#35; b&#34;&#41;",
  ],
  [[{ text: '[](u "a  \n# b")' }], "&#91;&#93;&#40;u &#34;a &#32;\n&#35; b&#34;&#41;"],
  [
    [{ text: '[](u "{{atom:a}} \u00a0x\n# b")' }],
    "&#91;&#93;&#40;u &#34;&#123;&#123;atom&#58;a&#125;&#125; &#160;x\n&#35; b&#34;&#41;",
  ],
  [
    [{ text: '[](u "a\n$$b$$\nc")' }],
    "&#91;&#93;&#40;u &#34;a\n&#36;&#36;b&#36;&#36;\nc&#34;&#41;",
  ],
  [
    [{ text: '[](u "a\n$$b$$\nc") ' }, { text: "y", mark: "italic" }],
    "&#91;&#93;&#40;u &#34;a\n&#36;&#36;b&#36;&#36;\nc&#34;&#41; *y*\n\n# Outside",
  ],
  [
    [{ text: '[](u "a\n$$\nx\n$$\nc")' }],
    "&#91;&#93;&#40;u &#34;a\n&#36;&#36;\nx\n&#36;&#36;\nc&#34;&#41;",
  ],
  [[{ text: '[](u "a\rb")' }], "&#91;&#93;&#40;u &#34;a&#13;b&#34;&#41;"],
  [[{ text: '[](u "&\r&")' }], "&#91;&#93;&#40;u &#34;&amp;&#13;&amp;&#34;&#41;"],
  [
    [{ text: 'x [](u "a\rb") y\n2. not' }],
    "x &#91;&#93;&#40;u &#34;a&#13;b&#34;&#41; y\n2&#46; not",
  ],
  [
    [{ text: '[](u "a\rb")', mark: "bold" }, { text: " " }, { text: "y", mark: "italic" }],
    "**&#91;&#93;&#40;u &#34;a&#13;b&#34;&#41;** *y*\n\n# Outside",
  ],
  [[{ text: '[](u "a\n2. b")' }], '[](u "a\n2. b")'],
  [[{ text: '[](u "&=\n=")', mark: "highlight" }], '==[](u "&\\=\n\\=")=='],
  [[{ text: '[](u "a\n2. b")', mark: "highlight" }], '==[](u "a\n2. b")=='],
  [
    [{ text: '[](u "a=b\n# c")', mark: "highlight" }],
    "==&#91;&#93;&#40;u &#34;a\\=b\n&#35; c&#34;&#41;==",
  ],
  [[{ text: '[](u "a\n# b")', mark: "bold" }], "**&#91;&#93;&#40;u &#34;a\n&#35; b&#34;&#41;**"],
  [
    [{ text: "before " }, { text: '[](u "a\n# b")', mark: "bold" }, { text: " after\n2. outside" }],
    "before **&#91;&#93;&#40;u &#34;a\n&#35; b&#34;&#41;** after\n2&#46; outside\n\n# Outside",
  ],
] as Array<[Array<{ text: string; mark?: string }>, string]>)(
  "keeps the typed paragraph %j through a save and reopen",
  (runs, saved) => {
    const heading = runs.length > 1;
    const doc = typedParagraph(runs, heading);
    try {
      const initial = yXmlFragmentToProseMirrorRootNode(
        getDohcYDocBodyFragment(doc),
        getDohcProseMirrorSchema(),
      ).toJSON();
      expect(initial.content?.[0]?.content).toHaveLength(runs.length);
      expect(yDocToMarkdown(doc)).toBe(`${saved}\n`);
      expect(parseRichdocMarkdown(saved)).toEqual(initial);
      const reopened = markdownToYDoc(saved);
      try {
        expect(yDocToMarkdown(reopened)).toBe(`${saved}\n`);
      } finally {
        reopened.destroy();
      }
    } finally {
      doc.destroy();
    }
  },
);

// Only exactly the bytes the serializer writes, for a link that holds a line
// that would end its paragraph, read as that link's text. Any other spelling
// reads as such text always has: a block escape as its character, any other
// reference as written, and a line opener as a block.
it.each([
  [
    "&#91;&#93;&#40;u &#34;a\n&#35; b&#34;&#41; tail.",
    [{ type: "text", text: '[](u "a\n# b") tail.' }],
  ],
  ['&#91;&#93;&#40;u "a\n&#35; b")', [{ type: "text", text: '[&#93;&#40;u "a\n# b")' }]],
  ["&#91;&#93;&#40;u &#34;a b&#34;&#41;", [{ type: "text", text: "[&#93;&#40;u &#34;a b&#34;)" }]],
  [
    "&#091;&#93;&#40;u &#34;a\n&#35; b&#34;&#41;",
    [{ type: "text", text: "&#091;&#93;&#40;u &#34;a\n# b&#34;)" }],
  ],
  [
    "&#91;&#93;&#40;u &#34;a&#32;b\n&#35; b&#34;&#41;",
    [{ type: "text", text: "[&#93;&#40;u &#34;a&#32;b\n# b&#34;)" }],
  ],
  ["&#91;&#93;&#40;u &#34;a&#13;b&#34;&#41;", [{ type: "text", text: '[](u "a\rb")' }]],
  ['[](u "a&#13;b")', [{ type: "text", text: '[](u "a&#13;b")' }]],
  [
    "x &#91;&#93;&#40;u &#34;a\n&#35; b&#34;&#41;&#91;&#93;&#40;v &#34;c\n&#62; d&#34;&#41;",
    [{ type: "text", text: 'x [](u "a\n# b")[&#93;&#40;v &#34;c\n&#62; d&#34;)' }],
  ],
] as Array<[string, JSONContent[]]>)("reads %j as written", (markdown, content) => {
  expect(parseRichdocMarkdown(markdown)).toEqual({
    type: "doc",
    content: [{ type: "paragraph", content }],
  });
});

it("reads written links with no text in a linear amount of work", () => {
  for (const unit of [
    "&#91;&#93;&#40;",
    "&#91;&#93;&#40;u &#34;a\n&#35; b&#34;&#41;",
    "&#91;&#93;&#40;u &#34;a b&#34;&#41;",
  ]) {
    const measure = (repetitions: number) =>
      textWork(() => {
        parseRichdocMarkdown(`x ${unit.repeat(repetitions)}`);
      });
    const small = measure(64);
    const large = measure(128);
    expect(small.replace).toBeGreaterThan(0);
    expect(large.replace, `${unit}: ${small.replace} -> ${large.replace}`).toBeLessThan(
      small.replace * 2.2,
    );
    expect(large.split, `${unit}: ${small.split} -> ${large.split}`).toBeLessThan(
      Math.max(small.split, 1) * 2.2,
    );
  }
});

// The characters `run` searches for a parse sentinel, from the start of each
// search to the sentinel it finds or to the end, and those it compares with
// one where it expects one.
function sentinelSearchWork(run: () => void): number {
  const { indexOf, matchAll, startsWith } = String.prototype;
  let work = 0;
  const indexOfSpy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
    this: string,
    search: string,
    from?: number,
  ) {
    const at = Reflect.apply(indexOf, this, [search, from]) as number;
    if (search === "\uE000DOHC_") work += (at < 0 ? this.length : at + search.length) - (from ?? 0);
    return at;
  });
  const startsWithSpy = vi.spyOn(String.prototype, "startsWith").mockImplementation(function (
    this: string,
    search: string,
    at?: number,
  ) {
    if (search === "\uE000DOHC_") work += search.length;
    return Reflect.apply(startsWith, this, [search, at]) as boolean;
  });
  const matchAllSpy = vi.spyOn(String.prototype, "matchAll").mockImplementation(function (
    this: string,
    pattern: RegExp,
  ) {
    if (String(pattern).includes("DOHC_PARSE")) work += this.length;
    return Reflect.apply(matchAll, this, [pattern]) as ReturnType<typeof matchAll>;
  });
  try {
    run();
    return work;
  } finally {
    indexOfSpy.mockRestore();
    matchAllSpy.mockRestore();
    startsWithSpy.mockRestore();
  }
}

it.each([
  ["after", "&#35; b\n", "# b\n"],
  ["after", "&#59; b\n", "&#59; b\n"],
  ["before", "&#35; b\n", "# b\n"],
  ["before", "&#59; b\n", "&#59; b\n"],
])(
  "searches %j a written link for its start in a linear amount of work: %j",
  (side, unit, read) => {
    const witness = "&#91;&#93;&#40;u &#34;a\n&#35; b&#34;&#41;";
    const link = '[](u "a\n# b")';
    const measure = (repetitions: number) => {
      const lines = unit.repeat(repetitions);
      const source =
        side === "after"
          ? `${witness}\n${lines}\n# Outside`
          : `ordinary\n${lines}${witness}\n# Outside`;
      let document: JSONContent = { type: "doc" };
      const work = sentinelSearchWork(() => {
        document = parseRichdocMarkdown(source);
      });
      expect(document).toEqual({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text:
                  side === "after"
                    ? `${link}\n${read.repeat(repetitions).trimEnd()}`
                    : `ordinary\n${read.repeat(repetitions)}${link}`,
              },
            ],
          },
          { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Outside" }] },
        ],
      });
      return work;
    };
    const small = measure(128);
    const large = measure(256);
    expect(small).toBeGreaterThan(0);
    expect(large, `${small} -> ${large}`).toBeLessThan(small * 2.2);
  },
);

it("searches Markdown after a written link for its start in a linear amount of work", () => {
  const measure = (repetitions: number) => {
    const lines = "*b* ".repeat(repetitions);
    const control = parseRichdocMarkdown(`ordinary\n${lines}\n\n# Outside`);
    const [paragraph, ...rest] = control.content ?? [];
    const [first, ...inline] = paragraph?.content ?? [];
    expect(first).toEqual({ type: "text", text: "ordinary\n" });
    expect(
      inline.filter((node) => node.text === "b" && node.marks?.[0]?.type === "italic"),
    ).toHaveLength(repetitions);
    expect(rest).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Outside" }] },
    ]);
    let document: JSONContent = { type: "doc" };
    const work = sentinelSearchWork(() => {
      document = parseRichdocMarkdown(
        `&#91;&#93;&#40;u &#34;a\n&#35; b&#34;&#41;\n${lines}\n\n# Outside`,
      );
    });
    expect(document).toEqual({
      ...control,
      content: [
        { ...paragraph, content: [{ ...first, text: '[](u "a\n# b")\n' }, ...inline] },
        ...rest,
      ],
    });
    return work;
  };
  const small = measure(128);
  const large = measure(256);
  expect(small).toBeGreaterThan(0);
  expect(large, `${small} -> ${large}`).toBeLessThan(small * 2.2);
});

it("reads a block a file starts inside a link with no text as that block", () => {
  expect(parseRichdocMarkdown('[](u "a\n# b")').content?.map((block) => block.type)).toEqual([
    "paragraph",
    "heading",
  ]);
  expect(parseRichdocMarkdown("x\n- b").content?.map((block) => block.type)).toEqual([
    "paragraph",
    "bulletList",
  ]);
  expect(parseRichdocMarkdown('[](u "a\n$$b$$\nc")').content?.map((block) => block.type)).toEqual([
    "paragraph",
    "mathBlock",
    "paragraph",
  ]);
  expect(
    parseRichdocMarkdown('[](u "a\n$$\nx\n$$\nc")').content?.map((block) => block.type),
  ).toEqual(["paragraph", "mathBlock", "paragraph"]);
});

// A link with no text is written as it is only when no line in it can end
// its paragraph. Wherever marked's paragraph rule, its setext rule, or the
// parser ends one, `opensBlock` must say so.
it("writes as text each link with no text with a line that would end its paragraph", () => {
  const rules = (Lexer as unknown as { rules: { block: { gfm: Record<string, RegExp> } } }).rules
    .block.gfm;
  const lines = [
    "# b",
    "- b",
    "* b",
    "+ b",
    "> b",
    "1. b",
    "2. b",
    "1) b",
    "a. b",
    "iv. b",
    "B) b",
    "$$",
    "$$ x",
    "```",
    "```\nx",
    "~~~",
    "<div>",
    "<!-- c -->",
    "<b>x",
    "---",
    "***",
    "___",
    "===",
    "[x] b",
    "![a](b)",
    "> [!note] t",
    "- [ ] t",
    "    y",
    "\tb",
    "|a|",
    "| a |\n| - |",
    "a\n| - |",
    "-",
    "#",
    "#b",
    "   # b",
    "    # b",
    "  > b",
    "   - b",
    "    - b",
    "[x]: u",
    "^1",
    "b",
    "\n",
    " \nb",
    "    \nb",
    "x\n===\nb",
    ":-:",
    "<pre>",
    "<script>",
    "---\nb",
    "***\nb",
    "===\nb",
    "-\nb",
    "```\nb",
    "<div>\nb",
    "$$b$$\nc",
    "   $$b$$\nc",
    "$$b$$",
    "$$\nx\n$$\nc",
  ];
  let ends = 0;
  for (const line of lines) {
    const link = `[](u "a\n${line}")`;
    const source = `x${link.slice(link.indexOf("\n"))}`;
    let block: JSONContent[];
    try {
      block = parseRichdocMarkdown(source).content ?? [];
    } catch (error) {
      expect(String(error)).toMatch(/not representable/);
      continue;
    }
    const ended =
      rules.paragraph.exec(source)?.[0] !== source ||
      rules.lheading.test(source) ||
      block.length !== 1 ||
      block[0].type !== "paragraph";
    if (ended) {
      ends += 1;
      expect(opensBlock(link), JSON.stringify(line)).toBe(true);
    }
  }
  expect(ends).toBeGreaterThan(15);
  // The engine's `opens_block` pins the same answers.
  for (const [link, opens] of [
    ['[](u "a\n# b")', true],
    ['[](u "a\n   - b")', true],
    ['[](u "a\n1) b")', true],
    ['[](u "a\n> [!note] t")', true],
    ['[](u "a\n  \nb")', true],
    ['[](u "a\n<div>")', true],
    ['[](u "a\n:-:")', true],
    ['[](u "a\n$$b$$\nc")', true],
    ['[](u "a\n   $$b$$\nc")', true],
    ['[](u "a\n$$\nx\n$$\nc")', true],
    ['[](u "a\rb")', true],
    ['[](u "a\n2. b")', false],
    ['[](u "a\n    # b")', false],
    ['[](u "a\n[x] b")', false],
    ['[](u "a\na. b")', false],
    ['[](u "a\n\tb")', false],
    ['[](u "a b")', false],
  ] as const) {
    expect(opensBlock(link), JSON.stringify(link)).toBe(opens);
  }
});

it.each([
  ["| a | b |\n|---|---|\n| c | d |\n# H\n`x|y`", ["table", "heading", "paragraph"]],
  ["| a | b |\n|---|---|\n| `c|e` | d |\n# H\nplain", ["table", "heading", "paragraph"]],
  ["| a |\n| - |\n| b |\n# H\n| c |\n| - |\n| d |", ["table", "heading", "table"]],
  ["a\n|-\nb\n# H", ["table", "heading"]],
])("keeps the Markdown after the table in %j", (markdown, kinds) => {
  const document = parseRichdocMarkdown(markdown);
  expect(document.content?.map((block) => block.type)).toEqual(kinds);
  expect(document.content?.[1]).toEqual({
    type: "heading",
    attrs: { level: 1 },
    content: [{ type: "text", text: "H" }],
  });
  expectSavedAsTheSameDocument(document);
});

it("keeps a pipe in code in a table cell and after the table", () => {
  const after = parseRichdocMarkdown("| a | b |\n|---|---|\n| c | d |\n# H\n`x|y`");
  expect(after.content?.[2]).toEqual({
    type: "paragraph",
    content: [{ type: "text", text: "x|y", marks: [{ type: "code" }] }],
  });
  const cell = parseRichdocMarkdown("| a | b |\n|---|---|\n| `c|e` | d |\n# H");
  expect(cell.content?.[0]?.content?.[1]?.content?.[0]?.content?.[0]?.content).toEqual([
    { type: "text", text: "c|e", marks: [{ type: "code" }] },
  ]);
});

// #4126: a code span keeps its text as written, so a break it spells is text.
it("keeps a break spelled in code in a table cell as the code's text", () => {
  const document = parseRichdocMarkdown(
    "| a |\n|---|\n| `&lt;br&gt;` |\n| `&amp;lt;br&amp;gt;` |\n| ``x`&lt;br&gt;`` y&lt;br&gt;z |\n",
  );
  const cells = document.content?.[0]?.content?.slice(1).map((row) => row.content?.[0]);
  expect(cells?.map((cell) => cell?.content?.[0]?.content?.[0])).toEqual([
    { type: "text", text: "&lt;br&gt;", marks: [{ type: "code" }] },
    { type: "text", text: "&amp;lt;br&amp;gt;", marks: [{ type: "code" }] },
    { type: "text", text: "x`&lt;br&gt;", marks: [{ type: "code" }] },
  ]);
  expectSavedAsTheSameDocument(document);
  // Outside the code, the spelled break is still the cell's <br>.
  expect(serializeRichdocBody(document)).toContain("``x`&lt;br&gt;`` y<br>z");
});

it.each([
  ["an empty link's address", "[](a&lt;br&gt;b)", "[](a&lt;br&gt;b)"],
  ["code after a link with a backtick", "[y](a`b) `&lt;br&gt;`", "[y](a`b) `&lt;br&gt;`"],
  ["code after an empty link with a backtick", "[](a`b) `&lt;br&gt;`", "[](a`b) `&lt;br&gt;`"],
  [
    "code after an autolink with a backtick",
    "<http://a`b> `&lt;br&gt;`",
    "[http://a&#96;b](http://a`b) `&lt;br&gt;`",
  ],
  [
    "code after a tag with a backtick",
    '<span title="`">a</span> `&lt;br&gt;`',
    '<span title="`">a</span> `&lt;br&gt;`',
  ],
  ["a break after a literal link opener", "x ](`)` `&lt;br&gt;`", "x ](`)` `&lt;br&gt;`"],
  ["code in a link address", "[x](a(`)&lt;br&gt;`)", "[x](a(`)&lt;br&gt;`)"],
  [
    "code in a tag's quoted title",
    '<span title="`>&lt;br&gt;`">x</span>',
    '<span title="`>&lt;br&gt;`">x</span>',
  ],
])("keeps %s in a table cell as written", (_name, cell, written) => {
  const document = parseRichdocMarkdown(`| a |\n|---|\n| ${cell} |\n`);
  expectSavedAsTheSameDocument(document);
  expect(serializeRichdocBody(document).split("\n")[2]).toBe(`| ${written} |`);
});

it("keeps a typed break's spelling in a table cell as text", () => {
  const document = parseRichdocMarkdown("| a |\n|---|\n| a&amp;lt;br&amp;gt;b<br>c |\n");
  const cell = document.content?.[0]?.content?.[1]?.content?.[0];
  expect(cell?.content?.map((block) => block.content)).toEqual([
    [{ type: "text", text: "a&lt;br&gt;b<br>c" }],
  ]);
  expectSavedAsTheSameDocument(document);
  expect(serializeRichdocBody(document)).toContain("| a&amp;lt;br&amp;gt;b<br>c |");
});

it.each([
  ["bold", "**a\\\\**", "a\\", { type: "bold" }],
  ["bold before punctuation", "**a\\\\!**", "a\\!", { type: "bold" }],
  ["italic", "*a\\\\*", "a\\", { type: "italic" }],
  ["strikethrough", "~~a\\\\~~", "a\\", { type: "strike" }],
  ["highlight", "==a\\\\==", "a\\", { type: "highlight" }],
  ["underline", "++a\\\\++", "a\\", { type: "underline" }, "++a\\++"],
  ["a link", "[a\\\\](x)", "a\\", { type: "link", attrs: { href: "x", title: null } }],
])("keeps a backslash in %s inside the mark", (_name, source, text, mark, written = source) => {
  const document = parseRichdocMarkdown(source);
  expect(document.content?.[0]?.content).toEqual([{ type: "text", text, marks: [mark] }]);
  expectSavedAsTheSameDocument(document);
  expect(serializeRichdocBody(document)).toBe(written);
});

it.each(["**a\\\\\nb**", "*a\\\\\nb*", "[a\\\\\nb](x)"])(
  "keeps a backslash before a line break in %j",
  (source) => {
    const saved = serializeRichdocBody(parseRichdocMarkdown(source));
    expect(saved).toContain("\\\\\n");
    expect(serializeRichdocBody(parseRichdocMarkdown(saved))).toBe(saved);
  },
);

it("keeps other escapes in a mark as escapes", () => {
  const document = parseRichdocMarkdown("**a\\$b**");
  expect(document.content?.[0]?.content?.[1]).toEqual({
    type: "escapedPunctuation",
    attrs: { value: "$" },
  });
});

it("keeps a definition and the table after it apart", () => {
  const source = '[x]: u "a\n| b |"\n| c |\n| - |\n| d |';
  const document = parseRichdocMarkdown(source);
  expect(document.content?.map((block) => block.type)).toEqual(["rawBlock", "table"]);
  expect(document.content?.[0]).toEqual({
    type: "rawBlock",
    attrs: { source: '[x]: u "a\n| b |"' },
  });
  expectSavedAsTheSameDocument(document);
});

it("reads an escaped definition as the escape and the link it holds", () => {
  const link = (href: string) => ({
    type: "text",
    text: href,
    marks: [{ type: "link", attrs: { href, title: null } }],
  });
  const escape = (value: string) => ({ type: "escapedPunctuation", attrs: { value } });
  const paragraph = (content: JSONContent[]): JSONContent => ({
    type: "doc",
    content: [{ type: "paragraph", content }],
  });
  expect(parseRichdocMarkdown('\\[x]: https://e.example "kept"')).toEqual(
    paragraph([
      escape("["),
      { type: "text", text: "x]: " },
      link("https://e.example"),
      { type: "text", text: ' "kept"' },
    ]),
  );
  expect(parseRichdocMarkdown("\\[a]: <https://e.example/?q=&#59;>")).toEqual(
    paragraph([escape("["), { type: "text", text: "a]: " }, link("https://e.example/?q=&#59;")]),
  );
  expect(parseRichdocMarkdown("\\[x]: not a definition")).toEqual(
    paragraph([escape("["), { type: "text", text: "x]: not a definition" }]),
  );
  expect(parseRichdocMarkdown("Map\\<K, &#59; V\\>")).toEqual(
    paragraph([
      { type: "text", text: "Map" },
      escape("<"),
      { type: "text", text: "K, &#59; V" },
      escape(">"),
    ]),
  );
});

it.each([
  ["[x]: u", "&#91;"],
  ["[x]: <u> (t)", "&#91;"],
  ["[label]: not a definition", "\\["],
  ["[x]: u\nmore", "\\["],
  ["[^1]: Footnote body.", "\\["],
  ["[x] y", "\\["],
  ["[ ] box", "\\["],
  ["[t](u) is no link", "\\["],
])("saves the text %j at the start of a paragraph with %j", (text, start) => {
  const document: JSONContent = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
  expect(serializeRichdocBody(document).startsWith(start)).toBe(true);
  if (start === "&#91;") expectSavedAsTheSameDocument(document);
});

function markedEmptyLinkRanges(text: string): Array<[number, number]> {
  const probe = new Tokenizer();
  probe.lexer = new Lexer({ ...getDefaults(), tokenizer: probe });
  const ranges: Array<[number, number]> = [];
  for (let at = text.indexOf("[]("); at >= 0; at = text.indexOf("[](", at)) {
    const raw = probe.link(text.slice(at))?.raw;
    if (raw === undefined) {
      at += 1;
    } else {
      ranges.push([at, at + raw.length]);
      at += raw.length;
    }
  }
  return ranges;
}

// The serializer finds links with no text by marked's rule without running
// marked on each remaining suffix. It must read every text as marked does.
it("finds links with no text where marked reads them", () => {
  const corpus = [
    "[]((a)",
    '[](a(b)c "title")',
    '[](a\\(b\\)c "x\\"y")',
    '[](<a(b)> "title")',
    '[](u "title with ) and <K, V>")',
    "[](u (title with ( characters))",
    '[](u "&copy; &#59; &#x3b; &lt;")',
    '<span>before [](u "<K, V>") after</span>',
    '[](u "<K, V>") <span>x</span>',
    "[]( (a)b)",
    `[](u "${"[](".repeat(20)}`,
    `${"[](".repeat(20)}))`,
    `${"[](".repeat(20)})`,
    '[](u\u00a0"t")',
    '[](u \n "t")',
    '[](u\n\n"t")',
    "[](\t\nu\t)",
    'a [](x) b [](y "z") c [](<w>)',
    '[](u "a\\")\\")',
    "[](u 'a\\')\\') tail",
    "[](u (a\\)x\\)) tail",
    '[](u "a\\" ) "b\\" ) x',
  ];
  const generated = generatedEmptyLinkTexts();
  for (const text of [...corpus, ...generated]) {
    expect(emptyLinkRanges(text), JSON.stringify(text)).toEqual(markedEmptyLinkRanges(text));
  }
  // The generated texts vary in length and in how their candidates end.
  const lengths = generated.map((text) => text.length);
  const candidates = generated.reduce((total, text) => total + text.split("[](").length - 1, 0);
  const links = generated.reduce((total, text) => total + markedEmptyLinkRanges(text).length, 0);
  expect(new Set(generated).size).toBeGreaterThan(3850);
  expect(Math.max(...lengths)).toBeGreaterThan(300);
  expect(lengths.filter((length) => length < 20).length).toBeGreaterThan(1000);
  expect(lengths.filter((length) => length >= 100).length).toBeGreaterThan(400);
  expect(links).toBeGreaterThan(4000);
  expect(candidates - links).toBeGreaterThan(6000);
});

// Seeded texts from the pieces of marked's rule, short and long.
function generatedEmptyLinkTexts(): string[] {
  const tokens = [
    "[](",
    "[](",
    "[](",
    "[",
    "]",
    "(",
    ")",
    "<",
    ">",
    '"',
    "'",
    "\\",
    " ",
    "\t",
    "\n",
    "a",
    "u",
    "\u00a0",
    "&#59;",
    '\\"',
    "\\)",
    "\\>",
    "\\\\",
    ")(",
    "\u2028",
    ' "t"',
    " (t)",
    "<a>",
    "))",
  ];
  let seed = 0x2545f491;
  const random = (limit: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
  return Array.from({ length: 4000 }, (_, sample) => {
    const length = sample % 8 === 0 ? 40 + random(160) : 1 + random(24);
    return Array.from({ length }, () => tokens[random(tokens.length)]).join("");
  });
}

function emptyLinkReads(text: string): number {
  const { charAt, charCodeAt } = String.prototype;
  let reads = 0;
  const read = vi.spyOn(String.prototype, "charAt").mockImplementation(function (
    this: string,
    index: number,
  ) {
    reads += 1;
    return Reflect.apply(charAt, this, [index]) as string;
  });
  const code = vi.spyOn(String.prototype, "charCodeAt").mockImplementation(function (
    this: string,
    index: number,
  ) {
    reads += 1;
    return Reflect.apply(charCodeAt, this, [index]) as number;
  });
  try {
    emptyLinkRanges(text);
    return reads;
  } finally {
    read.mockRestore();
    code.mockRestore();
  }
}

it.each([
  ["candidates with no close", "[]("],
  ["candidates in angles", "[](<"],
  ["candidates with a malformed title", '[](u "'],
  ["links", "[](a)"],
  ["links with titles", '[](u "t") '],
  ["links cut at their first unmatched close", "[](a)b)"],
  ["destinations with spaces", "[](a b c"],
])("reads %s in a linear amount of work", (_name, unit) => {
  for (const close of ["", ")", "))"]) {
    const small = emptyLinkReads(unit.repeat(64) + close);
    const large = emptyLinkReads(unit.repeat(128) + close);
    expect(small).toBeGreaterThan(0);
    expect(large, `characters read: ${small} -> ${large}`).toBeLessThan(small * 2.2);
  }
});

it.each([
  ["an open title", (k: number) => `[](${" ".repeat(k)}"${"x".repeat(k)}`],
  ["an open title after a destination", (k: number) => `[](${" \t".repeat(k)}u "${"x".repeat(k)}`],
])("reads %s after long whitespace in a linear amount of work", (_name, text) => {
  const small = emptyLinkReads(text(256));
  const large = emptyLinkReads(text(512));
  expect(small).toBeGreaterThan(0);
  expect(large, `characters read: ${small} -> ${large}`).toBeLessThan(small * 2.2);
});

it("pins marked readings for empty links and definitions", () => {
  const probe = new Tokenizer();
  probe.lexer = new Lexer({ ...getDefaults(), tokenizer: probe });
  const links: Array<[string, string | null]> = [
    ['[](https://e.example "Map<K, &#59; V>") tail', '[](https://e.example "Map<K, &#59; V>")'],
    ["[](<https://e.example/&#59;>) tail", "[](<https://e.example/&#59;>)"],
    ['[](u "a)b") tail', '[](u "a)b")'],
    ["[](a(b)c) tail", "[](a(b)c)"],
    ["[](a)b)", "[](a)"],
    ["[](a b)", null],
    ["[](<a b> 't')", "[](<a b> 't')"],
    ["[](<a) x>)", "[](<a) x>)"],
    ['[](  u \n  "t"  ) tail', '[](  u \n  "t"  )'],
    ["[](u (t)) tail", "[](u (t))"],
    ['[](u "a\\"b" "c")', null],
    ['[](u "a\\"b)', null],
    ['[](u "a\\" ) "x")', '[](u "a\\" )'],
    ["[]()", "[]()"],
    ["[](\\)) tail", "[](\\))"],
    ["[](a\\)b)", "[](a\\)b)"],
    ["[](<a\\>)", null],
    ["[](<a\\\\>)", "[](<a\\\\>)"],
    ["[](u 'a\\'b')", "[](u 'a\\'b')"],
    ['[](u\n"t"\n)', '[](u\n"t"\n)'],
    ['[](u "t"x)', null],
    ["[](a\u00a0b)", "[](a\u00a0b)"],
    ["[](\u00a0u)", "[](\u00a0u)"],
    ["[](\u00a0a)b)", "[](\u00a0a"],
    ['[](a)b) "t")', "[](a)"],
    ["[](a(b)", "[](a(b)"],
    ["[](<>)", "[](<>)"],
    ["[](u (a(b)) x", "[](u (a(b))"],
    ['[](u\t\n\t"t")', '[](u\t\n\t"t")'],
    ['[](u\n\n"t")', null],
    ["[]((a)", "[]((a)"],
    ["[]( (a)b)", "[]( (a)b)"],
    ['[](a\\(b\\)c "x\\"y")', '[](a\\(b\\)c "x\\"y")'],
    ['[](<a(b)> "title")', '[](<a(b)> "title")'],
    ["[](u (title with ( characters))", "[](u (title with ( characters))"],
  ];
  expect(links.map(([source]) => probe.link(source)?.raw ?? null)).toEqual(
    links.map(([, raw]) => raw),
  );
  for (const [source, raw] of links) {
    expect(emptyLinkRanges(source), JSON.stringify(source)).toEqual(
      raw === null ? [] : [[0, raw.length]],
    );
  }
  const definitions: Array<[string, string | null]> = [
    ["[a]: <https://e.example/?q=&#59;>", "[a]: <https://e.example/?q=&#59;>"],
    ['[x]: https://h.example "kept"', '[x]: https://h.example "kept"'],
    ['[x]:\nhttps://e.example\n"t"', '[x]:\nhttps://e.example\n"t"'],
    ["[x]: u\nmore", "[x]: u\n"],
    ["[label]: not a definition", null],
    ["[^1]: Footnote body.", null],
    ["[x]: u 'a\nb'", "[x]: u 'a\nb'"],
    ["[x]: u (t)", "[x]: u (t)"],
    ["   [x]: u", "   [x]: u"],
    ["    [x]: u", null],
    ["[ ]: u", null],
    ["[x\\]]: u", "[x\\]]: u"],
    ['[x]: <a b> "t"', '[x]: <a b> "t"'],
    ['[x]: <https://e.example/a b> "t"', '[x]: <https://e.example/a b> "t"'],
    ['[x]: u "a\\"b"', '[x]: u "a\\"b"'],
    ["[x]: <a>b>", "[x]: <a>b>"],
    ['[x]: u "t" x', null],
    ["[x]: u\n\n", "[x]: u\n\n"],
    ["[x]:", null],
    ["[x]: u 't'\n\nnext", "[x]: u 't'\n\n"],
    ['[x]: u "t"   ', '[x]: u "t"   '],
    ["[x]: u 'a\n\nb'", null],
    ["[x]:\n  \tu", "[x]:\n  \tu"],
    ["[x [y]]: u", null],
    ['[x]: u  \n  "t"', '[x]: u  \n  "t"'],
  ];
  expect(definitions.map(([source]) => probe.def(source)?.raw ?? null)).toEqual(
    definitions.map(([, raw]) => raw),
  );
});

it("reads references between separate raw HTML runs as it reads them outside raw HTML", () => {
  const document = parseRichdocMarkdown(
    "<b>x</b> &#42; &#123; &#92; &#58; &#32; &amp;#92; &amp;amp;#123; <i>y</i> and **real** {{atom:rate 150}} $m$.",
  );
  expect(document).toEqual({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "rawInline", attrs: { source: "<b>x</b>" } },
          { type: "text", text: " * &#123; &#92; &#58; &#32; &#92; &amp;#123; " },
          { type: "rawInline", attrs: { source: "<i>y</i>" } },
          { type: "text", text: " and " },
          { type: "text", marks: [{ type: "bold" }], text: "real" },
          { type: "text", text: " " },
          { type: "inlineAtom", attrs: { atomId: "rate", params: "150", source: "atom:rate 150" } },
          { type: "text", text: " " },
          { type: "mathInline", attrs: { tex: "m" } },
          { type: "text", text: "." },
        ],
      },
    ],
  });
  expectSavedAsTheSameDocument(document);
});

it("saves a table cell holding a real <br> beside raw HTML as the same document", () => {
  const document = parseRichdocMarkdown(
    "| H |\n| --- |\n| a<br>b &#124; &#123; <b>*x*</b> {{atom:a}} |",
  );
  const cell = document.content?.[0]?.content?.[1]?.content?.[0]?.content?.[0]?.content ?? [];
  expect(cell.map((node) => node.text ?? node.type)).toEqual([
    "a<br>b &#124; &#123; ",
    "rawInline",
    " ",
    "inlineAtom",
  ]);
  expectSavedAsTheSameDocument(document);
});

it.each([
  [
    "lines that open blocks",
    [{ type: "text", text: "<b>one\n# two\n- three\n1. four\n> five\n===</b>" }],
  ],
  ["whitespace around lines", [{ type: "text", text: "<b>a   \n    b \t\n\tc</b>" }]],
  [
    "a mark inside it",
    [
      { type: "text", text: "<b>*" },
      { type: "text", marks: [{ type: "bold" }], text: "x" },
      { type: "text", text: "* {{atom:a}}</b>" },
    ],
  ],
  [
    "a link around it",
    [
      {
        type: "text",
        marks: [{ type: "link", attrs: { href: "https://e.example", title: null } }],
        text: "<b>\\* https://in.example</b>",
      },
    ],
  ],
  [
    "angles that are no tag",
    [{ type: "text", text: "Map<K, ; V> *x* {{atom:a}} https://e.example &#59; 3 > 2" }],
  ],
  [
    "a line of spaces that a mark ends",
    [
      { type: "text", marks: [{ type: "bold" }], text: "<pre>one\n   " },
      { type: "text", text: "\ntwo</pre> and " },
      { type: "text", marks: [{ type: "bold" }], text: "real" },
    ],
  ],
])("saves raw HTML with %s as the same text", (_name, content) => {
  expectSavedAsTheSameDocument({ type: "doc", content: [{ type: "paragraph", content }] });
});

function expectStableMarkdownRoundTrip(
  input: string,
  expectedFragments: ExpectedMarkdownFragment[],
): string {
  const once = yDocToMarkdown(markdownToYDoc(input));
  const twice = yDocToMarkdown(markdownToYDoc(once));
  expect(twice).toBe(once);
  for (const fragment of expectedFragments) {
    if (typeof fragment === "string") {
      expect(once).toContain(fragment);
    } else {
      expect(once).toMatch(fragment);
    }
  }
  return once;
}

describe("Y.Doc markdown import/export", () => {
  it.each(["array", "map", "array-map", "map-array"] as const)(
    "round-trips depth-128 canonical %s frontmatter",
    (shape) => {
      for (const leaf of ["leaf", "true", "line one\nline two\n", [], {}]) {
        let value: unknown = leaf;
        for (let depth = 127; depth >= 0; depth -= 1) {
          const array =
            shape === "array" ||
            (shape === "array-map" && depth % 2 === 0) ||
            (shape === "map-array" && depth % 2 === 1);
          value = array ? [value] : { key: value };
        }
        const original = markdownToYDoc("Body remains.\n");
        original.getMap("frontmatter").set("value", value);
        const markdown = yDocToMarkdown(original);
        const restored = markdownToYDoc(markdown);
        try {
          expect(getDohcYDocFrontmatter(restored)).toEqual({ value });
          expect(yDocToMarkdown(restored)).toBe(markdown);
        } finally {
          original.destroy();
          restored.destroy();
        }
      }
    },
  );

  it("keeps malformed and over-parser-limit frontmatter as written, out of the body", () => {
    for (const markdown of [
      `---\nvalue: ${"[".repeat(130)}"depth-limit-leaf"${"]".repeat(130)}\n---\nBody remains.\n`,
      "---\nvalue: [unterminated\n---\nBody remains.\n",
      "---\na:\r\r\n---\nBody remains.\r\n",
      "---\n?\r\r\n---\nBody remains.\r\n",
      "---\n\r\r\na: [\n---\nBody remains.\r\n",
    ]) {
      const restored = markdownToYDoc(markdown);
      try {
        expect(getDohcYDocFrontmatter(restored)).toEqual({});
        expect(yDocBodyJSON(restored)).toEqual({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "Body remains." }] }],
        });
        expect(yDocToMarkdown(restored)).toBe(markdown);
        expect(() => setFrontmatterValue(restored, "title", "Plan")).toThrow(
          FRONTMATTER_EDIT_REFUSED_MESSAGE,
        );
        expect(yDocToMarkdown(restored)).toBe(markdown);
      } finally {
        restored.destroy();
      }
    }
  });

  it.each(frontmatterVectors)(
    "matches the shared frontmatter vector $name",
    ({ name, markdown, expected }) => {
      const doc = markdownToYDoc(markdown);
      expect(getDohcYDocFrontmatter(doc)).toEqual(
        expected === null ? {} : decodeFixtureIntegers(expected),
      );
      // A refused block stays visible as body text. The body writer escapes
      // `&` and fences indented lines, so only plain duplicate-key lines are
      // compared verbatim.
      if (expected === null && name.startsWith("duplicate-")) {
        const output = yDocToMarkdown(doc);
        for (const line of markdown.split("\n").slice(1, -1)) {
          expect(output).toContain(line);
        }
      }
    },
  );

  it("encodes imported frontmatter as JSON-compatible Yjs Any values", () => {
    const vector = frontmatterVectors.find(
      (candidate) => candidate.name === "unsafe-integer-nesting-is-exact",
    );
    expect(vector).toBeDefined();
    const doc = markdownToYDoc(vector!.markdown);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));

    const frontmatter = replica.getMap<unknown>("frontmatter");
    const nested = frontmatter.get("nested");
    const sequence = frontmatter.get("sequence");
    expect(nested).not.toBeInstanceOf(Y.Map);
    expect(sequence).not.toBeInstanceOf(Y.Array);
    expect(nested).toEqual({ exact: 9007199254740993n });
    expect(sequence).toEqual([9007199254740993n]);
    const integers = [
      frontmatter.get("exact"),
      (nested as Record<string, unknown>).exact,
      (sequence as unknown[])[0],
    ];
    for (const integer of integers) {
      expect(typeof integer).toBe("bigint");
      expect(integer).toBe(9007199254740993n);
    }
    expect(getDohcYDocFrontmatter(replica)).toEqual({
      exact: 9007199254740993n,
      nested: { exact: 9007199254740993n },
      sequence: [9007199254740993n],
    });
  });

  it("imports every v1 collection field pipeline vector with exact semantics", () => {
    const imported = markdownToYDoc(pipelineFixtureJson.recordMarkdown);
    const update = Y.encodeStateAsUpdate(imported);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, update);
    const frontmatter = getDohcYDocFrontmatter(replica);
    const replicatedMap = replica.getMap<unknown>("frontmatter");

    expect(update.byteLength).toBeGreaterThan(0);
    expect(new Set(pipelineVectors.map((vector) => vector.field.type))).toEqual(
      new Set([
        "text",
        "number",
        "checkbox",
        "date",
        "select",
        "multi-select",
        "person",
        "relation",
        "url",
      ]),
    );
    for (const type of new Set(pipelineVectors.map((vector) => vector.field.type))) {
      expect(
        new Set(
          pipelineVectors
            .filter((vector) => vector.field.type === type)
            .map((vector) => vector.class),
        ),
        type,
      ).toEqual(new Set(["typical", "edge", "flagged"]));
    }

    for (const vector of pipelineVectors) {
      const expected = decodeFixtureIntegers(vector.expectedSemantic);
      const replicated = replicatedMap.get(vector.fieldName);
      expect(frontmatter[vector.fieldName], vector.name).toEqual(expected);
      expect(replicated, vector.name).toEqual(expected);
      expect(replicated, vector.name).not.toBeInstanceOf(Y.Array);
      expect(replicated, vector.name).not.toBeInstanceOf(Y.Map);
      expect(indexJson(frontmatter[vector.fieldName]), vector.name).toBe(vector.expectedIndexJson);
      expect(utf8Hex(vector.valueYaml), vector.name).toBe(vector.valueYamlUtf8Hex);
    }
  });

  it("round-trips unsupported tagged frontmatter until its raw value changes", () => {
    const vector = frontmatterVectors.find(
      (candidate) => candidate.name === "unsupported-explicit-tag-keeps-raw-value",
    );
    expect(vector).toBeDefined();
    const doc = markdownToYDoc(vector!.markdown);

    expect(yDocToMarkdown(doc)).toBe(`${vector!.markdown}\n`);

    doc.getMap("frontmatter").set("priority", "low");
    const changed = yDocToMarkdown(doc);
    expect(changed).toContain("priority: low");
    expect(changed).not.toContain("!custom high");
  });

  it("rewrites only the frontmatter keys that change", () => {
    const written = [
      "---",
      "# Trip",
      "title:   Lisbon",
      "score: .nan",
      "id: 99999999999999999999",
      "zero: -0",
      "tags:",
      "- a",
      "---",
      "",
      "Body",
      "",
    ].join("\n");
    const doc = markdownToYDoc(written);
    try {
      expect(getDohcYDocFrontmatter(doc)).toEqual({
        id: "99999999999999999999",
        score: ".nan",
        tags: ["a"],
        title: "Lisbon",
        zero: 0,
      });
      expect(yDocToMarkdown(doc)).toBe(written);
      const frontmatter = doc.getMap("frontmatter");
      setFrontmatterValue(doc, "title", "Porto");
      setFrontmatterValue(doc, "status", "booked");
      expect(yDocToMarkdown(doc)).toBe(
        [
          "---",
          "# Trip",
          "title: Porto",
          "score: .nan",
          "id: 99999999999999999999",
          "zero: -0",
          "tags:",
          "- a",
          "status: booked",
          "---",
          "",
          "Body",
          "",
        ].join("\n"),
      );
      frontmatter.set("rating", 5);
      frontmatter.delete("zero");
      frontmatter.delete("tags");
      expect(yDocToMarkdown(doc)).toBe(
        [
          "---",
          "# Trip",
          "title: Porto",
          "score: .nan",
          "id: 99999999999999999999",
          "rating: 5",
          "status: booked",
          "---",
          "",
          "Body",
          "",
        ].join("\n"),
      );
    } finally {
      doc.destroy();
    }
    // A writer that sets the key directly gets the entry in place without the
    // comments above it, because the key no longer holds the item the text was
    // written for.
    const raw = markdownToYDoc(written);
    try {
      raw.getMap("frontmatter").set("title", "Porto");
      expect(yDocToMarkdown(raw)).toBe(written.replace("# Trip\ntitle:   Lisbon", "title: Porto"));
    } finally {
      raw.destroy();
    }
  });

  it.each([
    {
      name: "a deleted key whose name comes back",
      markdown: "---\n# Wi-Fi password\nwifi: hunter2\nbudget: 100\n---\n\nBody",
      deleted: "wifi",
      added: ["wifi", "new"] as const,
      settled: "---\nwifi: new\nbudget: 100\n---\n\nBody\n",
    },
    {
      name: "a deleted key whose value comes back",
      markdown: "---\n# delete before publishing\ndraft: true\ntitle: A\n---\n\nBody",
      deleted: "draft",
      added: ["featured", true] as const,
      settled: "---\ntitle: A\nfeatured: true\n---\n\nBody\n",
    },
  ])(
    "never brings back the comments of $name, whoever writes it",
    ({ markdown, deleted, added, settled }) => {
      for (const write of ["separate", "together", "helper"] as const) {
        const doc = markdownToYDoc(markdown);
        try {
          const frontmatter = doc.getMap("frontmatter");
          const add = () =>
            write === "helper"
              ? setFrontmatterValue(doc, added[0], added[1])
              : frontmatter.set(added[0], added[1]);
          if (write === "together")
            doc.transact(() => {
              frontmatter.delete(deleted);
              add();
            });
          else {
            frontmatter.delete(deleted);
            add();
          }
          expect(yDocToMarkdown(doc), write).toBe(settled);
        } finally {
          doc.destroy();
        }
      }
    },
  );

  it.each([
    ["deep block", `---\ntitle:\n${"- ".repeat(500_000)}Plan\n---\n\n`],
    ["deep flow", `---\ntitle: ${"[".repeat(500_000)}Plan${"]".repeat(500_000)}\n---\n\n`],
    [
      "alias ladder",
      `---\n${Array.from(
        { length: 6 },
        (_, level) =>
          `l${level}: &l${level} [${Array(10)
            .fill(level === 0 ? "x" : `*l${level - 1}`)
            .join(", ")}]`,
      ).join("\n")}\ntitle: Plan\n---\n\n`,
    ],
    ["oversized", `---\ntitle: Plan\npadding: '${"x".repeat(2 * 1024 * 1024)}'\n---\n\n`],
  ])("refuses a hostile frontmatter source: %s", (_name, source) => {
    const doc = markdownToYDoc("---\ntitle: Plan\n---\n\nBody");
    try {
      doc.getMap("meta").set("dohcFrontmatterSource", source);
      expect(() => yDocToMarkdown(doc)).toThrow(FRONTMATTER_EDIT_REFUSED_MESSAGE);
    } finally {
      doc.destroy();
    }
  });

  // A file up to 10 MiB can carry frontmatter that would copy gigabytes if
  // the loader expanded it. The loader refuses each one within the test's
  // default timeout.
  it.each([
    [
      "tag directive",
      `---\n%TAG !e! tag:${"x".repeat(1 << 20)}\n--- # x\na: [${"!e!x a, ".repeat(140_000)}a]\n---\n`,
    ],
    [
      "nested anchors",
      `---\ns: &s "${"x".repeat(1_900_000)}"\nv: ${"&a [".repeat(128)}${Array(256).fill("*s").join(", ")}${"]".repeat(128)}\n---\n`,
    ],
    [
      "aliases of a long string",
      `---\ns: &s "${"x".repeat(2_000_000)}"\nv: [${Array(256).fill("*s").join(", ")}]\n---\n`,
    ],
    ["bare carriage return", '---\na: "x\ry"\n---\n'],
  ])("refuses frontmatter that would expand past its budgets: %s", (_name, markdown) => {
    expect(loadMarkdownFrontmatter(markdown)).toBeUndefined();
  });

  it("never brings back a comment when a key deleted on another device returns", () => {
    const base = markdownToYDoc("---\n# x note\nx: 1\n# y note\ny: 2\nz:   3\n---\n\nBody");
    const [a, b] = [new Y.Doc(), new Y.Doc()];
    try {
      for (const device of [a, b]) Y.applyUpdate(device, Y.encodeStateAsUpdate(base));
      a.getMap("frontmatter").delete("x");
      b.getMap("frontmatter").delete("y");
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
      expect(a.getMap("meta").get("dohcFrontmatterSource")).toMatch(/# x note[\s\S]*# y note/);
      for (const key of ["x", "y"]) a.getMap("frontmatter").set(key, "new");
      expect(yDocToMarkdown(a)).toBe("---\nx: new\ny: new\nz:   3\n---\n\nBody\n");
    } finally {
      base.destroy();
      a.destroy();
      b.destroy();
    }
  });

  it("refuses property edits when the frontmatter is written on one line", () => {
    const flow = "---\n# Keep\n{a: 1, b: .nan}\n---\n\nBody\n";
    expect(markdownFrontmatterEditsRefused(flow)).toBe(true);
    expect(markdownFrontmatterEditsRefused("---\n  {a: 1}\n---\n")).toBe(true);
    expect(markdownFrontmatterEditsRefused("---\na: {b: 1}\n---\n")).toBe(false);
    expect(markdownFrontmatterEditsRefused("---\n? [a, b]\n: 1\n---\n")).toBe(false);
    const doc = markdownToYDoc(flow);
    const block = markdownToYDoc("---\na: 1\n---\n\nBody");
    try {
      expect(frontmatterEditsRefused(doc)).toBe(true);
      expect(frontmatterEditsRefused(block)).toBe(false);
      expect(yDocToMarkdown(doc)).toBe(flow);
    } finally {
      doc.destroy();
      block.destroy();
    }
  });

  it.each([
    "&root {a: 1, b: .nan}",
    "!!map {a: 1, b: .nan}",
    "!<tag:yaml.org,2002:map> &root {a: 1, b: .nan}",
    "&root !custom\n{a: 1, b: .nan}",
    "{\n a: 1,\n b: .nan\n}",
    ": note\na: 1\nb: .nan",
    "&root {}",
  ])("refuses edits to unsplittable frontmatter: %s", (yaml) => {
    const markdown = `---\n${yaml}\n---\n\nBody\n`;
    const doc = markdownToYDoc(markdown);
    try {
      expect(markdownFrontmatterEditsRefused(markdown)).toBe(true);
      expect(frontmatterEditsRefused(doc)).toBe(true);
      expect(yDocToMarkdown(doc)).toBe(markdown);
    } finally {
      doc.destroy();
    }
  });

  it.each(["a\r: [", "a\r\r: ["])(
    "keeps unreadable keys containing carriage returns: %s",
    (yaml) => {
      const markdown = `---\n${yaml}\n---\n\nBody\n`;
      const doc = markdownToYDoc(markdown);
      try {
        expect(yDocToMarkdown(doc)).toBe(markdown);
      } finally {
        doc.destroy();
      }
    },
  );

  it("keeps an empty frontmatter block until a key arrives and drops a block whose keys all go", () => {
    const empty = markdownToYDoc("---\n---\n\nBody");
    const removed = markdownToYDoc("---\nz: 1\ntitle: Plan\n---\n\nBody");
    try {
      expect(yDocToMarkdown(empty)).toBe("---\n---\n\nBody\n");
      empty.getMap("frontmatter").set("title", "Plan");
      expect(yDocToMarkdown(empty)).toBe("---\ntitle: Plan\n---\n\nBody\n");
      removed.getMap("frontmatter").delete("z");
      removed.getMap("frontmatter").delete("title");
      expect(yDocToMarkdown(removed)).toBe("Body\n");
    } finally {
      empty.destroy();
      removed.destroy();
    }
  });

  it.each([
    "---\npriority: !custom foreign\n---\n\n",
    "---\npriority: !custom high\n---\n\ninjected body\n",
  ])("refuses forged frontmatter source %s", (prefix) => {
    const doc = markdownToYDoc("---\npriority: !custom high\n---\n\nReal body");
    doc.getMap("meta").set("dohcFrontmatterSource", prefix);
    try {
      if (prefix.includes("injected body"))
        expect(() => yDocToMarkdown(doc)).toThrow(FRONTMATTER_EDIT_REFUSED_MESSAGE);
      else expect(yDocToMarkdown(doc)).toBe("---\npriority: high\n---\n\nReal body\n");
    } finally {
      doc.destroy();
    }
  });

  it.each([
    {
      name: "out-of-safe-range integer",
      source: "9007199254740993",
      value: 9007199254740993n,
    },
    {
      name: "out-of-int64 integral float",
      source: "1e20",
      value: 1e20,
    },
  ])("seeds and settles $name without changing its text or numeric kind", ({ source, value }) => {
    const input = ["---", `exact: ${source}`, "status: open", "---", "", "# Body"].join("\n");
    const doc = markdownToYDoc(input);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));

    expect(getDohcYDocFrontmatter(replica).exact).toBe(value);
    replica.getMap("frontmatter").set("status", "closed");
    const settled = yDocToMarkdown(replica);

    expect(settled).toContain(`exact: ${source}`);
    expect(getDohcYDocFrontmatter(markdownToYDoc(settled)).exact).toBe(value);
  });

  it("round-trips CRLF richdoc frontmatter through the internal line-ending hint", () => {
    const input = [
      "---",
      "id: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      "done: false",
      "priority: 3",
      "status: open",
      "---",
      "",
      "# Body",
      "",
      "body text",
      "",
    ].join("\r\n");
    const doc = markdownToYDoc(input);

    expect(doc.getMap("meta").get("dohcMarkdownCrlf")).toBe(true);
    expect(getDohcYDocMeta(doc)).toEqual({
      schemaVersion: 1,
      contentKind: undefined,
    });
    expect(getDohcYDocFrontmatter(doc)).toMatchObject({
      done: false,
      priority: 3,
      status: "open",
    });
    expect(yDocToMarkdown(doc)).toBe(input);
  });

  it.each(["a\r&#32;b", "a\r&#9;b", "- a\r\tb"])(
    "ends a line at a lone carriage return before reading %j",
    (markdown) => {
      const body = (source: string) =>
        getDohcYDocBodyFragment(markdownToYDoc(source)).toJSON() as unknown;

      expect(body(markdown)).toEqual(body(markdown.replace("\r", "\n")));
    },
  );

  it.each([
    {
      type: "blockquote",
      content: [{ type: "paragraph", content: [{ type: "text", text: "    x" }] }],
    },
    {
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [{ type: "paragraph", content: [{ type: "text", text: " x" }] }],
        },
      ],
    },
    {
      type: "callout",
      attrs: { calloutType: "note", fold: "", title: "" },
      content: [{ type: "paragraph", content: [{ type: "text", text: "    x" }] }],
    },
    {
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "a" }] },
            {
              type: "callout",
              attrs: { calloutType: "note", fold: "", title: "" },
              content: [{ type: "paragraph", content: [{ type: "text", text: "    x" }] }],
            },
          ],
        },
      ],
    },
  ])("reads back the space it writes as a reference after a marker: %j", (block) => {
    const doc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(
      getDohcProseMirrorSchema(),
      { type: "doc", content: [block] },
      getDohcYDocBodyFragment(doc),
    );

    expect(getDohcYDocBodyFragment(markdownToYDoc(yDocToMarkdown(doc))).toJSON()).toEqual(
      getDohcYDocBodyFragment(doc).toJSON(),
    );
  });

  it.each(["> &#32;h | b\n> --- | ---\n> &#32;c | d", "> &#32;x\n> ==="])(
    "keeps a reference after a quote marker as text outside a paragraph: %j",
    (markdown) => {
      expect(JSON.stringify(getDohcYDocBodyFragment(markdownToYDoc(markdown)).toJSON())).toContain(
        "&#32;",
      );
    },
  );

  it.each([
    ["> a\n    &#32;b", "<blockquote><paragraph>a\n&#32;b</paragraph></blockquote>"],
    [
      "> > a\n> &#32;b",
      "<blockquote><blockquote><paragraph>a\n&#32;b</paragraph></blockquote></blockquote>",
    ],
    [
      "> - a\n> &#32;b",
      "<blockquote><bulletlist><listitem><paragraph>a\n&#32;b</paragraph></listitem></bulletlist></blockquote>",
    ],
    [
      "> - a\n>   &#32;b",
      "<blockquote><bulletlist><listitem><paragraph>a\n b</paragraph></listitem></bulletlist></blockquote>",
    ],
    [
      "- > &#32;x",
      "<bulletlist><listitem><paragraph></paragraph><blockquote><paragraph> x</paragraph></blockquote></listitem></bulletlist>",
    ],
  ])("reads a reference after the markers its line holds: %j", (markdown, body) => {
    expect(getDohcYDocBodyFragment(markdownToYDoc(markdown)).toJSON()).toBe(body);
  });

  it("keeps comment-only frontmatter as an empty map and as the text written", () => {
    const input = ["---", "# metadata", "", "---", "# Body", ""].join("\n");
    const doc = markdownToYDoc(input);

    expect(getDohcYDocFrontmatter(doc)).toEqual({});
    expect(yDocToMarkdown(doc)).toBe(input);
  });

  it("round-trips hostile frontmatter keys as own data properties", () => {
    const input = [
      "---",
      "__proto__: top-proto",
      "constructor: top-constructor",
      "prototype: top-prototype",
      "nested:",
      "  __proto__: nested-proto",
      "  constructor: nested-constructor",
      "  prototype: nested-prototype",
      "sequence:",
      "  - __proto__: sequence-proto",
      "    constructor: sequence-constructor",
      "    prototype: sequence-prototype",
      "---",
      "# Body",
    ].join("\n");
    const source = markdownToYDoc(input);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
    const frontmatter = getDohcYDocFrontmatter(doc);
    const nested = frontmatter.nested as Record<string, unknown>;
    const sequenceEntry = (frontmatter.sequence as Record<string, unknown>[])[0]!;

    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(Object.hasOwn(frontmatter, key)).toBe(true);
      expect(Object.hasOwn(nested, key)).toBe(true);
      expect(Object.hasOwn(sequenceEntry, key)).toBe(true);
    }
    expect(frontmatter.__proto__).toBe("top-proto");
    expect(nested.__proto__).toBe("nested-proto");
    expect(sequenceEntry.__proto__).toBe("sequence-proto");
    expect(Object.getPrototypeOf(frontmatter)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(nested)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(sequenceEntry)).toBe(Object.prototype);

    const settled = yDocToMarkdown(doc);
    const roundTripped = getDohcYDocFrontmatter(markdownToYDoc(settled));
    expect(roundTripped).toEqual(frontmatter);
  });

  it("preserves isolated __proto__ keys through shared frontmatter maps", () => {
    const source = markdownToYDoc(
      [
        "---",
        "nested:",
        "  __proto__: nested-value",
        "sequence:",
        "  - __proto__: sequence-value",
        "---",
        "# Body",
      ].join("\n"),
    );
    const received = new Y.Doc();
    try {
      expect(source.getMap("frontmatter").get("nested")).toBeInstanceOf(Y.Map);
      const sequence = source.getMap("frontmatter").get("sequence") as Y.Array<unknown>;
      expect(sequence).toBeInstanceOf(Y.Array);
      expect(sequence.get(0)).toBeInstanceOf(Y.Map);
      Y.applyUpdate(received, Y.encodeStateAsUpdate(source));
      const frontmatter = getDohcYDocFrontmatter(received);
      expect(frontmatter).toEqual({
        nested: { ["__proto__"]: "nested-value" },
        sequence: [{ ["__proto__"]: "sequence-value" }],
      });
      const reimported = markdownToYDoc(yDocToMarkdown(received));
      try {
        expect(getDohcYDocFrontmatter(reimported)).toEqual(frontmatter);
      } finally {
        reimported.destroy();
      }
    } finally {
      source.destroy();
      received.destroy();
    }
  });

  it("keeps an unsafe integer as Yjs Any beside a constructor-keyed map", () => {
    const vector = frontmatterVectors.find(
      (candidate) => candidate.name === "constructor-map-and-unsafe-integer-share-array",
    );
    expect(vector).toBeDefined();
    const source = markdownToYDoc(vector!.markdown);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
    const sequence = doc.getMap<unknown>("frontmatter").get("sequence");

    expect(sequence).toBeInstanceOf(Y.Array);
    expect((sequence as Y.Array<unknown>).get(0)).toBeInstanceOf(Y.Map);
    const integer = (sequence as Y.Array<unknown>).get(1);
    expect(integer).toBeInstanceOf(Y.Map);
    expect(integer).not.toBeInstanceOf(Y.Text);
    expect((integer as Y.Map<unknown>).get("$dohcBigInt")).toBe(9007199254740993n);
    expect(getDohcYDocFrontmatter(doc).sequence).toEqual([
      { constructor: "hostile-constructor" },
      9007199254740993n,
    ]);
    expect(yDocToMarkdown(doc)).toContain("9007199254740993");
  });

  it("degrades a foreign frontmatter Y.Text to its string instead of throwing", () => {
    const doc = markdownToYDoc("---\ntitle: ok\n---\nbody\n");
    const planted = new Y.Text();
    doc.getMap<unknown>("frontmatter").set("planted", planted);
    planted.insert(0, "not a number");

    expect(getDohcYDocFrontmatter(doc).planted).toBe("not a number");
    expect(() => yDocToMarkdown(doc)).not.toThrow();
  });

  it("escapes literal keys spelled like the bigint sentinel on the shared branch", () => {
    const vector = frontmatterVectors.find(
      (candidate) => candidate.name === "literal-shared-bigint-key-map-survives-the-shared-branch",
    );
    expect(vector).toBeDefined();
    const source = markdownToYDoc(vector!.markdown);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
    const sequence = doc.getMap<unknown>("frontmatter").get("sequence");

    expect(sequence).toBeInstanceOf(Y.Array);
    const literal = (sequence as Y.Array<unknown>).get(1);
    expect(literal).toBeInstanceOf(Y.Map);
    expect((literal as Y.Map<unknown>).get("$$dohcBigInt")).toBe(9007199254740993n);
    const expectedSequence: Record<string, unknown>[] = [
      { constructor: "hostile-constructor" },
      { $dohcBigInt: 9007199254740993n },
    ];
    expect(getDohcYDocFrontmatter(doc).sequence).toEqual(expectedSequence);

    const settled = yDocToMarkdown(doc);
    expect(settled).toContain("$dohcBigInt");
    expect(settled).not.toContain("$$dohcBigInt");
    expect(getDohcYDocFrontmatter(markdownToYDoc(settled))).toEqual(getDohcYDocFrontmatter(doc));
  });

  it("keeps hostile keys in unsupported tagged frontmatter mappings", () => {
    const input = [
      "---",
      "tagged: !custom",
      "  __proto__: tagged-proto",
      "  constructor: tagged-constructor",
      "  prototype: tagged-prototype",
      "---",
      "# Body",
    ].join("\n");
    const source = markdownToYDoc(input);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
    const tagged = getDohcYDocFrontmatter(doc).tagged as Record<string, unknown>;

    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(Object.hasOwn(tagged, key)).toBe(true);
    }
    expect(Object.getPrototypeOf(tagged)).toBe(Object.prototype);

    doc.getMap("frontmatter").set("changed", true);
    const settled = getDohcYDocFrontmatter(markdownToYDoc(yDocToMarkdown(doc)));
    const settledTagged = settled.tagged as Record<string, unknown>;
    expect(settled.changed).toBe(true);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(Object.hasOwn(settledTagged, key)).toBe(true);
    }
  });

  it("keeps literal punctuation and explicit escapes byte-stable", () => {
    const input = "internal_name [label] and \\*literal asterisks\\*\n";
    expect(yDocToMarkdown(markdownToYDoc(input))).toBe(input);
  });

  it("keeps malformed frontmatter visible instead of dropping it", () => {
    const input = ["---", "id: atom_1", "bad: [unclosed", "---", "# Body"].join("\n");

    const doc = markdownToYDoc(input);
    const output = yDocToMarkdown(doc);

    expect(getDohcYDocFrontmatter(doc)).toEqual({});
    expect(output).toContain("id: atom_1");
    expect(output).toContain("bad: [unclosed");
    expect(output).toContain("# Body");
  });

  it("keeps scalar and array frontmatter-looking blocks visible", () => {
    for (const [input, content] of [
      [["---", "just a divider", "---", "# Body"].join("\n"), "just a divider"],
      [["---", "null", "---", "# Body"].join("\n"), "null"],
      [["---", "- one", "---", "# Body"].join("\n"), "- one"],
    ] as const) {
      const doc = markdownToYDoc(input);
      const output = yDocToMarkdown(doc);

      expect(getDohcYDocFrontmatter(doc)).toEqual({});
      expect(output).toContain(content);
      expect(output).toMatch(/^\*\*\*/);
      expect(output).toContain("# Body");
    }
  });

  it("preserves website source files as plain text instead of markdown prose", () => {
    const input = [
      "---",
      "id: views.workspace.src.app",
      "---",
      "",
      'import React from "react"',
      "",
      "export default function App() {",
      "  return <main>{items.map((item) => <span>{item}</span>)}</main>",
      "}",
    ].join("\n");

    const doc = plainTextToYDoc(input);
    const output = yDocToMarkdown(doc);

    expect(getDohcYDocMeta(doc)).toMatchObject({ contentKind: "plain-text" });
    expect(output).toBe(input);
  });

  it("keeps an existing blank separator between frontmatter and rich markdown body", () => {
    const input = ["---", "id: note-1", "---", "", "", "# Plan", ""].join("\n");
    expect(yDocToMarkdown(markdownToYDoc(input))).toBe(input);
  });

  it("preserves retired document-computation syntax as inert markdown", () => {
    const input = [
      "Retired expressions stay literal: {{formula:SUM(hours)}} and {= 1 + 2}.",
      "",
      "```query",
      "from tasks",
      "```",
      "",
      "```dohc-query",
      "sum(hours)",
      "```",
      "",
    ].join("\n");

    expect(yDocToMarkdown(markdownToYDoc(input))).toBe(input);
  });

  it("preserves task lists instead of degrading them to plain bullets", () => {
    const input = ["- [ ] migrate rich collab", "- [x] keep checked state"].join("\n");
    const output = yDocToMarkdown(markdownToYDoc(input));
    expect(output).toContain("- [ ] migrate rich collab");
    expect(output).toContain("- [x] keep checked state");
    expect(yDocToMarkdown(markdownToYDoc(output))).toBe(output);
  });

  it("covers CommonMark block and inline constructs without semantic loss", () => {
    const input = [
      "# ATX heading",
      "",
      "Setext heading",
      "--------------",
      "",
      "---",
      "",
      "> Quote level one",
      ">",
      "> - quoted bullet",
      "",
      "1. ordered",
      "2. ordered again",
      "   - nested bullet",
      "",
      "A paragraph with **bold**, *emphasis*, ***both***, `code`,",
      '[a link](https://example.com), and ![diagram](assets/diagram.png "Architecture").',
      // Backslashes in image attributes are escaped on serialization so
      // source meaning survives the rich editor round-trip.
      'Backslash image: ![diagram \\ one](assets\\diagram.png "Title \\ one").',
      "",
      "```ts",
      "const answer = 42",
      "```",
    ].join("\n");

    expectStableMarkdownRoundTrip(input, [
      "# ATX heading",
      "## Setext heading",
      "---",
      "> Quote level one",
      "> - quoted bullet",
      "1. ordered",
      "2. ordered again",
      "- nested bullet",
      "**bold**",
      "*emphasis*",
      "***both***",
      "`code`",
      "[a link](https://example.com)",
      '![diagram](assets/diagram.png "Architecture")',
      '![diagram \\\\ one](assets\\\\diagram.png "Title \\\\ one")',
      "```ts\nconst answer = 42\n```",
    ]);
  });

  it("preserves CommonMark escaped punctuation instead of dropping literal characters", () => {
    expectStableMarkdownRoundTrip(
      [
        "\\# not a heading",
        "1\\. not an ordered list",
        "\\* not a bullet",
        "literal \\*not emphasis* and \\[not a link](/somewhere)",
        "\\`not code`",
      ].join("\n"),
      [
        "\\# not a heading",
        "1\\. not an ordered list",
        "\\* not a bullet",
        "literal \\*not emphasis*",
        "\\[not a link](/somewhere)",
        "\\`not code`",
      ],
    );
  });

  it("decodes numeric block entities once without changing code", () => {
    expectStableMarkdownRoundTrip("literal &amp;#35; and `&#35;`", [
      "literal &amp;#35; and `&#35;`",
    ]);
  });

  it("decodes encoded ampersands once without changing code content", () => {
    for (const encoded of ["&#38;#35;", "&AMP;#35;"]) {
      const doc = markdownToYDoc(`literal ${encoded}`);
      expect(yDocBodyJSON(doc).content?.[0]?.content?.[0]?.text).toBe("literal &#35;");
      expect(yDocToMarkdown(doc)).toBe("literal &amp;#35;\n");
    }

    expectStableMarkdownRoundTrip("`&#38;#35;` and `&AMP;#35;`", ["`&#38;#35;` and `&AMP;#35;`"]);
    expectStableMarkdownRoundTrip("```txt\n&#38;#35;\n&AMP;#35;\n&#35;\n```", [
      "&#38;#35;",
      "&AMP;#35;",
      "&#35;",
    ]);
  });

  it("leaves Markdown-escaped entity ampersands for the parser", () => {
    for (const [markdown, tail] of [
      [String.raw`\&#35;` + "\n", "#35;"],
      [String.raw`\&amp;#35;` + "\n", "amp;#35;"],
    ]) {
      const doc = markdownToYDoc(markdown);
      expect(yDocBodyJSON(doc).content?.[0]?.content).toMatchObject([
        { type: "escapedPunctuation", attrs: { value: "&" } },
        { type: "text", text: tail },
      ]);
      expect(yDocToMarkdown(doc)).toBe(markdown);
      expect(yDocToMarkdown(markdownToYDoc(markdown))).toBe(markdown);
    }

    expect(yDocToMarkdown(markdownToYDoc(String.raw`\\&#35;`))).toBe(`${String.raw`\\#`}\n`);
    expect(yDocToMarkdown(markdownToYDoc(String.raw`\\&amp;#35;`))).toBe(
      `${String.raw`\\&amp;#35;`}\n`,
    );
  });

  it("matches the locked parser numeric-reference digit limits", () => {
    for (const encoded of ["&#0000038;#35;", "&#x000026;#35;"]) {
      const doc = markdownToYDoc(`literal ${encoded}`);
      expect(yDocBodyJSON(doc).content?.[0]?.content?.[0]?.text).toBe("literal &#35;");
    }

    for (const encoded of ["&#00000038;#35;", "&#x0000026;#35;"]) {
      const doc = markdownToYDoc(`literal ${encoded}`);
      expect(yDocBodyJSON(doc).content?.[0]?.content?.[0]?.text).toBe(`literal ${encoded}`);
    }
  });

  it("reads other punctuation references as their character only inside a tag the text holds", () => {
    const text = (markdown: string) =>
      parseRichdocMarkdown(markdown).content?.[0]?.content?.[0]?.text;
    expect(text("a &#42; &#92; &#123; &#58; &#32;b &#8203; &#x5C;")).toBe(
      "a * &#92; &#123; &#58; &#32;b &#8203; &#x5C;",
    );
    expect(text("&lt;b&gt;&#92;&#123;&#58;&#32;&#9;&lt;/b&gt; &#123;")).toBe(
      "<b>\\{: \t</b> &#123;",
    );
    // Outside a tag such a reference stays the text it spells, so a save
    // cannot turn it into an atom, a link, or an escape.
    expectSavedAsTheSameDocument(
      parseRichdocMarkdown("see &#123;&#123;atom:x}} https&#58;//x.example &#92;*"),
    );
  });

  it("does not reuse a sentinel produced by a numeric reference", () => {
    const doc = markdownToYDoc("protected &#35; literal &#57346;");

    expect(yDocBodyJSON(doc).content?.[0]?.content?.[0]?.text).toBe("protected # literal &#57346;");
  });

  it("preserves protected entities inside angle autolinks", () => {
    const url = "https://example.test/a&#35;b";
    const body = yDocBodyJSON(markdownToYDoc(`<${url}>`));
    const text = body.content?.[0]?.content?.[0];

    expect(text?.text).toBe(url);
    expect(text?.marks?.find((mark) => mark.type === "link")?.attrs?.href).toBe(url);
    expect(yDocToMarkdown(markdownToYDoc(`<${url}>`))).toContain("&#35;");
  });

  it("decodes protected entities outside actual angle autolinks", () => {
    const encodedUrl = "https://example.test/a&#35;b";
    const decodedUrl = "https://example.test/a#b";
    const link = yDocBodyJSON(markdownToYDoc(`[label](<${encodedUrl}>)`));
    expect(link.content?.[0]?.content?.[0]?.marks?.[0]?.attrs?.href).toBe(decodedUrl);

    const image = yDocBodyJSON(markdownToYDoc(`![alt](<${encodedUrl}>)`));
    expect(image.content?.[0]?.type).toBe("paragraph");
    expect(image.content?.[0]?.content?.[0]?.attrs?.src).toBe(decodedUrl);

    const title = yDocBodyJSON(markdownToYDoc(`[label](https://example.test "<${encodedUrl}>")`));
    expect(title.content?.[0]?.content?.[0]?.marks?.[0]?.attrs?.title).toBe(`<${decodedUrl}>`);

    const identicalLabel = yDocBodyJSON(markdownToYDoc(`[${encodedUrl}](${encodedUrl})`));
    const identicalText = identicalLabel.content?.[0]?.content?.[0];
    expect(identicalText?.text).toBe(decodedUrl);
    expect(identicalText?.marks?.[0]?.attrs?.href).toBe(decodedUrl);

    const equalTextAndHref = yDocBodyJSON(
      markdownToYDoc('[https://example.test](https://example.test "title &#35;")'),
    );
    expect(equalTextAndHref.content?.[0]?.content?.[0]?.marks?.[0]?.attrs?.title).toBe("title #");

    const escaped = yDocBodyJSON(markdownToYDoc(`\\<${encodedUrl}>`));
    expect(JSON.stringify(escaped)).toContain(encodedUrl);
  });

  it("preserves protected entities in bare GFM autolinks", () => {
    const url = "www.example.test/a&#35;b";
    const body = yDocBodyJSON(markdownToYDoc(url));
    const text = body.content?.[0]?.content?.[0];

    expect(text?.text).toBe(url);
    expect(text?.marks?.[0]?.attrs?.href).toBe(`http://${url}`);
  });

  it("reserves an entity sentinel when the source uses every BMP private-use character", () => {
    const privateUse = Array.from({ length: 0xf8ff - 0xe002 + 1 }, (_, index) =>
      String.fromCodePoint(0xe002 + index),
    ).join("");
    const body = yDocBodyJSON(markdownToYDoc(`${privateUse}&#35;`));

    expect(body.content?.[0]?.content?.map((node) => node.text ?? "").join("")).toBe(
      `${privateUse}#`,
    );

    const sourceToken = "\uE000DOHC_PARSE_0\uE001";
    const collision = yDocBodyJSON(markdownToYDoc(`${sourceToken}&#35;`));
    expect(collision.content?.[0]?.content?.map((node) => node.text ?? "").join("")).toBe(
      `${sourceToken}#`,
    );
  });

  it("serializes protected characters when the Y.Doc uses every BMP private-use character", () => {
    const privateUse = Array.from({ length: 0xf8ff - 0xe002 + 1 }, (_, index) =>
      String.fromCodePoint(0xe002 + index),
    ).join("");
    const markdown = yDocToMarkdown(
      yDocFromBody([
        {
          type: "paragraph",
          content: [{ type: "text", text: `${privateUse}*` }],
        },
      ]),
    );

    expect(markdown).toContain(privateUse);
    expect(markdown).not.toContain("DOHCCHARACTER");
  });

  it("keeps leading-whitespace entities literal inside code", () => {
    const inline = markdownToYDoc("`before\n&#32;space\n&#9;tab`");
    expect(yDocBodyJSON(inline).content?.[0]?.content?.[0]?.text).toContain("&#32;space");
    expect(yDocBodyJSON(inline).content?.[0]?.content?.[0]?.text).toContain("&#9;tab");

    const fenced = markdownToYDoc("```txt\n&#32;space\n&#9;tab\n```");
    expect(yDocBodyJSON(fenced).content?.[0]?.content?.[0]?.text).toBe("&#32;space\n&#9;tab");
    expectStableMarkdownRoundTrip("```txt\n&#32;space\n&#9;tab\n```", ["&#32;space", "&#9;tab"]);
  });

  it("restores parse sentinels in node and mark attributes", () => {
    const doc = markdownToYDoc(
      [
        '[link](https://example.com/a&#35;b "title &#38;#35;")',
        "",
        '![image](assets/a&#35;b.png "image &AMP;#35;")',
        "",
        "inline $x=&#35;1$ and $y=&#38;#35;2$",
        "",
        "$$x=&#35;1$$",
        "",
        "$$y=&#38;#35;2$$",
        "",
        "```lang&#35;",
        "raw entity",
        "```",
        "",
        "```lang&#38;#35;",
        "encoded ampersand",
        "```",
      ].join("\n"),
    );
    const body = yDocBodyJSON(doc);
    const link = body.content?.[0]?.content?.[0]?.marks?.find((mark) => mark.type === "link");
    expect(link?.attrs).toMatchObject({
      href: "https://example.com/a#b",
      title: "title &#35;",
    });
    expect(body.content?.[1]?.type).toBe("paragraph");
    const image = body.content?.[1]?.content?.[0];
    expect(image?.type).toBe("image");
    expect(image?.attrs).toMatchObject({
      src: "assets/a#b.png",
      title: "image &#35;",
    });
    const inlineMath = body.content?.[2]?.content?.filter((node) => node.type === "mathInline");
    expect(inlineMath?.map((node) => node.attrs?.tex)).toEqual(["x=&#35;1", "y=&#38;#35;2"]);
    const blockMath = body.content?.filter((node) => node.type === "mathBlock");
    expect(blockMath?.map((node) => node.attrs?.tex)).toEqual(["x=&#35;1", "y=&#38;#35;2"]);
    const codeBlocks = body.content?.filter((node) => node.type === "codeBlock");
    expect(codeBlocks?.map((node) => node.attrs?.language)).toEqual(["lang&#35;", "lang&#38;#35;"]);
    expect(yDocToMarkdown(doc)).toContain("```lang&#35;\nraw entity\n```");
    expect(yDocToMarkdown(doc)).toContain("```lang&#38;#35;\nencoded ampersand\n```");
    expect(JSON.stringify(body)).not.toMatch(/[\uE002-\uF8FF]/u);
  });

  it("keeps block-escape entities literal in raw custom-node attributes", () => {
    const markdown = [
      "[[foo&#35;bar|label &#38;#35;]]",
      "",
      "{{atom:one&#35;two mode=&#38;#35;}}",
      "",
      "> [!note&#35;kind] Title &#38;#35;",
      "> body",
      "",
    ].join("\n");
    const body = yDocBodyJSON(markdownToYDoc(markdown));

    expect(body.content?.[0]?.content?.[0]).toMatchObject({
      type: "wikilink",
      attrs: {
        target: "foo&#35;bar",
        label: "label &#38;#35;",
      },
    });
    expect(body.content?.[1]?.content?.[0]).toMatchObject({
      type: "inlineAtom",
      attrs: {
        atomId: "one&#35;two",
        params: "mode=&#38;#35;",
        source: "atom:one&#35;two mode=&#38;#35;",
      },
    });
    expect(body.content?.[2]).toMatchObject({
      type: "callout",
      attrs: {
        calloutType: "note&#35;kind",
        title: "Title &#38;#35;",
      },
    });
    expect(yDocToMarkdown(markdownToYDoc(markdown))).toBe(markdown);
  });

  it("sanitizes image schemes after restoring attribute entities", () => {
    for (const source of [
      "dohc&#45;file://workspace/secret.png",
      "custom&#46;scheme:secret.png",
      "custom&#43;scheme:secret.png",
    ]) {
      const doc = markdownToYDoc(`![image](${source})`);
      const paragraph = yDocBodyJSON(doc).content?.[0];
      expect(paragraph?.type).toBe("paragraph");
      expect(paragraph?.content?.[0]?.attrs?.src).toBe("");
      expect(yDocToMarkdown(doc)).toBe("![image]()\n");
    }
  });

  it("keeps literal block openers as paragraph text after a rich-document reopen", () => {
    const openers = [
      ["- not a bullet", "\\- not a bullet"],
      ["   - indented literal bullet", "&#32;  \\- indented literal bullet"],
      ["    four-space literal paragraph", "&#32;   four-space literal paragraph"],
      ["\tleading tab literal paragraph", "&#9;leading tab literal paragraph"],
      ["+ not a bullet", "\\+ not a bullet"],
      ["# not a heading", "\\# not a heading"],
      ["> not a quote", "&gt; not a quote"],
      ["1. not an ordered item", "1\\. not an ordered item"],
      ["1) not an ordered item", "1\\) not an ordered item"],
      ["123456789) still literal", "123456789\\) still literal"],
      ["---", "\\---"],
      ["***", "\\***"],
      ["* * *", "\\* * *"],
      ["_ _ _", "\\_ _ _"],
      ["___", "\\___"],
      ["```ts", "\\```ts"],
      ["~~~ts", "\\~~~ts"],
      ["$$not a math block$$", "\\$\\$not a math block$$"],
      ["[label]: not a definition", "\\[label]: not a definition"],
      ["![alt](not-an-image)", "!\\[alt](not-an-image)"],
    ] as const;
    const body: JSONContent[] = [
      ...openers.map(([text]) => ({
        type: "paragraph",
        content: [{ type: "text", text }],
      })),
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "-" },
                  { type: "text", text: " nested literal" },
                ],
              },
            ],
          },
          {
            type: "listItem",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "[x] literal checked box" }] },
            ],
          },
          {
            type: "listItem",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "[X] literal checked box" }] },
            ],
          },
          {
            type: "listItem",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "[ ] literal checkbox" }] },
            ],
          },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "before" },
          { type: "hardBreak" },
          { type: "text", text: "- after a hard break" },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "- marked text is already safe", marks: [{ type: "bold" }] },
        ],
      },
    ];

    const once = yDocToMarkdown(yDocFromBody(body));
    for (const [, expected] of openers) expect(once).toContain(expected);
    expect(once).toContain("- \\- nested literal");
    expect(once).toContain("- \\[ ] literal checkbox");
    expect(once).toContain("- \\[x] literal checked box");
    expect(once).toContain("- \\[X] literal checked box");
    expect(once).toContain("before  \n\\- after a hard break");
    expect(once).toContain("**- marked text is already safe**");

    const reopened = markdownToYDoc(once);
    const reopenedBody = yDocBodyJSON(reopened);
    expect(reopenedBody.content?.slice(0, openers.length).map((node) => node.type)).toEqual(
      openers.map(() => "paragraph"),
    );
    expect(reopenedBody.content?.at(openers.length)?.content).toHaveLength(4);
    expect(yDocToMarkdown(reopened)).toBe(once);
  });

  it("keeps marked leading indentation as paragraph text after a rich-document reopen", () => {
    const once = yDocToMarkdown(
      yDocFromBody([
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "\tmarked tab",
              marks: [{ type: "italic" }],
            },
          ],
        },
      ]),
    );

    expect(once).toBe("&#9;*marked tab*\n");
    const reopened = markdownToYDoc(once);
    expect(yDocBodyJSON(reopened).content?.[0]?.type).toBe("paragraph");
    expect(yDocToMarkdown(reopened)).toBe(once);
  });

  it("keeps indentation split across marked runs as paragraph text after a rich-document reopen", () => {
    const once = yDocToMarkdown(
      yDocFromBody([
        {
          type: "paragraph",
          content: [
            { type: "text", text: "   ", marks: [{ type: "italic" }] },
            { type: "text", text: " marked spaces", marks: [{ type: "bold" }] },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "   " },
            { type: "text", text: "\tmarked tab", marks: [{ type: "italic" }] },
          ],
        },
      ]),
    );

    expect(once).toBe("&#32;   **marked spaces**\n\n&#32;  \t*marked tab*\n");
    const reopened = markdownToYDoc(once);
    expect(yDocBodyJSON(reopened).content?.map((node) => node.type)).toEqual([
      "paragraph",
      "paragraph",
    ]);
    expect(yDocToMarkdown(reopened)).toBe(once);
  });

  it("keeps marked block openers after an inline newline as paragraph text", () => {
    const once = yDocToMarkdown(
      yDocFromBody([
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "before\n# heading text",
              marks: [{ type: "italic" }],
            },
          ],
        },
      ]),
    );

    expect(once).toBe("*before\n&#35; heading text*\n");
    const reopened = markdownToYDoc(once);
    expect(yDocBodyJSON(reopened).content).toEqual([
      {
        type: "paragraph",
        content: [{ type: "text", text: "before\n# heading text", marks: [{ type: "italic" }] }],
      },
    ]);
    expect(yDocToMarkdown(reopened)).toBe(once);
  });

  it("keeps setext lines inside multiline paragraphs", () => {
    for (const [source, expected] of [
      ["before\n===", "before\n&#61;==\n"],
      ["before\n--", "before\n&#45;-\n"],
    ]) {
      const once = yDocToMarkdown(
        yDocFromBody([
          {
            type: "paragraph",
            content: [{ type: "text", text: source }],
          },
        ]),
      );
      expect(once).toBe(expected);
      const reopened = markdownToYDoc(once);
      expect(yDocBodyJSON(reopened).content?.map((node) => node.type)).toEqual(["paragraph"]);
      expect(yDocToMarkdown(reopened)).toBe(once);
    }

    const ordinary = ["before", "==x", "x=y", "a|b", "---|text", "one | two"].join("\n");
    expect(
      yDocToMarkdown(
        yDocFromBody([
          {
            type: "paragraph",
            content: [{ type: "text", text: ordinary }],
          },
        ]),
      ),
    ).toBe(`${ordinary}\n`);

    for (const [source, expected] of [
      ["before\n\t===", "before\n&#9;===\n"],
      ["before\n \t===", "before\n&#32;\t===\n"],
    ]) {
      const once = yDocToMarkdown(
        yDocFromBody([
          {
            type: "paragraph",
            content: [{ type: "text", text: source }],
          },
        ]),
      );
      expect(once).toBe(expected);
      const reopened = markdownToYDoc(once);
      expect(yDocBodyJSON(reopened).content?.map((node) => node.type)).toEqual(["paragraph"]);
      expect(yDocToMarkdown(reopened)).toBe(once);
    }
  });

  it("encodes CR and starts a new Markdown line only after LF", () => {
    for (const [source, expected] of [
      ["before\r---\rnext", "before&#13;---&#13;next\n"],
      ["before\r\n---\r\nnext", "before&#13;\n---&#13;\nnext\n"],
    ]) {
      const once = yDocToMarkdown(
        yDocFromBody([
          {
            type: "paragraph",
            content: [{ type: "text", text: source }],
          },
        ]),
      );
      expect(once).toBe(expected);
      const reopened = markdownToYDoc(once);
      expect(yDocBodyJSON(reopened).content?.map((node) => node.type)).toEqual(["paragraph"]);
      expect(yDocBodyJSON(reopened).content?.[0]?.content?.[0]?.text).toBe(source);
      expect(yDocToMarkdown(reopened)).toBe(once);
    }

    const markedSource = "before\r\n---\r\nnext";
    const markedOnce = yDocToMarkdown(
      yDocFromBody([
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: markedSource,
              marks: [{ type: "italic" }],
            },
          ],
        },
      ]),
    );
    const markedReopened = markdownToYDoc(markedOnce);
    const markedText = yDocBodyJSON(markedReopened).content?.[0]?.content;
    expect(markedText?.map((node) => node.text).join("")).toBe(markedSource);
    expect(
      markedText
        ?.filter((node) => node.text !== "\n")
        .every((node) => node.marks?.some((mark) => mark.type === "italic")),
    ).toBe(true);
    expect(yDocToMarkdown(markedReopened)).toBe(markedOnce);
  });

  it("keeps representative marked multiline block openers in one paragraph", () => {
    const sourceText = [
      "before",
      "===",
      "# heading",
      "- list",
      "1. ordered",
      "---",
      "```backtick fence",
      "~~~tilde fence",
      "$$math$$",
      "[label]: definition",
    ].join("\n");
    const once = yDocToMarkdown(
      yDocFromBody([
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: sourceText,
              marks: [{ type: "italic" }],
            },
          ],
        },
      ]),
    );

    for (const escaped of [
      "&#35;",
      "&#61;",
      "&#45;",
      "&#46;",
      "&#96;",
      "&#126;",
      "&#36;",
      "&#91;",
    ]) {
      expect(once).toContain(escaped);
    }
    const reopened = markdownToYDoc(once);
    const reopenedBody = yDocBodyJSON(reopened);
    expect(reopenedBody.content?.map((node) => node.type)).toEqual(["paragraph"]);
    const reopenedCharacters = reopenedBody.content?.[0]?.content?.flatMap((node) => {
      const value =
        node.type === "escapedPunctuation" ? String(node.attrs?.value ?? "") : (node.text ?? "");
      return Array.from(value)
        .filter((character) => character !== "\n")
        .map((character) => ({
          character,
          marks: node.marks?.map((mark) => mark.type) ?? [],
        }));
    });
    expect(reopenedCharacters).toEqual(
      Array.from(sourceText)
        .filter((character) => character !== "\n")
        .map((character) => ({ character, marks: ["italic"] })),
    );
    expect(yDocToMarkdown(reopened)).toBe(once);
  });

  it("escapes line breaks inside inline markdown node attributes", () => {
    const output = yDocToMarkdown(
      yDocFromBody([
        {
          type: "paragraph",
          content: [
            {
              type: "image",
              attrs: {
                alt: "alt\ntext",
                src: "assets/a\nb.png",
                title: "title\r\nquote",
              },
            },
            { type: "text", text: " " },
            { type: "escapedPunctuation", attrs: { value: "\n" } },
          ],
        },
      ]),
    );

    expect(output).toBe('![alt\\ntext](assets/a\\nb.png "title\\r\\nquote") \\\\n\n');
  });

  it("keeps a workspace-relative image byte-identical through the round-trip", () => {
    const input = '![alt](assets/pic.png "t")\n';
    const once = yDocToMarkdown(markdownToYDoc(input));
    expect(once).toBe(input);
    expect(yDocToMarkdown(markdownToYDoc(once))).toBe(input);
  });

  // The image is inline. Tiptap's paragraph hands back a lone image bare, which
  // left an invalid document that an editor rewrote when it bound the body.
  it.each([
    ["at the top level", '![alt text](assets/pic.png "Title")\n'],
    ["inside a quote", '> ![alt text](assets/pic.png "Title")\n'],
  ])("keeps a standalone image in a paragraph %s", (_where, markdown) => {
    const doc = markdownToYDoc(markdown);
    try {
      const root = yXmlFragmentToProseMirrorRootNode(
        getDohcYDocBodyFragment(doc),
        getDohcProseMirrorSchema(),
      );
      expect(() => root.check()).not.toThrow();
      let image: JSONContent | undefined;
      root.descendants((node, _pos, parent) => {
        if (node.type.name !== "image") return;
        expect(parent?.type.name).toBe("paragraph");
        image = node.toJSON() as JSONContent;
      });
      expect(image?.attrs).toEqual({ src: "assets/pic.png", alt: "alt text", title: "Title" });
      expect(yDocToMarkdown(doc)).toBe(markdown);
    } finally {
      doc.destroy();
    }
  });

  it("round-trips a relative image path containing spaces via angle brackets", () => {
    const input = "![alt](<my folder/pic 1.png>)\n";
    const once = yDocToMarkdown(markdownToYDoc(input));
    expect(once).toBe(input);
    expect(yDocToMarkdown(markdownToYDoc(once))).toBe(input);
  });

  it("strips unsafe image protocols while PRESERVING relative parent-traversal (lossless), http, and relative images", () => {
    expectStableMarkdownRoundTrip(
      [
        "![relative](assets/diagram.png)",
        "![remote](https://example.com/diagram.png)",
        "![bad](javascript:alert)",
        "![case-variant](JavaScript:alert)",
        "![data](data:image/svg+xml;base64,PHN2Zz4=)",
        // CONTRACT: forward-slash `..` traversal is now preserved verbatim —
        // agents author upward-relative asset links (global-folder attachments).
        // Rendering containment lives in the resolver, not the sanitizer.
        "![parent](../secret/diagram.png)",
        "![escape](../../outside.png)",
        "![absolute](/etc/diagram.png)",
        "![protocol-relative](//evil.example.com/diagram.png)",
      ].join("\n"),
      [
        "![relative](assets/diagram.png)",
        "![remote](https://example.com/diagram.png)",
        "![bad]()",
        "![case-variant]()",
        "![data]()",
        "![parent](../secret/diagram.png)",
        "![escape](../../outside.png)",
        "![absolute]()",
        "![protocol-relative]()",
      ],
    );
    expect(
      yDocToMarkdown(
        yDocFromBody([
          {
            type: "paragraph",
            content: [
              {
                type: "image",
                attrs: { alt: "split", src: "java\nscript:alert", title: null },
              },
            ],
          },
        ]),
      ),
    ).toBe("![split]()\n");
    // Backslash traversal (a Windows-style `..\secret\pic.png`) stays blocked:
    // backslashes are folded to '/' before the check and a `..` backslash path
    // is never legitimate authored markdown (unlike a forward-slash `../`,
    // which is now preserved above). Driven through the node attrs directly so
    // the raw backslashes reach the sanitizer verbatim.
    expect(
      yDocToMarkdown(
        yDocFromBody([
          {
            type: "paragraph",
            content: [
              {
                type: "image",
                attrs: { alt: "backslash", src: "..\\secret\\pic.png", title: null },
              },
            ],
          },
        ]),
      ),
    ).toBe("![backslash]()\n");
  });

  const IMAGE_SRC_CONTRACT: ReadonlyArray<{ src: string; markdown: string }> = [
    { src: "assets/pic.png", markdown: "![x](assets/pic.png)" },
    { src: "./assets/pic.png", markdown: "![x](./assets/pic.png)" },
    // Kept — forward-slash parent traversal, losslessly: the global-folder
    // attachment mode authors exactly this. Containment is downstream (the
    // resolver refuses to serve an escaping path; the export drops it).
    { src: "../assets/pic.png", markdown: "![x](../assets/pic.png)" },
    { src: "../../outside.png", markdown: "![x](../../outside.png)" },
    { src: "https://example.com/x.png", markdown: "![x](https://example.com/x.png)" },
    { src: "http://example.com/x.png", markdown: "![x](http://example.com/x.png)" },
    // Dropped — every non-http(s) scheme, however obfuscated.
    { src: "javascript:alert(1)", markdown: "![x]()" },
    { src: "JavaScript:alert(1)", markdown: "![x]()" },
    { src: "java\nscript:alert(1)", markdown: "![x]()" },
    { src: "data:image/svg+xml;base64,PHN2Zz4=", markdown: "![x]()" },
    { src: "file:///etc/passwd", markdown: "![x]()" },
    { src: "dohc-file://ws/x.png", markdown: "![x]()" },
    { src: "/etc/pic.png", markdown: "![x]()" },
    { src: "//evil.example.com/x.png", markdown: "![x]()" },
    // Dropped — backslash-obfuscated traversal (never authored markdown).
    { src: "..\\secret\\pic.png", markdown: "![x]()" },
    { src: "a\\..\\..\\b.png", markdown: "![x]()" },
    { src: "", markdown: "![x]()" },
    { src: "   ", markdown: "![x]()" },
  ];

  it("pins the image-src contract through this package's adapter", () => {
    for (const { src, markdown } of IMAGE_SRC_CONTRACT) {
      expect(
        yDocToMarkdown(
          yDocFromBody([
            {
              type: "paragraph",
              content: [{ type: "image", attrs: { alt: "x", src, title: null } }],
            },
          ]),
        ),
      ).toBe(`${markdown}\n`);
    }
  });

  it("covers GFM tables, task lists, and strikethrough", () => {
    expectStableMarkdownRoundTrip(
      [
        "| Metric | Value |",
        "| --- | ---: |",
        "| apples | 10 |",
        "| oranges | 2 |",
        "",
        "- [ ] write the migration",
        "- [x] keep completed work visible",
        "",
        "~~obsolete note~~",
      ].join("\n"),
      [
        "| Metric  | Value |",
        "| ------- | -----: |",
        "| apples  | 10    |",
        "| oranges | 2     |",
        "- [ ] write the migration",
        "- [x] keep completed work visible",
        "~~obsolete note~~",
      ],
    );
  });

  describe("table row heights", () => {
    const table = [
      "| Metric | Value |",
      "| ------ | ----- |",
      "| apples | 10    |",
      "| pears  | 4     |",
    ].join("\n");
    const rowHeight = (doc: Y.Doc, index: number): unknown => {
      const rows = yDocBodyJSON(doc).content?.find((node) => node.type === "table")?.content ?? [];
      return rows[index]?.attrs?.height ?? null;
    };
    const resizeRow = (doc: Y.Doc, index: number, height: unknown): void => {
      const table = getDohcYDocBodyFragment(doc)
        .toArray()
        .find((node) => node instanceof Y.XmlElement && node.nodeName === "table") as Y.XmlElement;
      (table.get(index) as Y.XmlElement).setAttribute("height", height as string);
    };

    it("writes a resized row above its table and reads it back byte-stable", () => {
      const doc = markdownToYDoc(`# Sizes\n\n${table}\n\nAfter.\n`);
      resizeRow(doc, 1, 84);
      resizeRow(doc, 2, 120);
      const once = yDocToMarkdown(doc);
      expect(once).toBe(
        `# Sizes\n\n<!-- dohc:table row-heights=1:84,2:120 -->\n${table}\n\nAfter.\n`,
      );
      const reopened = markdownToYDoc(once);
      expect([0, 1, 2].map((index) => rowHeight(reopened, index))).toEqual([null, 84, 120]);
      expect(yDocToMarkdown(reopened)).toBe(once);
    });

    it("writes no annotation for a table nobody resized", () => {
      expect(yDocToMarkdown(markdownToYDoc(table))).not.toContain("<!--");
    });

    it("accepts the attribute forms the Rust projector accepts and omits the rest", () => {
      for (const [height, expected] of [
        ["120", "row-heights=1:120"],
        [" 7 ", "row-heights=1:7"],
        [84.5, null],
        [0, null],
        [-84, null],
        [2 ** 53, null],
        ["84px", null],
        [true, null],
      ] as const) {
        const doc = markdownToYDoc(table);
        resizeRow(doc, 1, height);
        const once = yDocToMarkdown(doc);
        if (expected) {
          expect(once, String(height)).toContain(expected);
        } else {
          expect(once, String(height)).not.toContain("<!--");
        }
      }
    });

    it("keeps an external cell edit beside the heights it was written with", () => {
      const edited = markdownToYDoc(
        `<!-- dohc:table row-heights=1:84 -->\n${table.replace("apples", "plums ")}`,
      );
      expect(rowHeight(edited, 1)).toBe(84);
      expect(yDocToMarkdown(edited)).toContain("| plums  | 10    |");
    });

    it("skips rows the table does not have and heights that are not positive", () => {
      const doc = markdownToYDoc(`<!-- dohc:table row-heights=9:84,1:0,2:5 -->\n${table}`);
      expect([1, 2].map((index) => rowHeight(doc, index))).toEqual([null, 5]);
      expect(yDocToMarkdown(doc)).toBe(`<!-- dohc:table row-heights=2:5 -->\n${table}\n`);
    });

    it("accepts a blank line between the annotation and its table", () => {
      const doc = markdownToYDoc(`<!-- dohc:table row-heights=1:84 -->\n\n${table}`);
      expect(rowHeight(doc, 1)).toBe(84);
    });

    it("applies inside a blockquote and stays literal inside a code fence", () => {
      const quoted = markdownToYDoc(
        `> <!-- dohc:table row-heights=1:84 -->\n${table.replaceAll(/^/gmu, "> ")}`,
      );
      const quote = yDocBodyJSON(quoted).content?.[0];
      expect(quote?.type).toBe("blockquote");
      expect(quote?.content?.[0]?.content?.[1]?.attrs?.height).toBe(84);
      expect(yDocToMarkdown(quoted)).toContain(
        "> <!-- dohc:table row-heights=1:84 -->\n> | Metric",
      );

      const fenced = "```\n<!-- dohc:table row-heights=1:84 -->\n| A |\n| --- |\n| a |\n```\n";
      const fencedDoc = markdownToYDoc(fenced);
      expect(yDocBodyJSON(fencedDoc).content?.map((node) => node.type)).toEqual(["codeBlock"]);
      expect(yDocToMarkdown(fencedDoc)).toBe(fenced);
    });

    it.each([
      ["# After", "heading", "After"],
      ["<!-- ordinary -->", "rawBlock", "<!-- ordinary -->"],
      ["```\nfenced\n```", "codeBlock", "fenced"],
      ["- item", "bulletList", "item"],
    ])("keeps the block right after an annotated table: %j", (following, type, text) => {
      for (const cell of ["apples", "`a|b`"]) {
        const doc = markdownToYDoc(
          `<!-- dohc:table row-heights=1:84 -->\n${table.replace("apples", cell)}\n${following}`,
        );
        const blocks = yDocBodyJSON(doc).content ?? [];
        expect(
          blocks.map((node) => node.type),
          cell,
        ).toEqual(["table", type]);
        expect(JSON.stringify(blocks[1]), cell).toContain(text);
        expect(rowHeight(doc, 1), cell).toBe(84);
      }
    });

    it("accepts a header row without pipes and a header cell with a pipe in code", () => {
      for (const header of ["A", "| `a|b` | B |"]) {
        const doc = markdownToYDoc(
          `<!-- dohc:table row-heights=1:84 -->\n${header}\n${header === "A" ? "| --- |\na" : "| --- | --- |\n| c | d |"}\n# After`,
        );
        expect(
          yDocBodyJSON(doc).content?.map((node) => node.type),
          header,
        ).toEqual(["table", "heading"]);
        expect(rowHeight(doc, 1), header).toBe(84);
      }
    });

    // Regular-expression runs stand in for parser work: every block rule in
    // marked is one, so re-lexing the rest of the document shows up here.
    const regExpRuns = (parse: () => void): number => {
      const exec = RegExp.prototype.exec;
      let runs = 0;
      const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (
        this: RegExp,
        value: string,
      ) {
        runs += 1;
        return Reflect.apply(exec, this, [value]) as RegExpExecArray | null;
      });
      try {
        parse();
        return runs;
      } finally {
        spy.mockRestore();
      }
    };

    it("rejects orphan annotations without lexing the rest of the document", () => {
      const measure = (annotations: number): number =>
        regExpRuns(() => {
          const doc = markdownToYDoc(
            `${Array(annotations).fill("<!-- dohc:table row-heights=1:84 -->").join("\n")}\nNot a table.`,
          );
          expect(getDohcYDocBodyFragment(doc).length).toBe(2);
          doc.destroy();
        });
      const small = measure(32);
      const large = measure(64);
      expect(large, `regular-expression runs: ${small} -> ${large}`).toBeLessThan(small * 2.5);
    });

    it("parses a run of annotated tables without lexing the rest of the document", () => {
      const measure = (tables: number): number =>
        regExpRuns(() => {
          const doc = markdownToYDoc(
            Array(tables).fill(`<!-- dohc:table row-heights=1:84 -->\n${table}`).join("\n"),
          );
          const blocks = yDocBodyJSON(doc).content ?? [];
          expect(blocks.map((node) => node.type)).toEqual(Array(tables).fill("table"));
          expect(blocks.every((block) => block.content?.[1]?.attrs?.height === 84)).toBe(true);
          doc.destroy();
        });
      const small = measure(32);
      const large = measure(64);
      expect(large, `regular-expression runs: ${small} -> ${large}`).toBeLessThan(small * 2.5);
    });

    it("keeps a list item whose first block is an annotated table", () => {
      const input = [
        "- <!-- dohc:table row-heights=1:84 -->",
        "  | A | B |",
        "  | --- | --- |",
        "  | a | b |",
        "- second item",
      ].join("\n");
      const doc = markdownToYDoc(input);
      const list = yDocBodyJSON(doc).content?.[0];
      expect(list?.type).toBe("bulletList");
      expect(list?.content?.map((item) => item.content?.map((block) => block.type))).toEqual([
        ["paragraph", "table"],
        ["paragraph"],
      ]);
      expect(list?.content?.[0]?.content?.[1]?.content?.[1]?.attrs?.height).toBe(84);
    });

    it("leaves an annotation that no table follows as an ordinary comment", () => {
      const doc = markdownToYDoc("<!-- dohc:table row-heights=1:84 -->\nNot a table.");
      expect(yDocBodyJSON(doc).content?.map((node) => node.type)).toEqual([
        "rawBlock",
        "paragraph",
      ]);
    });
  });

  it("keeps one blank separator between a table and a following nested list", () => {
    const input = [
      "---",
      "status: open",
      "---",
      "",
      "| Metric | Value |",
      "| ------ | ----- |",
      "| apples | 10    |",
      "",
      "- parent",
      "  - nested with **bold** and [details](https://example.com)",
      "",
    ].join("\n");

    const doc = markdownToYDoc(input);
    expect(yDocBodyJSON(doc).content?.map((node) => node.type)).toEqual(["table", "bulletList"]);
    expect(yDocToMarkdown(doc)).toBe(input);
  });

  it("ends a table at a row with more cells than its header so no cell text disappears", () => {
    for (const input of [
      "| a | b |\n|---|---|\n| c | d | hidden |\n",
      "a | b\n--- | ---\nc | d\ne | f | hidden\n",
      "> | a | b |\n> |---|---|\n> | c | d | hidden |\n",
      "- [ ] task\n  | a | b |\n  |---|---|\n  | c | d | hidden |\n",
      "| a | b |\n|---|---|\n| `c|x` | d | hidden |\n",
      // A code-span pipe in the header sends the importer to the raw text,
      // where the code span in the row splits too.
      "| `a|b` | c |\n|---|---|---|\n| x | `y|z` | hidden |\n",
    ]) {
      expect(yDocToMarkdown(markdownToYDoc(input)), JSON.stringify(input)).toContain("hidden");
    }
  });

  it("keeps link reference definitions as the file spells them", () => {
    for (const definitions of [
      'Hello\n\n[x]: https://h.example "kept"\n',
      '[x]: https://a.example\n[x]: https://b.example "kept"\n',
    ]) {
      expect(expectStableMarkdownRoundTrip(definitions, [])).toBe(definitions);
    }
    expect(
      yDocBodyJSON(markdownToYDoc('Hello[](https://h.example "kept")\n')).content?.[0],
    ).toEqual({
      type: "paragraph",
      content: [{ type: "text", text: 'Hello[](https://h.example "kept")' }],
    });
    expect(
      yDocBodyJSON(markdownToYDoc("[docs](https://example.com)\n")).content?.[0]?.content?.[0],
    ).toMatchObject({ text: "docs", marks: [{ type: "link" }] });
  });

  it("keeps repeated definitions of one label in linear work", () => {
    const repeats = 10_000;
    const hasOwn = vi.spyOn(Object, "hasOwn");
    try {
      const doc = markdownToYDoc("[x]: /a\n".repeat(repeats));
      expect(yDocBodyJSON(doc).content).toEqual([
        { type: "rawBlock", attrs: { source: "[x]: /a\n".repeat(repeats).trimEnd() } },
      ]);
      // One check for each definition, with room for the rest of the import.
      expect(hasOwn.mock.calls.length).toBeLessThan(10 * repeats);
    } finally {
      hasOwn.mockRestore();
    }
    const body = yDocBodyJSON(markdownToYDoc("See [docs][x].\n\n[x]: https://example.com\n"));
    expect(body.content).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "See " },
          { type: "rawInline", attrs: { source: "[docs][x]" } },
          { type: "text", text: "." },
        ],
      },
      { type: "rawBlock", attrs: { source: "[x]: https://example.com" } },
    ]);
  });

  it("still reads an empty extra cell and a pipe inside inline code as one table", () => {
    for (const [input, rows] of [
      [
        "| a | b |\n|---|---|\n| c | d |  |\n",
        [
          ["a", "b"],
          ["c", "d"],
        ],
      ],
      [
        "| a | b |\n|---|---|\n| `c|x` | d |\n",
        [
          ["a", "b"],
          ["c|x", "d"],
        ],
      ],
    ] as const) {
      const table = yDocBodyJSON(markdownToYDoc(input)).content?.[0];
      expect(table?.type, input).toBe("table");
      expect(
        table?.content?.map((row) =>
          row.content?.map((cell) => cell.content?.[0]?.content?.[0]?.text ?? ""),
        ),
      ).toEqual(rows);
    }
  });

  it("escapes literal table-cell pipes before computing column widths", () => {
    const doc = yDocFromBody([
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableHeader",
                content: [{ type: "paragraph", content: [{ type: "text", text: "Value" }] }],
              },
              {
                type: "tableHeader",
                content: [{ type: "paragraph", content: [{ type: "text", text: "Other" }] }],
              },
            ],
          },
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                content: [{ type: "paragraph", content: [{ type: "text", text: "left | right" }] }],
              },
              {
                type: "tableCell",
                content: [{ type: "paragraph", content: [{ type: "text", text: "stable" }] }],
              },
            ],
          },
        ],
      },
    ]);

    expect(yDocToMarkdown(doc)).toBe(
      [
        "| Value         | Other  |",
        "| ------------- | ------ |",
        "| left \\| right | stable |",
        "",
      ].join("\n"),
    );
  });

  it("pads table columns to the references and empty links a cell writes", () => {
    const row = (type: string, text: string) => ({
      type: "tableRow",
      content: [{ type, content: [{ type: "paragraph", content: [{ type: "text", text }] }] }],
    });
    const doc = yDocFromBody([
      {
        type: "table",
        content: [
          row("tableHeader", "head"),
          row("tableCell", "a b"),
          row("tableCell", "x\ry"),
          row("tableCell", "[](a&b)"),
        ],
      },
    ]);

    expect(yDocToMarkdown(doc)).toBe(
      ["| head     |", "| -------- |", "| a&#160;b |", "| x&#13;y  |", "| [](a&b)  |", ""].join(
        "\n",
      ),
    );
  });

  it("promotes a headerless table first row instead of inserting a blank row", () => {
    const doc = yDocFromBody([
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                content: [{ type: "paragraph", content: [{ type: "text", text: "first" }] }],
              },
              {
                type: "tableCell",
                content: [{ type: "paragraph", content: [{ type: "text", text: "row" }] }],
              },
            ],
          },
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                content: [{ type: "paragraph", content: [{ type: "text", text: "second" }] }],
              },
              {
                type: "tableCell",
                content: [{ type: "paragraph", content: [{ type: "text", text: "row" }] }],
              },
            ],
          },
        ],
      },
    ]);

    expect(yDocToMarkdown(doc)).toBe(
      ["| first  | row |", "| ------ | --- |", "| second | row |", ""].join("\n"),
    );
  });

  it("projects multi-block table cells with a GFM inline break and no controls", () => {
    const output = yDocToMarkdown(
      yDocFromBody([
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "H" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "first" }],
                    },
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "second" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]),
    );

    expect(output).toBe(
      ["| H               |", "| --------------- |", "| first<br>second |", ""].join("\n"),
    );
    expect(output).not.toContain("\u001F");
    expect(output).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u);
  });

  it("writes each block of a multi-block table cell as that block, keeping a nested table's text", () => {
    const paragraph = (text: string): JSONContent => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    });
    const cell = (type: string, content: JSONContent[]): JSONContent => ({ type, content });
    const block = (middle: JSONContent) =>
      cell("tableCell", [paragraph("first"), middle, paragraph("last")]);
    const output = yDocToMarkdown(
      yDocFromBody([
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: ["Quote", "Callout", "Numbered", "Table"].map((name) =>
                cell("tableHeader", [paragraph(name)]),
              ),
            },
            {
              type: "tableRow",
              content: [
                block({ type: "blockquote", content: [paragraph("quoted")] }),
                block({
                  type: "callout",
                  attrs: { calloutType: "note", fold: "", title: "" },
                  content: [paragraph("inside")],
                }),
                block({
                  type: "orderedList",
                  attrs: { start: 1 },
                  content: [{ type: "listItem", content: [paragraph("item")] }],
                }),
                block({
                  type: "table",
                  content: [
                    { type: "tableRow", content: [cell("tableHeader", [paragraph("cell")])] },
                  ],
                }),
              ],
            },
          ],
        },
      ]),
    );

    expect(output.split("\n")[2]).toBe(
      "| first<br>> quoted<br>last | first<br>> [!note]<br>> inside<br>last | first<br>1. item<br>last | first<br>\\| cell \\|<br>\\| ---- \\|<br>last |",
    );
  });

  it("writes a table cell's blocks with the block before them and their parents, as the engine does", () => {
    const paragraph = (text = ""): JSONContent => ({
      type: "paragraph",
      ...(text ? { content: [{ type: "text", text }] } : {}),
    });
    const cell = (...middle: JSONContent[]): JSONContent => ({
      type: "tableCell",
      content: [paragraph("first"), ...middle, paragraph("last")],
    });
    const output = yDocToMarkdown(
      yDocFromBody([
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: ["Code", "Empty", "Numbered", "Task"].map((name) => ({
                type: "tableHeader",
                content: [paragraph(name)],
              })),
            },
            {
              type: "tableRow",
              content: [
                cell({
                  type: "blockquote",
                  content: [
                    {
                      type: "codeBlock",
                      attrs: { language: "js" },
                      content: [{ type: "text", text: "x" }],
                    },
                  ],
                }),
                cell(paragraph(), paragraph()),
                cell({
                  type: "orderedList",
                  attrs: { start: 1 },
                  content: [{ type: "listItem", content: [paragraph(" one")] }],
                }),
                cell({
                  type: "taskList",
                  content: [
                    { type: "taskItem", attrs: { checked: true }, content: [paragraph(" done")] },
                  ],
                }),
              ],
            },
          ],
        },
      ]),
    );

    expect(output.split("\n")[2]).toBe(
      "| first<br>> ```js<br>> x<br>> ```<br>last | first<br><br>&nbsp;<br>last | first<br>1. &#32;one<br>last | first<br>- [x] &#32;done<br>last |",
    );
  });

  it("writes a code block in a multi-block table cell as the engine does", () => {
    const paragraph = (text = ""): JSONContent => ({
      type: "paragraph",
      ...(text ? { content: [{ type: "text", text }] } : {}),
    });
    const code = (text: string, language = ""): JSONContent => ({
      type: "codeBlock",
      attrs: { language },
      ...(text ? { content: [{ type: "text", text }] } : {}),
    });
    const cell = (...middle: JSONContent[]): JSONContent => ({
      type: "tableCell",
      content: [paragraph("first"), ...middle, paragraph("last")],
    });
    const output = yDocToMarkdown(
      yDocFromBody([
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: ["Lines", "Empty", "List", "Callout"].map((name) => ({
                type: "tableHeader",
                content: [paragraph(name)],
              })),
            },
            {
              type: "tableRow",
              content: [
                cell(code("a\n\n\nb")),
                cell(code(""), paragraph()),
                cell({
                  type: "bulletList",
                  content: [{ type: "listItem", content: [paragraph("one"), code("x")] }],
                }),
                cell({
                  type: "callout",
                  attrs: { calloutType: "note", fold: "", title: "" },
                  content: [code("y ``` z", "lang`tick")],
                }),
              ],
            },
          ],
        },
      ]),
    );

    expect(output.split("\n")[2]).toBe(
      "| first<br>`a`<br><br><br>`b`<br>last | first<br><br><br>last | first<br>- one<br>```<br>x<br>```<br>last | first<br>> [!note]<br>> ~~~lang`tick<br>> y ``` z<br>> ~~~<br>last |",
    );
  });

  it("projects a multiline fenced code block in a table cell as legal inline content", () => {
    const once = yDocToMarkdown(
      yDocFromBody([
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Code" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "codeBlock",
                      attrs: { language: "mermaid" },
                      content: [
                        {
                          type: "text",
                          text: "const fence = ```;\nleft | right <&>",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "codeBlock",
                      attrs: { language: "" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]),
    );

    expect(once).toContain("````const fence = ```;````<br>`left \\| right <&>`");
    expect(yDocToMarkdown(markdownToYDoc(once))).toBe(once);
    expect(yDocBodyJSON(markdownToYDoc(once)).content?.[0].content).toHaveLength(3);
    expect(once).not.toContain("DOHC_CODE_BLOCK");
    expect(once).not.toMatch(/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/u);
  });

  it.each([
    {
      type: "image",
      node: {
        type: "image",
        attrs: {
          alt: "plot | draft",
          src: "assets/plot|`draft`.png",
          title: "chart | `draft`",
        },
      },
      expected: '![plot \\| draft](assets/plot\\|`draft`.png "chart \\| `draft`")',
    },
    {
      type: "escapedPunctuation",
      node: { type: "escapedPunctuation", attrs: { value: "|" } },
      expected: "\\|",
    },
    {
      type: "wikilink",
      node: {
        type: "wikilink",
        attrs: { target: "notes/`plan`", label: "left | right" },
      },
      expected: "[[notes/`plan`\\|left \\| right]]",
    },
    {
      type: "inlineAtom",
      node: {
        type: "inlineAtom",
        attrs: {
          atomId: "one",
          params: "mode=left|`draft`",
          source: "atom:one mode=left|`draft`",
        },
      },
      expected: "{{atom:one mode=left\\|`draft`}}",
    },
    {
      type: "mathInline",
      node: { type: "mathInline", attrs: { tex: "a|`b`" } },
      expected: "$a\\|`b`$",
    },
  ])("escapes table pipes emitted by the $type renderer", ({ node, expected }) => {
    const once = serializeRichdocBody({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Value" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [node] }],
                },
              ],
            },
          ],
        },
      ],
    }).trimEnd();

    expect(once).toContain(expected);
    const roundTripDoc = markdownToYDoc(once);
    expect(yDocToMarkdown(roundTripDoc)).toBe(`${once}\n`);
    if (node.type !== "escapedPunctuation") {
      const roundTripNode =
        yDocBodyJSON(roundTripDoc).content?.[0].content?.[1].content?.[0].content?.[0].content?.[0];
      expect(roundTripNode).toMatchObject(node);
    }
    expect(once).not.toMatch(/DOHC_[A-Z_]+_\d+/u);
    expect(once).not.toMatch(/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/u);
  });

  it("keeps the complete table-cell block and inline-node inventories explicit", () => {
    const schema = getDohcProseMirrorSchema();
    const tableCellContent = schema.nodes.tableCell.contentMatch;
    const directCellBlocks = Object.values(schema.nodes)
      .filter((nodeType) => tableCellContent.matchType(nodeType) !== null)
      .map((nodeType) => nodeType.name)
      .sort();
    const inlineNodes = Object.values(schema.nodes)
      .filter((nodeType) => nodeType.isInline)
      .map((nodeType) => nodeType.name)
      .sort();

    expect(directCellBlocks).toEqual([
      "blockquote",
      "bulletList",
      "callout",
      "codeBlock",
      "heading",
      "horizontalRule",
      "mathBlock",
      "orderedList",
      "paragraph",
      "rawBlock",
      "table",
      "taskList",
    ]);
    expect(inlineNodes).toEqual([
      "escapedPunctuation",
      "hardBreak",
      "image",
      "inlineAtom",
      "mathInline",
      "rawInline",
      "text",
      "wikilink",
    ]);
  });

  it.each([
    {
      type: "blockquote",
      block: {
        type: "blockquote",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "quote | `tick`" }],
          },
          {
            type: "codeBlock",
            content: [{ type: "text", text: "nested | ```" }],
          },
        ],
      },
    },
    {
      type: "bulletList",
      block: {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "bullet | `tick`" }],
              },
              {
                type: "codeBlock",
                content: [{ type: "text", text: "nested | ```" }],
              },
            ],
          },
        ],
      },
    },
    {
      type: "callout",
      block: {
        type: "callout",
        attrs: { calloutType: "note", fold: "", title: "Title | `tick`" },
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "body | `tick`" }],
          },
          {
            type: "codeBlock",
            content: [{ type: "text", text: "nested | ```" }],
          },
        ],
      },
    },
    {
      type: "codeBlock",
      block: {
        type: "codeBlock",
        attrs: { language: "txt" },
        content: [{ type: "text", text: "code | ```" }],
      },
    },
    {
      type: "heading",
      block: {
        type: "heading",
        attrs: { level: 2 },
        content: [{ type: "text", text: "heading | `tick`" }],
      },
    },
    {
      type: "horizontalRule",
      block: { type: "horizontalRule" },
    },
    {
      type: "mathBlock",
      block: { type: "mathBlock", attrs: { tex: "a|`b`" } },
    },
    {
      type: "rawBlock",
      block: { type: "rawBlock", attrs: { source: "<div>\na|`b`\n</div>" } },
    },
    {
      type: "orderedList",
      block: {
        type: "orderedList",
        attrs: { start: 1 },
        content: [
          {
            type: "listItem",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "ordered | `tick`" }],
              },
              {
                type: "codeBlock",
                content: [{ type: "text", text: "nested | ```" }],
              },
            ],
          },
        ],
      },
    },
    {
      type: "paragraph",
      block: {
        type: "paragraph",
        content: [{ type: "text", text: "paragraph | `tick`" }],
      },
    },
    {
      type: "table",
      block: {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableHeader",
                content: [
                  {
                    type: "paragraph",
                    content: [{ type: "text", text: "nested | `tick`" }],
                  },
                  {
                    type: "codeBlock",
                    content: [{ type: "text", text: "deeper | ```" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    {
      type: "taskList",
      block: {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "task | `tick`" }],
              },
              {
                type: "codeBlock",
                content: [{ type: "text", text: "nested | ```" }],
              },
            ],
          },
        ],
      },
    },
  ])("serializes the $type block shape inside a table cell without a sentinel", ({ block }) => {
    const once = serializeRichdocBody({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Value" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [block],
                },
              ],
            },
          ],
        },
      ],
    }).trimEnd();

    const normalized = yDocToMarkdown(markdownToYDoc(once));
    expect(yDocToMarkdown(markdownToYDoc(normalized))).toBe(normalized);
    expect(yDocBodyJSON(markdownToYDoc(once)).content?.[0].content?.[1].content).toHaveLength(1);
    expect(once).not.toMatch(/DOHC_[A-Z_]+_\d+/u);
    expect(once).not.toMatch(/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/u);
  });

  it.each([
    {
      type: "text",
      content: [{ type: "text", text: "left | `right`" }],
    },
    {
      type: "hardBreak",
      content: [
        { type: "text", text: "left" },
        { type: "hardBreak" },
        { type: "text", text: "right | `tick`" },
      ],
    },
    {
      type: "text with link mark",
      content: [
        {
          type: "text",
          text: "label",
          marks: [
            {
              type: "link",
              attrs: { href: "https://example.com/left|`right`" },
            },
          ],
        },
      ],
    },
  ])("serializes the $type inline shape inside a table cell without a sentinel", ({ content }) => {
    const once = serializeRichdocBody({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Value" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content }],
                },
              ],
            },
          ],
        },
      ],
    }).trimEnd();

    expect(yDocToMarkdown(markdownToYDoc(once))).toBe(`${once}\n`);
    expect(once).not.toMatch(/DOHC_[A-Z_]+_\d+/u);
    expect(once).not.toMatch(/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/u);
  });

  it("round-trips per-column GFM alignment (left/center/right) losslessly", () => {
    const once = expectStableMarkdownRoundTrip(
      ["| L | C | R | D |", "| :--- | :---: | ---: | --- |", "| a | b | c | d |"].join("\n"),
      ["| :--- | :---: | ---: | --- |"],
    );
    expect(once).toContain("| L");
    expect(once).toContain("| a");
  });

  it("keeps Obsidian-style power-user syntax stable as text or custom nodes", () => {
    expectStableMarkdownRoundTrip(
      [
        "---",
        "tags:",
        "  - alpha/beta",
        "aliases:",
        "  - Today",
        "---",
        "",
        "# Daily note",
        "",
        "See [[Projects/dohc#Graph view|graph plan]] and [[Notes/Ideas#^block-ref]].",
        "Embed stays visible: ![[assets/chart.png]].",
        "",
        "> [!note]+ Launch callout",
        "> Body with #work/deep and ==highlighted text==.",
        "",
        "%% private drafting note %%",
        "",
        "Footnote ref[^1].",
        "",
        "[^1]: Footnote body.",
      ].join("\n"),
      [
        "aliases:\n  - Today",
        "tags:\n  - alpha/beta",
        "[[Projects/dohc#Graph view|graph plan]]",
        "[[Notes/Ideas#^block-ref]]",
        "![[assets/chart.png]]",
        "> [!note]+ Launch callout",
        "#work/deep",
        "==highlighted text==",
        "%% private drafting note %%",
        "Footnote ref[^1].",
        "[^1]: Footnote body.",
      ],
    );
  });

  it("round-trips ordinary fenced code blocks without dropping them", () => {
    expectStableMarkdownRoundTrip(
      ["```js", "const x = 1;", "```", "", "```", "no language here", "```", ""].join("\n"),
      ["```js\nconst x = 1;\n```", "no language here"],
    );
  });

  it.each(["lang`tick", "`leading", "```leading", "~lang`tick"])(
    "round-trips code blocks whose language is %s",
    (language) => {
      for (const content of ["", "code", "before\n~~~\n```\nafter"]) {
        for (const quoted of [false, true]) {
          const block = {
            type: "codeBlock",
            attrs: { language },
            ...(content ? { content: [{ type: "text", text: content }] } : {}),
          };
          const doc = yDocFromBody([
            quoted ? { type: "blockquote", content: [block] } : block,
            { type: "paragraph", content: [{ type: "text", text: "After code" }] },
          ]);
          const markdown = yDocToMarkdown(doc);
          const fence = content.includes("~~~") ? "~~~~" : "~~~";
          expect(markdown).toContain(`${fence}${language.startsWith("~") ? " " : ""}${language}`);
          expect(markdown).not.toContain("DOHC_CODE_BLOCK");
          expect(yDocToMarkdown(markdownToYDoc(markdown))).toBe(markdown);
        }
      }
    },
  );

  it.each(["js", "lang`tick"])(
    "keeps an empty %s code block indented inside a list",
    (language) => {
      const fence = language.includes("`") ? "~~~" : "```";
      const markdown = `- intro\n  ${fence}${language}\n  \n  ${fence}\n\nAfter\n`;
      expect(yDocToMarkdown(markdownToYDoc(markdown))).toBe(markdown);
    },
  );

  it("uses collision-free block and inline code delimiters", () => {
    const doc = yDocFromBody([
      {
        type: "codeBlock",
        attrs: { language: "js" },
        content: [{ type: "text", text: "before\n```\nafter" }],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a`b", marks: [{ type: "code" }] },
          { type: "text", text: " / " },
          { type: "text", text: "`edge`", marks: [{ type: "code" }] },
          { type: "text", text: " / " },
          { type: "text", text: " spaced ", marks: [{ type: "code" }] },
          { type: "text", text: " / " },
          { type: "text", text: "   ", marks: [{ type: "code" }] },
        ],
      },
    ]);

    expect(yDocToMarkdown(doc)).toBe(
      [
        "````js",
        "before",
        "```",
        "after",
        "````",
        "",
        "``a`b`` / `` `edge` `` / `  spaced  ` / `   `",
        "",
      ].join("\n"),
    );
  });

  it("reserves many code-block tokens without rescanning the source per block", () => {
    const includes = vi.spyOn(String.prototype, "includes");
    try {
      const markdown = serializeRichdocBody({
        type: "doc",
        content: Array.from({ length: 200 }, (_, index) => ({
          type: "codeBlock",
          attrs: { language: "txt" },
          content: [{ type: "text", text: `block ${index}` }],
        })),
      });
      const tokenSourceScans = includes.mock.calls.filter(
        ([search]) =>
          typeof search === "string" && /^\uE000DOHC_CODE_BLOCK_\d+\uE001$/u.test(search),
      );

      expect(tokenSourceScans).toHaveLength(0);
      expect(markdown).toContain("block 0");
      expect(markdown).toContain("block 199");
      expect(markdown).not.toContain("DOHC_CODE_BLOCK");
    } finally {
      includes.mockRestore();
    }
  });

  it("keeps HTML-special characters raw inside inline code", () => {
    const markdown = "Compare `<tag> && value > 1` without entity expansion.\n";
    expect(yDocToMarkdown(markdownToYDoc(markdown))).toBe(markdown);
  });

  it.each([
    {
      context: "the first block of a bullet item",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "codeBlock",
                  attrs: { language: "js" },
                  content: [{ type: "text", text: "const bullet = true" }],
                },
              ],
            },
          ],
        },
      ],
      markdown: ["- ```js", "  const bullet = true", "  ```"].join("\n"),
    },
    {
      context: "the first block of an ordered item",
      content: [
        {
          type: "orderedList",
          attrs: { start: 1 },
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "codeBlock",
                  attrs: { language: "js" },
                  content: [{ type: "text", text: "const ordered = true" }],
                },
              ],
            },
          ],
        },
      ],
      markdown: ["1. ```js", "   const ordered = true", "   ```"].join("\n"),
    },
    {
      context: "the first block of a nested list item",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "parent" }],
                },
                {
                  type: "bulletList",
                  content: [
                    {
                      type: "listItem",
                      content: [
                        {
                          type: "codeBlock",
                          attrs: { language: "js" },
                          content: [{ type: "text", text: "const nested = true" }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      markdown: ["- parent", "  - ```js", "    const nested = true", "    ```"].join("\n"),
    },
    {
      context: "a blockquote",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "codeBlock",
              attrs: { language: "js" },
              content: [{ type: "text", text: "const quoted = true" }],
            },
          ],
        },
      ],
      markdown: ["> ```js", "> const quoted = true", "> ```"].join("\n"),
    },
    {
      context: "a callout",
      content: [
        {
          type: "callout",
          attrs: { calloutType: "note", fold: "", title: "Code" },
          content: [
            {
              type: "codeBlock",
              attrs: { language: "js" },
              content: [{ type: "text", text: "const callout = true" }],
            },
          ],
        },
      ],
      markdown: ["> [!note] Code", "> ```js", "> const callout = true", "> ```"].join("\n"),
    },
    {
      context: "the first block of a task item",
      content: [
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { checked: false },
              content: [
                {
                  type: "codeBlock",
                  attrs: { language: "js" },
                  content: [{ type: "text", text: "const task = true" }],
                },
              ],
            },
          ],
        },
      ],
      markdown: ["- [ ] ```js", "  const task = true", "  ```"].join("\n"),
    },
    {
      context: "a later block of a list item",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "introduction" }],
                },
                {
                  type: "codeBlock",
                  attrs: { language: "js" },
                  content: [{ type: "text", text: "const later = true" }],
                },
              ],
            },
          ],
        },
      ],
      markdown: ["- introduction", "  ```js", "  const later = true", "  ```"].join("\n"),
    },
    {
      context: "a blockquote nested in a list item",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "quote" }],
                },
                {
                  type: "blockquote",
                  content: [
                    {
                      type: "codeBlock",
                      attrs: { language: "js" },
                      content: [{ type: "text", text: "const nestedQuote = true" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      markdown: ["- quote", "  > ```js", "  > const nestedQuote = true", "  > ```"].join("\n"),
    },
  ])(
    "round-trips fenced code inside $context without leaking sentinels",
    ({ content, markdown }) => {
      const once = serializeRichdocBody({ type: "doc", content }).trimEnd();
      expect(once).toBe(markdown);
      expect(once).not.toContain("DOHC_CODE_BLOCK");
    },
  );

  it.each([
    {
      value: "left | right",
      markdown: ["| Value | Other |", "| ----- | ----- |", "| `left \\| right` | stable |"].join(
        "\n",
      ),
    },
    {
      value: "a`b | c",
      markdown: ["| Value | Other |", "| ----- | ----- |", "| ``a`b \\| c`` | stable |"].join("\n"),
    },
  ])("round-trips inline code containing table pipes: $value", ({ markdown }) => {
    const once = yDocToMarkdown(markdownToYDoc(markdown));
    expect(yDocToMarkdown(markdownToYDoc(once))).toBe(once);
    expect(once).toContain(markdown.split("\n")[2]);

    const table = yDocBodyJSON(markdownToYDoc(once)).content?.[0];
    expect(table?.content?.[1].content).toHaveLength(2);
    expect(table?.content?.[1].content?.[0]).toMatchObject({
      content: [
        {
          content: [
            {
              type: "text",
              text: markdown.includes("a`b") ? "a`b | c" : "left | right",
              marks: [{ type: "code" }],
            },
          ],
        },
      ],
    });
  });

  it("projects many inline-code spans without leaking or corrupting reserved tokens", () => {
    const markdown = Array.from(
      { length: 500 },
      (_, index) => `span-${index}: \`value-${index}\``,
    ).join("\n\n");

    const once = yDocToMarkdown(markdownToYDoc(markdown));
    expect(once).toBe(`${markdown}\n`);
    expect(once).not.toContain("DOHC_INLINE_CODE");
    expect(yDocToMarkdown(markdownToYDoc(once))).toBe(once);
  });

  it.each([
    {
      context: "a bullet item",
      markdown: "- bullet ``a`b | c``\n",
    },
    {
      context: "an ordered item",
      markdown: "1. ordered ``a`b | c``\n",
    },
    {
      context: "a nested list item",
      markdown: ["- parent", "  - nested ``a`b | c``", ""].join("\n"),
    },
    {
      context: "a blockquote",
      markdown: "> quote ``a`b | c``\n",
    },
    {
      context: "a callout",
      markdown: ["> [!note] Inline", "> body ``a`b | c``", ""].join("\n"),
    },
    {
      context: "a task item",
      markdown: "- [ ] task ``a`b | c``\n",
    },
    {
      context: "a heading",
      markdown: "# heading ``a`b | c``\n",
    },
  ])(
    "round-trips inline code inside $context without placeholder-sensitive output",
    ({ markdown }) => {
      const once = yDocToMarkdown(markdownToYDoc(markdown));
      expect(once).toBe(markdown);
      expect(yDocToMarkdown(markdownToYDoc(once))).toBe(once);
    },
  );

  it("preserves user private-use codepoints when reserving serialization sentinels", () => {
    const tableSentinel0 = String.fromCodePoint(0xf0000);
    const tableSentinel1 = String.fromCodePoint(0xf0001);
    const blockToken0 = "\uE000DOHC_CODE_BLOCK_0\uE001";
    const blockToken1 = "\uE000DOHC_CODE_BLOCK_1\uE001";
    const inlineToken3 = "\uE000DOHC_INLINE_CODE_3\uE001";
    const inlineToken4 = "\uE000DOHC_INLINE_CODE_4\uE001";
    const inlineEntitySentinels = "\uE002\uE003\uE004";
    const doc = yDocFromBody([
      {
        type: "codeBlock",
        attrs: { language: "txt" },
        content: [{ type: "text", text: `${blockToken0} ${blockToken1}` }],
      },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableHeader",
                content: [{ type: "paragraph", content: [{ type: "text", text: "Value" }] }],
              },
            ],
          },
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                content: [
                  {
                    type: "paragraph",
                    content: [
                      {
                        type: "text",
                        text: `${tableSentinel0} | ${tableSentinel1}`,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: `${inlineToken3} ${inlineToken4} ${inlineEntitySentinels} <&>`,
            marks: [{ type: "code" }],
          },
        ],
      },
    ]);

    const markdown = yDocToMarkdown(doc);
    expect(markdown).toContain(`${blockToken0} ${blockToken1}`);
    expect(markdown).toContain(`${tableSentinel0} \\| ${tableSentinel1}`);
    expect(markdown).toContain(`\`${inlineToken3} ${inlineToken4} ${inlineEntitySentinels} <&>\``);
    expect(markdown).not.toContain(String.fromCodePoint(0xf0002));
  });

  it("round-trips Obsidian callouts across every core type, fold flag, and title state", () => {
    const once = expectStableMarkdownRoundTrip(
      [
        "> [!note] Titled note",
        "> note body",
        "",
        "> [!tip]",
        "> untitled tip body",
        "",
        "> [!info]+ Explicitly open",
        "> info body",
        "",
        "> [!warning]- Folded warning",
        "> hidden until expanded",
        "",
        "> [!danger] Danger zone",
        "> danger body",
        "",
        "> [!quote] A quote callout",
        "> quoted body",
      ].join("\n"),
      [
        "> [!note] Titled note",
        "> [!tip]",
        "> [!info]+ Explicitly open",
        "> [!warning]- Folded warning",
        "> [!danger] Danger zone",
        "> [!quote] A quote callout",
        "> hidden until expanded",
      ],
    );
    expect(once).toContain("> untitled tip body");
  });

  it("preserves unknown callout types verbatim instead of dropping them", () => {
    expectStableMarkdownRoundTrip(["> [!custom-thing]- Secret label", "> body text"].join("\n"), [
      "> [!custom-thing]- Secret label",
      "> body text",
    ]);
  });

  it("preserves callout titles that contain brackets", () => {
    expectStableMarkdownRoundTrip(["> [!note] Title with ] bracket", "> body"].join("\n"), [
      "> [!note] Title with ] bracket",
    ]);
  });

  it("round-trips callouts that contain lists and code blocks", () => {
    expectStableMarkdownRoundTrip(
      [
        "> [!info] With blocks",
        "> - first",
        "> - second",
        ">",
        "> ```ts",
        "> const x = 1",
        "> ```",
      ].join("\n"),
      ["> [!info] With blocks", "> - first", "> - second", "> ```ts", "> const x = 1", "> ```"],
    );
  });

  it("leaves a plain blockquote (no callout header) as an ordinary blockquote", () => {
    const once = expectStableMarkdownRoundTrip(["> just a quote", "> second line"].join("\n"), [
      "> just a quote",
      "> second line",
    ]);
    expect(once).not.toContain("[!");
  });

  it("round-trips ==highlight== including adjacent and nested marks", () => {
    const once = expectStableMarkdownRoundTrip(
      "Plain ==highlighted== then ==one== ==two== adjacent, plus **==bold highlight==** and ==**inner bold**==.",
      ["==highlighted==", "==one==", "==two=="],
    );
    expect(once).toContain("bold highlight");
    expect(once).toContain("inner bold");
  });

  it("does not fire highlight on stray or spaced equals", () => {
    expectStableMarkdownRoundTrip("Prose a == b stays literal and a lone = sign too.", [
      "a == b stays literal",
    ]);
  });

  it("round-trips a callout nested inside a list item without dropping it", () => {
    const input = ["- item", "  > [!note] In list", "  > body", ""].join("\n");
    const once = yDocToMarkdown(markdownToYDoc(input));
    expect(once).toBe(input);
    const twice = yDocToMarkdown(markdownToYDoc(once));
    expect(twice).toBe(once);
  });

  it("keeps a list item and a following callout distinct (nested callout survives)", () => {
    const input = ["- item", "  > [!note] In list", "  > body", "", "- second"].join("\n");
    const once = yDocToMarkdown(markdownToYDoc(input));
    expect(once).toContain("> [!note] In list");
    expect(once).toContain("> body");
    expect(once).toContain("- item");
    expect(once).toContain("- second");
    const twice = yDocToMarkdown(markdownToYDoc(once));
    expect(twice).toBe(once);
  });

  it("emits a title-only callout without a stray trailing > line", () => {
    expect(yDocToMarkdown(markdownToYDoc("> [!note] Just a title"))).toBe(
      "> [!note] Just a title\n",
    );
    expect(yDocToMarkdown(markdownToYDoc("> [!tip]"))).toBe("> [!tip]\n");
    expect(yDocToMarkdown(markdownToYDoc("> [!warning]- Folded title"))).toBe(
      "> [!warning]- Folded title\n",
    );
  });

  it("absorbs a lazy-continuation line into the callout instead of reflowing it out", () => {
    const input = ["> [!note] Title", "> first line", "lazy continuation"].join("\n");
    const once = yDocToMarkdown(markdownToYDoc(input));
    expect(once).toBe(["> [!note] Title", "> first line", "> lazy continuation", ""].join("\n"));
    const twice = yDocToMarkdown(markdownToYDoc(once));
    expect(twice).toBe(once);
  });

  it("losslessly round-trips a highlight applied over text containing ==", () => {
    const highlighted = (text: string): Y.Doc =>
      yDocFromBody([
        {
          type: "paragraph",
          content: [{ type: "text", text, marks: [{ type: "highlight" }] }],
        },
      ]);
    expect(yDocToMarkdown(highlighted("a==b"))).toBe("==a\\=\\=b==\n");
    // A lone `=` adjacent to the closing delimiter must also be escaped, or the
    // mark would close one char early (`==a=` → `==a===`).
    expect(yDocToMarkdown(highlighted("a="))).toBe("==a\\===\n");
    for (const text of [
      "a==b",
      "a ==b== c",
      "a==b==c",
      "==edge==",
      "trailing==",
      "x = y",
      "a=",
      "=lead",
      "a=b=",
      "plain",
    ]) {
      const once = yDocToMarkdown(highlighted(text));
      const twice = yDocToMarkdown(markdownToYDoc(once));
      expect(twice, `text=${JSON.stringify(text)}`).toBe(once);
      expect(once.startsWith("=="), `text=${JSON.stringify(text)}`).toBe(true);
      expect(once.endsWith("==\n"), `text=${JSON.stringify(text)}`).toBe(true);
    }
  });

  it("keeps adversarial raw == sequences literal and byte-stable", () => {
    for (const input of ["==a ==b== c==\n", "a ==b==c== d\n", "==x==y==z==\n"]) {
      const once = yDocToMarkdown(markdownToYDoc(input));
      expect(once, `input=${JSON.stringify(input)}`).toBe(input);
      const twice = yDocToMarkdown(markdownToYDoc(once));
      expect(twice, `input=${JSON.stringify(input)}`).toBe(once);
    }
  });

  it("round-trips inline $...$ TeX math byte-for-byte", () => {
    const input = "Euler: $e^{i\\pi} + 1 = 0$ is neat.\n";
    const once = expectStableMarkdownRoundTrip(input, ["$e^{i\\pi} + 1 = 0$"]);
    expect(once).toBe(input);
  });

  it("round-trips a single-line $$...$$ block byte-for-byte", () => {
    const input = "$$E = mc^2$$\n";
    const once = expectStableMarkdownRoundTrip(input, ["$$E = mc^2$$"]);
    expect(once).toBe(input);
  });

  it("round-trips a multi-line $$...$$ block byte-for-byte", () => {
    const input = ["$$", "\\sum_{i=0}^n i = \\frac{n(n+1)}{2}", "E = mc^2", "$$", ""].join("\n");
    const once = yDocToMarkdown(markdownToYDoc(input));
    expect(once).toBe(input);
    const twice = yDocToMarkdown(markdownToYDoc(once));
    expect(twice).toBe(once);
  });

  it("escapes wikilink delimiters in a mention label so it round-trips", () => {
    const doc = yDocFromBody([
      {
        type: "paragraph",
        content: [
          {
            type: "wikilink",
            attrs: { target: "notes/plan", label: "Plan ]] Draft | v2" },
          },
        ],
      },
    ]);
    // `]` and `|` in the label are backslash-escaped so the closing `]]` and the
    // target/label separator aren't matched early.
    const once = yDocToMarkdown(doc);
    expect(once).toBe("[[notes/plan|Plan \\]\\] Draft \\| v2]]\n");
    const twice = yDocToMarkdown(markdownToYDoc(once));
    expect(twice).toBe(once);
  });

  it("round-trips an empty $$$$ block", () => {
    const input = "$$$$\n";
    const once = expectStableMarkdownRoundTrip(input, ["$$$$"]);
    expect(once).toBe(input);
  });

  it("keeps escaped \\$ literal instead of opening math", () => {
    const input = "Price is \\$5 and \\$6 today.\n";
    const once = expectStableMarkdownRoundTrip(input, ["\\$5", "\\$6"]);
    expect(once).toBe(input);
  });

  it("does not fire inline math on prose dollar amounts like $5 and $6", () => {
    const input = "I have $5 and $6 in my wallet.\n";
    const once = expectStableMarkdownRoundTrip(input, ["$5 and $6"]);
    expect(once).toBe(input);
  });

  it("round-trips inline math adjacent to marks", () => {
    // A mark that wraps a childless inline atom is dropped by the base markdown
    // manager (applyMarkToContent only attaches marks to text nodes) — this is
    // shared by every inline atom (image, inlineAtom, wikilink), not a
    // math quirk. Marks adjacent to math round-trip cleanly, which is the case
    // that matters in practice.
    const input = "Adjacent **bold** and $x^2$ and *emphasis* stay put.\n";
    const once = expectStableMarkdownRoundTrip(input, ["**bold**", "$x^2$", "*emphasis*"]);
    expect(once).toBe(input);
  });

  it("leaves a mid-paragraph $$x$$ with trailing text literal", () => {
    const input = "inline $$x$$ trailing stays literal\n";
    const once = expectStableMarkdownRoundTrip(input, ["$$x$$ trailing"]);
    expect(once).toBe(input);
  });

  it("detects a mid-line wikilink whose label contains an escaped delimiter", () => {
    const doc = yDocFromBody([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "See " },
          { type: "wikilink", attrs: { target: "notes/plan", label: "Plan ]] Draft" } },
          { type: "text", text: " here" },
        ],
      },
    ]);
    const once = yDocToMarkdown(doc);
    expect(once).toBe("See [[notes/plan|Plan \\]\\] Draft]] here\n");
    const twice = yDocToMarkdown(markdownToYDoc(once));
    expect(twice).toBe(once);
  });

  it("does not absorb text after a fenced code block inside a callout", () => {
    const input = ["> [!note]", "> ```", "> code", "> ```", "outside"].join("\n");
    const once = yDocToMarkdown(markdownToYDoc(input));
    expect(once).toMatch(/^outside$/m);
    expect(once).not.toContain("> outside");
    const twice = yDocToMarkdown(markdownToYDoc(once));
    expect(twice).toBe(once);
  });

  it("does not absorb text after a heading inside a callout", () => {
    const input = ["> [!note]", "> # Section", "outside"].join("\n");
    const once = yDocToMarkdown(markdownToYDoc(input));
    expect(once).toMatch(/^outside$/m);
    expect(once).not.toContain("> outside");
    const twice = yDocToMarkdown(markdownToYDoc(once));
    expect(twice).toBe(once);
  });
});

// A bare TaskItem takes `paragraph+`, so an indented list under a checkbox is
// schema-invalid and the Y.Doc -> ProseMirror conversion returned an empty
// document: the whole task list disappeared on open.
describe("a list nested inside a task item", () => {
  const CASES = [
    ["bullet", "- [ ] parent\n  - child one\n  - child two\n"],
    ["ordered", "- [x] parent\n  1. first\n  2. second\n"],
    ["task", "- [ ] parent\n  - [x] done child\n  - [ ] open child\n"],
  ] as const;

  for (const [kind, markdown] of CASES) {
    it(`survives the Y.Doc round-trip as a ${kind} list`, () => {
      expect(yDocToMarkdown(markdownToYDoc(markdown))).toBe(markdown);
    });
  }
});

// CommonMark lets a fenced code block's opener carry up to three leading
// spaces. Four or more make an indented code block instead, which is a
// different construct. markdownToYDoc must keep a top-level fence indented
// 1-3 spaces. Dropping it with its whole body would write the deletion back
// to disk when such a document opens and settles. This mirrors the desktop
// editor's suite: both packages parse markdown with the same rules.
describe("indented code fences", () => {
  function bodyBlocks(markdown: string): JSONContent[] {
    return yDocBodyJSON(markdownToYDoc(markdown)).content ?? [];
  }

  function codeText(node: JSONContent | undefined): string {
    return (node?.content ?? []).map((child) => child.text ?? "").join("");
  }

  for (const indent of [1, 2, 3]) {
    for (const fence of ["```", "~~~"]) {
      for (const info of ["", "ts"]) {
        const opener = `${" ".repeat(indent)}${fence}${info}`;
        const label = `a ${indent}-space ${fence} fence ${info ? `with the info string "${info}"` : "with no info string"}`;

        it(`keeps ${label}`, () => {
          const input = [
            "Para",
            "",
            opener,
            "const a = 1",
            `${" ".repeat(indent)}${fence}`,
            "",
            "After",
          ].join("\n");

          const blocks = bodyBlocks(input);
          expect(blocks.map((block) => block.type)).toEqual([
            "paragraph",
            "codeBlock",
            "paragraph",
          ]);
          expect(codeText(blocks[1])).toBe("const a = 1");
          expect(blocks[1]?.attrs?.language ?? null).toBe(info || null);
        });
      }
    }
  }

  it("keeps every body line, stripping only the opener indent", () => {
    const input = ["  ```md", "  first", "", "# not a heading", "   deeper", "  ```"].join("\n");
    const blocks = bodyBlocks(input);
    expect(blocks.map((block) => block.type)).toEqual(["codeBlock"]);
    expect(codeText(blocks[0])).toBe("first\n\n# not a heading\n deeper");
    expect(blocks[0]?.attrs?.language).toBe("md");
  });

  it("normalizes an indented fence to column 0 on export", () => {
    const once = yDocToMarkdown(markdownToYDoc(" ```js\ncode\n ```"));
    expect(once).toBe("```js\ncode\n```\n");
  });

  // An empty fence has no body. The codeBlock must be built with no content at
  // all: a text node holding '' is schema-invalid, so markdownToYDoc would
  // throw `RangeError: Empty text nodes are not allowed` and the document would
  // fail to open.
  it("imports an empty indented fence as a codeBlock with no text node", () => {
    const input = " ```js\n ```";
    const blocks = bodyBlocks(input);
    expect(blocks.map((block) => block.type)).toEqual(["codeBlock"]);
    expect(blocks[0]?.attrs?.language).toBe("js");
    expect(codeText(blocks[0])).toBe("");

    const once = yDocToMarkdown(markdownToYDoc(input));
    expect(once).toBe("```js\n\n```\n");
    expect(yDocToMarkdown(markdownToYDoc(once))).toBe(once);
  });

  // Boundary: four spaces is an indented code block, not a fence.
  it("treats a 4-space-indented backtick run as code content, not a fence", () => {
    const blocks = bodyBlocks("    ```\nParagraph");
    expect(blocks.map((block) => block.type)).toEqual(["codeBlock", "paragraph"]);
    expect(codeText(blocks[0])).toBe("```");
    expect(blocks[0]?.attrs?.language ?? null).toBeNull();
  });

  // Boundary: fences that already worked must keep working.
  it("keeps a fence indented inside a list item nested in that item", () => {
    const blocks = bodyBlocks(["- item", "", "  ```", "  code", "  ```", "", "After"].join("\n"));
    expect(blocks.map((block) => block.type)).toEqual(["bulletList", "paragraph"]);
    const itemBlocks = blocks[0]?.content?.[0]?.content ?? [];
    expect(itemBlocks.map((block) => block.type)).toEqual(["paragraph", "codeBlock"]);
    expect(codeText(itemBlocks[1])).toBe("code");
  });

  // `round-trips fenced code inside $context` covers the quoted container in
  // the export direction only — it starts from a doc, not from markdown.
  it("keeps a fence inside a plain blockquote quoted", () => {
    const input = ["> ```", "> code", "> ```", ""].join("\n");
    expect(yDocToMarkdown(markdownToYDoc(input))).toBe(input);
  });
});

for (const reading of ["source", "projection"] as const) {
  it.each(["a > b", "x -> y", "- step 1 -> step 2", "| cell |\n| --- |\n| x>y |", "x => y\n\n> q"])(
    `restores literal angles in ${reading}: %s`,
    (source) => {
      const document = parseRichdocMarkdown(source, reading);
      expect(JSON.stringify(document)).not.toContain("DOHC_PARSE_");
      const saved = serializeRichdocBody(document);
      expect(saved).toContain("&gt;");
      expect(parseRichdocMarkdown(saved, reading)).toEqual(document);
    },
  );
}

it.each(["Total\n1.\n\n  x", "Total\n*\n\tfoo"])(
  "keeps a bare marker in root paragraph text: %s",
  (source) => {
    for (const reading of ["source", "projection"] as const) {
      expect(
        parseRichdocMarkdown(source, reading).content?.every((node) => node.type === "paragraph"),
      ).toBe(true);
    }
  },
);

describe("sealed pieces", () => {
  const paragraph = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", content });
  const raw = (type: "rawBlock" | "rawInline", source: string): JSONContent => ({
    type,
    attrs: { source },
  });

  // An empty note's blank lines are `&nbsp;`, so a writer drops output of
  // only that. A sealed `&nbsp;` is the file's own text.
  it.each([
    ["an inline piece", paragraph(raw("rawInline", "&nbsp;"))],
    ["a block piece", raw("rawBlock", "&nbsp;")],
  ])("writes a note holding only a sealed entity as %s", (_name, block) => {
    expect(serializeRichdocBody({ type: "doc", content: [block] })).toBe("&nbsp;");
  });

  it("escapes the text after a piece that ends a line, as at any line start", () => {
    expect(
      serializeRichdocBody({
        type: "doc",
        content: [
          paragraph({ type: "text", text: "a" }, raw("rawInline", "<br>\n"), {
            type: "text",
            text: "# b",
          }),
        ],
      }),
    ).toBe("a<br>\n\\# b");
  });

  // Plain-text copy, which the share page and phone paste, reads a leaf's text.
  it("gives each piece its source as text, so a plain-text copy keeps it", () => {
    const doc = getDohcProseMirrorSchema().nodeFromJSON({
      type: "doc",
      content: [
        raw("rawBlock", "<div>\nx\n</div>"),
        paragraph({ type: "text", text: "Press " }, raw("rawInline", "<kbd>"), {
          type: "text",
          text: "K",
        }),
      ],
    });
    expect(doc.textBetween(0, doc.content.size, "\n\n")).toBe("<div>\nx\n</div>\n\nPress <kbd>K");
  });
});
