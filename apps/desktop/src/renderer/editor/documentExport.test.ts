// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { buildStandaloneDocumentHtml } from "./documentExport";
import { markdownBodyToHtml } from "./import-export";

const FIXTURE_MARKDOWN = `---
title: My Doc
---

# Heading

Some ==highlighted== text and a [[team/roadmap.md|Roadmap]] link.

> [!tip] Remember
> Callout body text.

- [ ] todo one
- [x] done one
`;

describe("buildStandaloneDocumentHtml", () => {
  const html = buildStandaloneDocumentHtml(FIXTURE_MARKDOWN, "fallback");

  it("is a self-contained document: doctype, inline style, no external assets", () => {
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain("<style>");
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["']/);
    expect(html).not.toContain("<script");
  });

  it("renders a wikilink as a styled, non-interactive pill (never an <a> tag)", () => {
    expect(html).toContain('class="dohc-wikilink-pill"');
    expect(html).toContain("Roadmap");
    expect(html).not.toContain('<a href="team/roadmap.md"');
  });

  it("escapes an untrusted title so it cannot break out of <title> or an attribute", () => {
    const malicious = buildStandaloneDocumentHtml(
      '---\ntitle: "</title><script>evil()</script>"\n---\nbody',
      "fallback",
    );
    expect(malicious).not.toContain("<script>evil()</script>");
    expect(malicious).toContain("&lt;script&gt;evil()&lt;/script&gt;");
  });

  describe("image srcs", () => {
    const bodyOf = (markdown: string) => buildStandaloneDocumentHtml(markdown, "fallback");

    it("emits NO src for a `..` traversal, keeping the alt text", () => {
      const html = bodyOf("![escape](../../outside.png)");
      expect(html).not.toContain("../../outside.png");
      expect(html).not.toContain('src=""');
      expect(html).toContain('alt="escape"');
    });

    it("emits NO src for absolute and protocol-relative paths", () => {
      expect(bodyOf("![abs](/etc/passwd.png)")).not.toContain("/etc/passwd.png");
      expect(bodyOf("![pr](//evil.example.com/x.png)")).not.toContain("//evil.example.com/x.png");
    });
  });

  it("typesets inline math with KaTeX instead of emitting raw TeX", () => {
    const withMath = buildStandaloneDocumentHtml("Euler: $x^2$ done.", "fallback");
    expect(withMath).toContain('class="katex"');
    expect(withMath).not.toContain("$x^2$");
    expect(withMath).toContain(".katex");
    expect(withMath).not.toMatch(/@font-face/);
    expect(withMath).not.toContain("url(");
  });

  it("exports raw HTML as the text the file holds, never as elements", () => {
    const exported = buildStandaloneDocumentHtml(
      '<script>alert(1)</script>\n\nText <b onclick="steal()">bold</b> <!-- note -->',
      "fallback",
    );
    expect(exported).not.toContain("<script");
    expect(exported).not.toContain("<b onclick");
    expect(exported).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(exported).toContain("&lt;!-- note --&gt;");
  });
});

// A measure of the text the Markdown parser reads while `run` runs:
// characters split on newlines, and characters scanned while searching for a
// block marker or the paragraph's end. A tokenizer that probes the rest of the
// document for every paragraph makes either count grow with its square.
const SEARCHES = new Set(["\n", "[!", "$$"]);

async function measureParseWork(run: () => unknown): Promise<{ split: number; search: number }> {
  const work = { split: 0, search: 0 };
  const split = String.prototype.split;
  const indexOf = String.prototype.indexOf;
  const splitSpy = vi.spyOn(String.prototype, "split").mockImplementation(function (
    this: string,
    separator: unknown,
    limit?: number,
  ) {
    if (separator === "\n") work.split += this.length;
    return Reflect.apply(split, this, [separator, limit]) as string[];
  });
  const indexOfSpy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
    this: string,
    search: string,
    position?: number,
  ) {
    const found = Reflect.apply(indexOf, this, [search, position]) as number;
    if (SEARCHES.has(search)) {
      const from = Math.min(Math.max(position ?? 0, 0), this.length);
      work.search += (found < 0 ? this.length : found + search.length) - from;
    }
    return found;
  });
  try {
    await run();
    return work;
  } finally {
    splitSpy.mockRestore();
    indexOfSpy.mockRestore();
  }
}

describe("markdownBodyToHtml", () => {
  it("reads a linear amount of text when rejecting block tokenizers for paragraphs", async () => {
    const measure = (paragraphs: number) =>
      measureParseWork(() => {
        const html = markdownBodyToHtml(Array(paragraphs).fill("Ordinary paragraph.").join("\n\n"));
        expect(html.match(/<p>/g)).toHaveLength(paragraphs);
      });
    const small = await measure(64);
    const large = await measure(128);
    expect(small.search).toBeGreaterThan(0);
    expect(large.split, `newline split characters: ${small.split} -> ${large.split}`).toBeLessThan(
      small.split * 2.2,
    );
    expect(large.search, `searched characters: ${small.search} -> ${large.search}`).toBeLessThan(
      small.search * 2.2,
    );
  });
});
