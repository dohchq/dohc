// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "./MarkdownContent";
import { MARKDOWN_SANITIZE_CONFIG, renderSafeMarkdown } from "./markdown";
import { resolveSharedImage, type SharedFile } from "./model";

describe("renderSafeMarkdown", () => {
  it("escapes raw HTML so event handlers never become attributes", () => {
    const html = renderSafeMarkdown(
      'Before <span onmouseover="window.__shareAttack = true">click</span> after.',
    );
    const template = document.createElement("template");
    template.innerHTML = html;

    expect(html).toContain(
      '&lt;span onmouseover="window.__shareAttack = true"&gt;click&lt;/span&gt;',
    );
    expect(template.content.querySelector("span")).toBeNull();
    expect(template.content.querySelector("[onmouseover]")).toBeNull();
  });

  it("renders hostile Markdown inert in the viewer component", async () => {
    const markdown = `
# Shared note

<script>window.__shareAttack = true</script>
<img src=x onerror="window.__shareAttack = true">
<iframe srcdoc="<script>window.__shareAttack = true</script>"></iframe>
<object data="data:text/html,attack"></object>
[run](javascript:alert(document.domain))
![remote](https://attacker.example/tracker.png)
![inline](data:image/svg+xml,<svg onload=alert(1) />)
![safe](/api/view/blob/${"a".repeat(64)})
`;
    const html = renderSafeMarkdown(markdown);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(() => {
      root.render(createElement(MarkdownContent, { markdown }));
    });

    expect(container.querySelector("script, iframe, object")).toBeNull();
    expect(container.querySelector("[onerror], [onload]")).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.querySelector('img[src^="http"]')).toBeNull();
    expect(container.querySelector('img[src^="data:"]')).toBeNull();
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      `/api/view/blob/${"a".repeat(64)}`,
    );
    expect(MARKDOWN_SANITIZE_CONFIG.FORBID_TAGS).toEqual(
      expect.arrayContaining(["script", "iframe", "object", "svg"]),
    );
    expect(MARKDOWN_SANITIZE_CONFIG.ALLOWED_ATTR).not.toContain("onerror");
    expect(container.innerHTML).toContain(html);

    await act(() => root.unmount());
    container.remove();
  });

  it("rewrites an authored blob session to the current viewer session", () => {
    const blobSha256 = "a".repeat(64);
    const authoredSession = "ForeignSes01";
    const currentSession = "CurrentSes01";
    const files = new Map<string, SharedFile>();
    const html = renderSafeMarkdown(
      `![private](/api/view/blob/${blobSha256}?session=${authoredSession})`,
      (href) => resolveSharedImage(href, "note.md", files, currentSession),
    );
    const template = document.createElement("template");
    template.innerHTML = html;

    expect(template.content.querySelector("img")?.getAttribute("src")).toBe(
      `/api/view/blob/${blobSha256}?session=${currentSession}`,
    );
  });

  it("keeps ordinary text and escapes forbidden elements", () => {
    const html = renderSafeMarkdown(`
Plain paragraph text.

- a list item

<script>leakedScriptBody</script>

<style>leakedStyleBody</style>
`);
    const template = document.createElement("template");
    template.innerHTML = html;

    // A custom ALLOWED_TAGS list must name "#text": without it, KEEP_CONTENT:false
    // strips every text node and the viewer renders empty elements.
    expect(html).toContain("Plain paragraph text.");
    expect(html).toContain("a list item");
    expect(html).toContain("&lt;script&gt;leakedScriptBody&lt;/script&gt;");
    expect(html).toContain("&lt;style&gt;leakedStyleBody&lt;/style&gt;");
    expect(template.content.querySelector("script, style")).toBeNull();
    expect(MARKDOWN_SANITIZE_CONFIG.ALLOWED_TAGS).toContain("#text");
    expect(MARKDOWN_SANITIZE_CONFIG.KEEP_CONTENT).toBe(false);
  });

  it("strips hostile class, id, target, and rel attributes through DOMPurify", async () => {
    const DOMPurify = (await import("dompurify")).default;
    const dirty =
      '<div class="evil task-item" id="clobber"><a href="javascript:alert(1)" target="_blank" rel="opener">x</a><a href="/local" target="_blank" rel="evil">y</a><h2 id="bad-id">t</h2><h2 id="h-safe-id">ok</h2></div>';
    const clean = String(DOMPurify.sanitize(dirty, MARKDOWN_SANITIZE_CONFIG));
    const template = document.createElement("template");
    template.innerHTML = clean;

    const div = template.content.querySelector("div")!;
    expect(div.getAttribute("class")).toBe("task-item");
    expect(div.getAttribute("id")).toBeNull();
    const links = template.content.querySelectorAll("a");
    expect(links[0]!.getAttribute("href")).toBeNull();
    expect(links[0]!.getAttribute("target")).toBeNull();
    expect(links[0]!.getAttribute("rel")).toBeNull();
    expect(links[1]!.getAttribute("target")).toBeNull();
    expect(links[1]!.getAttribute("rel")).toBeNull();
    const headings = template.content.querySelectorAll("h2");
    expect(headings[0]!.getAttribute("id")).toBeNull();
    expect(headings[1]!.getAttribute("id")).toBe("h-safe-id");
  });

  it("marks empty tasks inside nested lists, quotes and callouts", () => {
    const html = renderSafeMarkdown(
      "- outer\n  - [ ]\n\n> - [x]\n\n> [!NOTE] Later\n> - [ ]\n>   - [X]\n",
    );
    expect(html.match(/class="task-item[^"]*"/gu)).toEqual([
      'class="task-item"',
      'class="task-item task-item-checked"',
      'class="task-item"',
      'class="task-item task-item-checked"',
    ]);
  });

  // marked's own walk copied its results at every token, so twice the note took four times the work.
  it("copies no more array items per section as a note grows", () => {
    const copied = (sections: number) => {
      const concat = vi.spyOn(Array.prototype, "concat");
      try {
        renderSafeMarkdown("## Topic\n\nSome **bold** words.\n\n- one\n- two\n\n".repeat(sections));
        return concat.mock.contexts.reduce<number>(
          (total, list) => total + (list as unknown[]).length,
          0,
        );
      } finally {
        concat.mockRestore();
      }
    };
    expect(copied(200)).toBeLessThanOrEqual(copied(100) * 2);
  });
});
