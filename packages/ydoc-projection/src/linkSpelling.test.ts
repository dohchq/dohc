// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { reshapedSeedClientId, seedClientId } from "@dohc/live-session-contract/seed-client";
import { resolveMarkdownSource } from "./artifact-markdown.js";
import { documentEditUpdate } from "./document-edit.js";
import { markdownToYDoc, yDocToMarkdown } from "./import-export.js";
import { checkMarkdownWitness } from "./lossy-markdown.js";
import { BODY_SEQUENCE_FIELD } from "./bodySequenceStore.js";
import { stopEveryone } from "./bodySequenceTestSupport.js";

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

const reread = (markdown: string) => {
  const doc = markdownToYDoc(markdown, { linkSpelling: true });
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

  it.each([
    "See https://a.example/x_y?q=1 now.\n",
    "Angle <https://a.example/x_y> and <a@b.example>.\n",
  ])("writes back the short spelling of %j", (markdown) => {
    const first = reread(markdown);
    expect(first.markdown).toBe(markdown);
    expect(first.links.length).toBeGreaterThan(0);
    expect(first.links.every((link) => typeof link.spelling === "string")).toBe(true);
    expect(reread(first.markdown)).toEqual(first);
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
  it.each([["See https://a.example then old\n", "See https://a.example then new *x*\n"]])(
    "replaces only the text asked for in %j and keeps the link's spelling",
    (markdown, edited) => {
      const doc = markdownToYDoc(markdown, { linkSpelling: true });
      const update = documentEditUpdate(
        Y.encodeStateAsUpdate(doc),
        { find: "old", replacement: "new *x*" },
        { keepBlocks: true },
      )!;
      Y.applyUpdate(doc, update);
      expect(yDocToMarkdown(doc)).toBe(edited);
      doc.destroy();
    },
  );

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
