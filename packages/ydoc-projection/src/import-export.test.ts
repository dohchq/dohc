import { describe, expect, it } from "vitest";
import type { JSONContent } from "@tiptap/core";
import pipelineFixtureJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-field-pipeline.json";
import frontmatterFixtureJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-frontmatter.json";
import rawHtml from "./fixtures/raw-html.json";
import * as Y from "yjs";
import {
  CURRENT_READING,
  keepsFileSpelling,
  getDohcProseMirrorSchema,
  getDohcYDocFrontmatter,
  getDohcYDocMeta,
  yDocToMarkdown,
  markdownToYDoc,
  parseRichdocMarkdown,
  plainTextToYDoc,
  serializeRichdocBody,
} from "./import-export.js";
import { DeletedText, findUnsentText } from "./removedText.js";
import { writeNewBody } from "./bodySequenceWriter.js";
import { placedBoundaries, readBodySequence } from "./bodySequenceYjs.js";
import { FRONTMATTER_EDIT_REFUSED_MESSAGE, loadMarkdownFrontmatter } from "./frontmatter.js";
import { setFrontmatterValue } from "./frontmatter-map.js";

type ExpectedMarkdownFragment = string | RegExp;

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
    for (const source of sealedSources(rawHtml.document)) expect(saved).toContain(source);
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

// The pieces a document holds as the file spells them.
function sealedSources(node: JSONContent): string[] {
  if (node.type === "rawBlock" || node.type === "rawInline") return [String(node.attrs?.source)];
  return (node.content ?? []).flatMap(sealedSources);
}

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
      "aliases of a long string",
      `---\ns: &s "${"x".repeat(2_000_000)}"\nv: [${Array(256).fill("*s").join(", ")}]\n---\n`,
    ],
  ])("refuses frontmatter that would expand past its budgets: %s", (_name, markdown) => {
    expect(loadMarkdownFrontmatter(markdown)).toBeUndefined();
  });

  it("refuses a forged frontmatter source that carries body text", () => {
    const doc = markdownToYDoc("---\npriority: !custom high\n---\n\nReal body");
    doc
      .getMap("meta")
      .set("dohcFrontmatterSource", "---\npriority: !custom high\n---\n\ninjected body\n");
    try {
      expect(() => yDocToMarkdown(doc)).toThrow(FRONTMATTER_EDIT_REFUSED_MESSAGE);
    } finally {
      doc.destroy();
    }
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

  // The image is inline. Tiptap's paragraph hands back a lone image bare, which
  // left an invalid document that an editor rewrote when it bound the body.
  it("keeps inline content in image descriptions", () => {
    const image = parseRichdocMarkdown("![Math $x$ and ==hello== {{atom:time now}}](a.png)")
      .content?.[0]?.content?.[0];
    expect(image?.attrs?.alt).toBe("Math x and hello {{atom:time now}}");
  });

  it("keeps a literal backslash at the end of a highlight in an image description", () => {
    const doc = markdownToYDoc("![==a\\\\==](a.png)", CURRENT_READING);
    try {
      const body = readBodySequence(getDohcProseMirrorSchema(), doc);
      expect(body.firstChild?.firstChild?.attrs.alt).toBe("a\\");
    } finally {
      doc.destroy();
    }
  });

  it("uses the reshaped seed for new image descriptions without changing existing reshaped seeds", () => {
    const source = "![a $x$ b](a.png)\n";
    expect(keepsFileSpelling(source)).toBe(true);
    expect(keepsFileSpelling("![a x b](a.png)\n")).toBe(false);
    const current = markdownToYDoc(source, { clientID: 17, ...CURRENT_READING });
    const withLink = source + "\nhttps://example.com\n";
    const previous = markdownToYDoc(withLink.replace("$x$", ""), {
      clientID: 17,
      ...CURRENT_READING,
    });
    const seeded = markdownToYDoc(withLink, { clientID: 17, ...CURRENT_READING });
    try {
      expect(yDocToMarkdown(current)).toBe("![a x b](a.png)\n");
      expect(keepsFileSpelling(withLink)).toBe(true);
      expect(Y.encodeStateAsUpdate(seeded)).toEqual(Y.encodeStateAsUpdate(previous));
    } finally {
      current.destroy();
      previous.destroy();
      seeded.destroy();
    }
  });

  it("writes unsent images with the note's escaping and title", () => {
    const markdown = '![a\\]b](<my file.png> "title")';
    const doc = markdownToYDoc(markdown);
    try {
      expect(findUnsentText(doc, Y.encodeStateAsUpdate(doc), new DeletedText()).text).toBe(
        markdown,
      );
    } finally {
      doc.destroy();
    }
  });

  it("keeps bold on just the first adjacent inline code run", () => {
    const body = serializeRichdocBody({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a", marks: [{ type: "bold" }, { type: "code" }] },
            { type: "text", text: "b", marks: [{ type: "code" }] },
          ],
        },
      ],
    });
    expect(body.trim()).toBe("**`a`**`b`");
  });

  it("keeps a standalone image in a paragraph", () => {
    const markdown = '![alt text](assets/pic.png "Title")\n';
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
});

// A bare TaskItem takes `paragraph+`, so an indented list under a checkbox is
// schema-invalid and the Y.Doc -> ProseMirror conversion returned an empty
// document: the whole task list disappeared on open.
it("keeps a list nested inside a task item", () => {
  const markdown = "- [ ] parent\n  - child one\n  - child two\n";
  expect(yDocToMarkdown(markdownToYDoc(markdown))).toBe(markdown);
});

// CommonMark lets a fenced code block's opener carry up to three leading
// spaces. markdownToYDoc must keep a top-level fence indented 1-3 spaces.
// Dropping it with its whole body would write the deletion back to disk when
// such a document opens and settles.
it("keeps a code fence indented by three spaces", () => {
  const blocks =
    yDocBodyJSON(markdownToYDoc("Para\n\n   ~~~ts\nconst a = 1\n   ~~~\n\nAfter")).content ?? [];
  expect(blocks.map((block) => block.type)).toEqual(["paragraph", "codeBlock", "paragraph"]);
  expect(blocks[1]?.content).toEqual([{ type: "text", text: "const a = 1" }]);
  expect(blocks[1]?.attrs?.language).toBe("ts");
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
