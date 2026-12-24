// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { buildStandaloneDocumentHtml } from "./documentExport";

describe("buildStandaloneDocumentHtml", () => {
  it("escapes an untrusted title so it cannot break out of <title> or an attribute", () => {
    const malicious = buildStandaloneDocumentHtml(
      '---\ntitle: "</title><script>evil()</script>"\n---\nbody',
      "fallback",
    );
    expect(malicious).not.toContain("<script>evil()</script>");
    expect(malicious).toContain("&lt;script&gt;evil()&lt;/script&gt;");
  });

  it("emits NO src for a `..` traversal, keeping the alt text", () => {
    const html = buildStandaloneDocumentHtml("![escape](../../outside.png)", "fallback");
    expect(html).not.toContain("../../outside.png");
    expect(html).not.toContain('src=""');
    expect(html).toContain('alt="escape"');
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
