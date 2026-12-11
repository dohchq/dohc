// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { reshapedSeedClientId, seedClientId } from "@dohc/live-session-contract/seed-client";
import { resolveMarkdownSource } from "./artifact-markdown.js";
import { documentEditUpdate, settledDocumentMarkdown } from "./document-edit.js";
import { markdownToYDoc, yDocToMarkdown } from "./import-export.js";
import { checkMarkdownWitness } from "./lossy-markdown.js";
import { BODY_SEQUENCE_FIELD } from "./bodySequenceStore.js";
import { newBodyWeight } from "./bodySequenceWriter.js";
import { bodySequenceEngineNodes } from "./bodySequenceIntake.js";
import { readBodySequence } from "./bodySequenceYjs.js";
import { editorOn, note, page, schema, stopEveryone } from "./bodySequenceTestSupport.js";
import { shortLink, storedMarkAttrs } from "./linkSpelling.js";

afterEach(stopEveryone);

// Read by the engine's `ydoc/link_spelling.rs` tests.
const WITNESS_FILE = join(import.meta.dirname, "fixtures", "link-spelling-witness.json");
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/** Every link attribute object the note's sequence stores. */
function storedLinks(doc: Y.Doc): Record<string, unknown>[] {
  const links: Record<string, unknown>[] = [];
  for (const piece of doc.getText(BODY_SEQUENCE_FIELD).toDelta() as {
    attributes?: { link?: Record<string, unknown> };
  }[])
    if (piece.attributes?.link) links.push(piece.attributes.link);
  return links;
}

const reread = (markdown: string, linkSpelling = true) => {
  const doc = markdownToYDoc(markdown, { linkSpelling });
  try {
    return { markdown: yDocToMarkdown(doc), links: storedLinks(doc) };
  } finally {
    doc.destroy();
  }
};

describe("link spelling", () => {
  it("keeps the seed client and bytes of a note with a bracket link", () => {
    for (const [markdown, client, digest, reshaped] of [
      [
        "Read [x](https://a.example) now.\n",
        2668119152,
        "ba32e9b79c40de6816d0d9cabd08660d0043c27c126d5d451723e6cecac3eeac",
        3017332761,
      ],
      [
        "Read [x](https://a.example) now.\r\n",
        3587331299,
        "5d7bad6915fe2bf3c7af4f318d64cb98fe6ca5bcf4715bcdca0836dcd646a7ca",
        3946959415,
      ],
    ] as const) {
      const fields = ["workspace", "main", "object", "richdoc", "head-moment", sha(markdown)];
      expect(seedClientId(fields, 2)).toBe(client);
      // A seed whose import stores a short spelling gets its own client; the engine pins the same.
      expect(reshapedSeedClientId(fields)).toBe(reshaped);
      expect([seedClientId(fields, 1), client]).not.toContain(reshaped);
      const seed = markdownToYDoc(markdown, { clientID: client });
      expect(yDocToMarkdown(seed)).toBe(markdown);
      expect(storedLinks(seed)).toEqual([
        {
          href: "https://a.example",
          target: "_blank",
          rel: "noopener noreferrer nofollow",
          class: null,
          title: null,
        },
      ]);
      expect(sha(Y.encodeStateAsUpdate(seed))).toBe(digest);
      seed.destroy();
    }
  });

  it("stores no spelling for a file read without spellings", () => {
    const read = reread("See https://a.example, <b@c.example> and www.d.example.\n", false);
    expect(read.markdown).toBe(
      "See [https://a.example](https://a.example), [b@c.example](mailto:b@c.example) and [www.d.example](http://www.d.example).\n",
    );
    expect(read.links.every((link) => !("spelling" in link))).toBe(true);
  });

  it.each([
    "See https://a.example/x_y?q=1 now.\n",
    "https://a.example\n",
    "End at https://a.example.\n",
    "Ask (or not) https://a.example? Yes.\n",
    "Write to a.b+c@d.example, then wait.\n",
    "Visit www.a.example today.\n",
    "Angle <https://a.example/x_y> and <a@b.example>.\n",
    "# Heading https://a.example\n",
    "- item <https://a.example>\n",
    "> quote a@b.example\n",
    "Line one  \nhttps://a.example\n",
    "Soft\nhttps://a.example\n",
    "| a                 | b             |\n| ----------------- | ------------- |\n| https://a.example | <c@d.example> |\n",
  ])("writes back the short spelling of %j", (markdown) => {
    const first = reread(markdown);
    expect(first.markdown).toBe(markdown);
    expect(first.links.length).toBeGreaterThan(0);
    expect(first.links.every((link) => typeof link.spelling === "string")).toBe(true);
    expect(reread(first.markdown)).toEqual(first);
  });

  it.each([
    ["<https://a.example>x", "[https://a.example](https://a.example)x"],
    ["x<https://a.example>", "x[https://a.example](https://a.example)"],
    ["**<https://a.example>**", "[**https://a.example**](https://a.example)"],
    ["<https://a.example/a&amp;b>", "[https://a.example/a&amp;b](https://a.example/a&amp;b)"],
    ["<https://a.example/(x)>", "[https://a.example/(x)](https://a.example/(x))"],
  ])("writes %j in brackets", (markdown, written) => {
    const read = reread(`${markdown}\n`);
    expect(read.markdown).toBe(`${written}\n`);
    expect(reread(read.markdown)).toEqual(reread(`${written}\n`));
  });

  it("writes brackets once the label or destination no longer match", () => {
    expect(shortLink("bareUrl", "https://a.example", "https://b.example")).toBeNull();
    expect(shortLink("angle", "a@b.example", "a@b.example")).toBeNull();
    expect(shortLink("bareEmail", "a@b.example", "mailto:a@b.example")).toBe("a@b.example");
    expect(shortLink("bareUrl", "www.a.example", "https://www.a.example")).toBeNull();
  });

  it("leaves out a missing or invalid spelling from stored attributes", () => {
    expect(storedMarkAttrs("link", { href: "h", spelling: null })).toEqual({ href: "h" });
    expect(storedMarkAttrs("link", { href: "h", spelling: "loud" })).toEqual({ href: "h" });
    expect(storedMarkAttrs("link", { href: "h", spelling: "angle" })).toEqual({
      href: "h",
      spelling: "angle",
    });
    expect(storedMarkAttrs("bold", {})).toEqual({});
  });

  it("writes no spelling when an editor makes a link", () => {
    const base = page(note("Read this"), 7);
    const a = editorOn(base);
    a.view.dispatch(
      a.view.state.tr.addMark(1, 5, schema.marks.link!.create({ href: "https://a.example" })),
    );
    expect(storedLinks(base.doc)).toEqual([
      {
        href: "https://a.example",
        target: "_blank",
        rel: "noopener noreferrer nofollow",
        class: null,
        title: null,
      },
    ]);
  });

  it("reads an invalid stored spelling as none, and costs its key", () => {
    const valid = markdownToYDoc("Go <https://a.example> now\n", { linkSpelling: true });
    const shown = readBodySequence(schema, valid);
    expect(newBodyWeight(schema, shown, (_node, index) => index.toString(36))).not.toBe(false);
    const nodes = bodySequenceEngineNodes(valid);
    let at = 0;
    for (const piece of valid.getText(BODY_SEQUENCE_FIELD).toDelta() as {
      insert: unknown;
      attributes?: object;
    }[]) {
      if (piece.attributes && "link" in piece.attributes) break;
      at += typeof piece.insert === "string" ? piece.insert.length : 1;
    }
    for (const spelling of ["loud", null, 3, { a: 1 }]) {
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(valid));
      const text = copy.getText(BODY_SEQUENCE_FIELD);
      const link = { ...storedLinks(copy)[0]!, spelling };
      copy.transact(() => text.format(at, "https://a.example".length, { link }));
      expect(yDocToMarkdown(copy)).toBe("Go [https://a.example](https://a.example) now\n");
      expect(bodySequenceEngineNodes(copy)).toBe(nodes);
      copy.destroy();
    }
    valid.destroy();
  });

  it("proves a witness saved under either reading", () => {
    const source = "* item <https://a.example>\n";
    for (const linkSpelling of [false, true]) {
      const doc = markdownToYDoc(source, { linkSpelling });
      const canonical = yDocToMarkdown(doc);
      expect(canonical).toBe(
        linkSpelling
          ? "- item <https://a.example>\n"
          : "- item [https://a.example](https://a.example)\n",
      );
      const meta = doc.getMap("meta");
      meta.set("dohcMarkdownSource", source);
      meta.set("dohcMarkdownSourceSha256", sha(source));
      meta.set("dohcMarkdownSourceProjectionSha256", sha(canonical));
      expect(resolveMarkdownSource(doc, canonical)).toEqual({ kind: "verified", markdown: source });
      expect(checkMarkdownWitness(source, sha(source), sha(canonical))).toBe(true);
      doc.destroy();
    }
  });
  // The first reading writes the link text's `+` as `&#43;`, which shows as
  // `+`, so a witness saved under either reading proves the note.
  it("proves a witness saved without spellings when the first reading keeps the meaning", () => {
    const source = "Go https://a.example/x++z end.\n";
    const projected = (linkSpelling: boolean) => {
      const doc = markdownToYDoc(source, { linkSpelling });
      try {
        return yDocToMarkdown(doc);
      } finally {
        doc.destroy();
      }
    };
    expect(checkMarkdownWitness(source, sha(source), sha(projected(false)))).toBe(true);
    expect(checkMarkdownWitness(source, sha(source), sha(projected(true)))).toBe(true);
  });

  it("pins a note under each reading, with the witness of its file, for the engine to keep", () => {
    const source = "* see https://a.example and <b@c.example>\n";
    const made = [false, true].map((linkSpelling) => {
      const doc = markdownToYDoc(source, { linkSpelling, clientID: 7 });
      try {
        const canonical = yDocToMarkdown(doc);
        const meta = doc.getMap("meta");
        meta.set("dohcMarkdownSource", source);
        meta.set("dohcMarkdownSourceSha256", sha(source));
        meta.set("dohcMarkdownSourceProjectionSha256", sha(canonical));
        expect(resolveMarkdownSource(doc, canonical)).toEqual({
          kind: "verified",
          markdown: source,
        });
        const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
        return { linkSpelling, source, canonical, update };
      } finally {
        doc.destroy();
      }
    });
    if (process.env.BODY_SEQUENCE_WRITE_FIXTURES === "1")
      writeFileSync(WITNESS_FILE, `${JSON.stringify(made, null, 2)}\n`);
    expect(JSON.parse(readFileSync(WITNESS_FILE, "utf8"))).toEqual(made);
  });
});

describe("a Markdown edit beside a short link", () => {
  it.each([
    ["See https://a.example then old\n", "See https://a.example then new *x*\n"],
    ["Mail <b@c.example> then old\n", "Mail <b@c.example> then new *x*\n"],
    ["See https://a.example\n\nthen old\n", "See https://a.example\n\nthen new *x*\n"],
  ])("replaces only the text asked for in %j and keeps the link's spelling", (markdown, edited) => {
    const doc = markdownToYDoc(markdown, { linkSpelling: true });
    const update = documentEditUpdate(
      Y.encodeStateAsUpdate(doc),
      { find: "old", replacement: "new *x*" },
      { keepBlocks: true },
    )!;
    Y.applyUpdate(doc, update);
    expect(yDocToMarkdown(doc)).toBe(edited);
    doc.destroy();
  });

  it.each([
    ["See https://a.example, then old\n", ", then", "! so", "See https://a.example! so old\n"],
    ["See <https://a.example> then old\n", "See", "Go", "Go <https://a.example> then old\n"],
    ["See https://a.example then old\n", "See ", "Go ", "Go https://a.example then old\n"],
    [
      "| a                 | b   |\n| ----------------- | --- |\n| https://a.example | old |\n",
      "old",
      "new",
      "| a                 | b   |\n| ----------------- | --- |\n| https://a.example | new |\n",
    ],
    // A link the file wrote in brackets stays in brackets.
    ["See <https://a.example>—old\n", "—", "–", "See [https://a.example](https://a.example)–old\n"],
    // Text the edit touches reads as Markdown does, without the file's spelling.
    [
      "See https://a.example then old\n",
      "https://a.example",
      "https://b.example",
      "See [https://b.example](https://b.example) then old\n",
    ],
  ])("edits %j beside or inside a short link", (markdown, find, replacement, edited) => {
    const doc = markdownToYDoc(markdown, { linkSpelling: true });
    Y.applyUpdate(
      doc,
      documentEditUpdate(Y.encodeStateAsUpdate(doc), { find, replacement }, { keepBlocks: true })!,
    );
    expect(yDocToMarkdown(doc)).toBe(edited);
    doc.destroy();
  });

  it("reads an unopened note's short links as an edit to it finds them", () => {
    expect(settledDocumentMarkdown("See https://a.example then <b@c.example>\n")).toBe(
      "See https://a.example then <b@c.example>\n",
    );
  });

  it("still changes a short link whose destination the edit changes", () => {
    const doc = markdownToYDoc("See https://a.example then old\n", { linkSpelling: true });
    const update = documentEditUpdate(
      Y.encodeStateAsUpdate(doc),
      { find: "https://a.example", replacement: "[https://a.example](https://b.example)" },
      { keepBlocks: true },
    )!;
    Y.applyUpdate(doc, update);
    expect(yDocToMarkdown(doc)).toBe("See [https://a.example](https://b.example) then old\n");
    doc.destroy();
  });
});
