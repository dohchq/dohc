import { describe, expect, it } from "vitest";
import type { JSONContent } from "@tiptap/core";
import pipelineFixtureJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-field-pipeline.json";
import frontmatterFixtureJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-frontmatter.json";
import rawHtml from "./fixtures/raw-html.json";
import * as Y from "yjs";
import {
  getDohcProseMirrorSchema,
  getDohcYDocFrontmatter,
  getDohcYDocMeta,
  yDocToMarkdown,
  markdownToYDoc,
  parseRichdocMarkdown,
  plainTextToYDoc,
  serializeRichdocBody,
} from "./import-export.js";
import { writeNewBody } from "./bodySequenceWriter.js";
import { placedBoundaries, readBodySequence } from "./bodySequenceYjs.js";
import {
  FRONTMATTER_EDIT_REFUSED_MESSAGE,
  frontmatterEditsRefused,
  markdownFrontmatterEditsRefused,
  loadMarkdownFrontmatter,
} from "./frontmatter.js";
import { setFrontmatterValue } from "./frontmatter-map.js";

type ExpectedMarkdownFragment = string | RegExp;

// With no blank line, each block starts where the last ended, and a block
// tokenizer that read the rest of the text at each would cost quadratic work.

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
  const schema = getDohcProseMirrorSchema();
  doc.getMap("meta").set("schemaVersion", 2);
  writeNewBody(schema, doc, schema.nodeFromJSON({ type: "doc", content }), (_node, i) =>
    i.toString(36),
  );
  return doc;
}

function yDocBodyJSON(doc: Y.Doc): JSONContent {
  return readBodySequence(getDohcProseMirrorSchema(), doc).toJSON() as JSONContent;
}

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
  const paragraph = (content: JSONContent[]) => ({ type: "paragraph", content });
  const runs = (parts: Array<[string, Record<string, Record<string, unknown>>?]>) =>
    parts.map(([text, attrs]) => ({
      type: "text",
      text,
      marks: Object.entries(attrs ?? {}).map(([type, value]) => ({ type, attrs: value })),
    }));
  const element = (type: string, attrs: Record<string, string>) => ({ type, attrs });
  return yDocFromBody([
    paragraph([
      ...runs([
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
      ...runs([[" ü."]]),
    ]),
    paragraph(runs([["<b>a=b \\*c</b>", { highlight: {} }]])),
    paragraph(runs([["code "], ["<b>*x*</b>", { code: {} }]])),
    paragraph([
      ...runs([["<!-- $x$ ==y== --> "]]),
      element("mathInline", { tex: "z" }),
      ...runs([["."]]),
    ]),
    paragraph(runs([["<b>x</b> &#123; &#92; <i>y</i>"]])),
    paragraph([
      ...runs([
        ["<!-- a: b,\n\n \t\n{{atom:a}} \\* https://in.example *y* --> "],
        ["real", { bold: {} }],
        ["."],
      ]),
    ]),
    paragraph([
      ...runs([
        ["<pre>one\n   ", { bold: {} }],
        ["\ntwo</pre> and "],
        ["real", { bold: {} }],
        ["."],
      ]),
    ]),
  ]);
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

// #4110: a hard break's two spaces on a line with nothing else read back as a
// blank line, so a hard break that starts a line is written as a backslash.

// A backslash before a blank line ends the paragraph and reads back as a
// literal backslash.

// Markdown reads no delimiter beside only whitespace as a mark, so it would
// read back as literal asterisks. Whitespace keeps a mark that continues
// through it, or opens or closes beside text, and is written without the
// others. The engine writer's test has the same cases.

// #4947: marked reads a delimiter with punctuation inside as a mark only when
// whitespace or punctuation is outside it.

// Each character of a paragraph with the marks it holds. A typed backslash
// written as an escape reads back as one. Whitespace is compared without its
// marks, since a run of only whitespace is written without them.

// #4139: marks nest in an order whose delimiters the reader reads back. In a
// paragraph with a mark other than code, a typed `*`, `_`, or backtick the
// reader would pair is written as a reference, and a typed backslash before
// punctuation is doubled. Typed characters that pair with nothing keep their
// bytes. The engine writer's test has the same cases.

// The engine keeps a paragraph it can't read as the Markdown the file spells,
// with no mark but code, so a paragraph like that keeps the bytes it had. The
// engine writer's test has the same cases.

// Modeling how the reader pairs these characters takes more steps than the
// writer's limit of 2,097,152, so each of them is written as typed. The engine
// writer's test has the same cases.

// The writer models a block of at most 65,536 cells. The first paragraph has
// 65,536, so its typed asterisks are written as references. The second has
// 65,537, so they are written as typed. The engine writer's test has the same
// cases.

// The underline opens on the space and is written outside the italic. Opened
// with the italic at the text instead, it would read back as literal asterisks.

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

// The file holds such a link as it is when no line in it would end the
// paragraph. When one would, the link is written as references, the way a
// definition is, so no Markdown reads in it, and the parser reads exactly
// those bytes back as the link's text. Either way the document reopens as
// itself and saves the same again, marks and the heading after it included.

// Only exactly the bytes the serializer writes, for a link that holds a line
// that would end its paragraph, read as that link's text. Any other spelling
// reads as such text always has: a block escape as its character, any other
// reference as written, and a line opener as a block.

// The characters `run` searches for a parse sentinel, from the start of each
// search to the sentinel it finds or to the end, and those it compares with
// one where it expects one.

// A link with no text is written as it is only when no line in it can end
// its paragraph. Wherever marked's paragraph rule, its setext rule, or the
// parser ends one, `opensBlock` must say so.

// #4126: a code span keeps its text as written, so a break it spells is text.

// The serializer finds links with no text by marked's rule without running
// marked on each remaining suffix. It must read every text as marked does.

// Seeded texts from the pieces of marked's rule, short and long.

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

  it("refuses edits to unsplittable frontmatter", () => {
    for (const yaml of [
      "&root {a: 1, b: .nan}",
      "!!map {a: 1, b: .nan}",
      "!<tag:yaml.org,2002:map> &root {a: 1, b: .nan}",
      "&root !custom\n{a: 1, b: .nan}",
      "{\n a: 1,\n b: .nan\n}",
      ": note\na: 1\nb: .nan",
      "&root {}",
    ]) {
      const markdown = `---\n${yaml}\n---\n\nBody\n`;
      const doc = markdownToYDoc(markdown);
      try {
        expect(markdownFrontmatterEditsRefused(markdown)).toBe(true);
        expect(frontmatterEditsRefused(doc)).toBe(true);
        expect(yDocToMarkdown(doc)).toBe(markdown);
      } finally {
        doc.destroy();
      }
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
      schemaVersion: 2,
      contentKind: undefined,
    });
    expect(getDohcYDocFrontmatter(doc)).toMatchObject({
      done: false,
      priority: 3,
      status: "open",
    });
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
      const root = readBodySequence(getDohcProseMirrorSchema(), doc);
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
      const rows = new Set(
        placedBoundaries(getDohcProseMirrorSchema(), doc).flatMap(({ path }) =>
          path.filter(({ type }) => type === "tableRow").map(({ id }) => id),
        ),
      );
      doc.getMap("containers").set(`${[...rows][index]}.height`, height);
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

    // Regular-expression runs stand in for parser work: every block rule in
    // marked is one, so re-lexing the rest of the document shows up here.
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

  it("round-trips code blocks whose language holds backticks or tildes", () => {
    for (const language of ["lang`tick", "`leading", "```leading", "~lang`tick"]) {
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
    }
  });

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

  // An empty fence has no body. The codeBlock must be built with no content at
  // all: a text node holding '' is schema-invalid, so markdownToYDoc would
  // throw `RangeError: Empty text nodes are not allowed` and the document would
  // fail to open.

  // Boundary: four spaces is an indented code block, not a fence.

  // Boundary: fences that already worked must keep working.

  // `round-trips fenced code inside $context` covers the quoted container in
  // the export direction only — it starts from a doc, not from markdown.
});

for (const reading of ["source", "projection"] as const) {
  it(`restores literal angles in ${reading}`, () => {
    for (const source of [
      "a > b",
      "x -> y",
      "- step 1 -> step 2",
      "| cell |\n| --- |\n| x>y |",
      "x => y\n\n> q",
    ]) {
      const document = parseRichdocMarkdown(source, reading);
      expect(JSON.stringify(document)).not.toContain("DOHC_PARSE_");
      const saved = serializeRichdocBody(document);
      expect(saved).toContain("&gt;");
      expect(parseRichdocMarkdown(saved, reading)).toEqual(document);
    }
  });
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
