// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { buildStandaloneDocumentHtml } from "./documentExport";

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
