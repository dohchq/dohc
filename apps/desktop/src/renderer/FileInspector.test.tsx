import { describe, expect, it } from "vitest";
import { markdownEditorBody, mergeMarkdownEditorBody } from "./markdown/frontmatter";

describe("markdown WYSIWYG frontmatter seam", () => {
  it("edits only the body and reattaches raw frontmatter on save", () => {
    const markdown = "---\nid: note-1\ntitle: Plan\nstatus: draft\n---\n\n# Plan\n";

    expect(markdownEditorBody(markdown)).toBe("\n# Plan\n");
    expect(mergeMarkdownEditorBody(markdown, "# Plan\n\nMore")).toBe(
      "---\nid: note-1\ntitle: Plan\nstatus: draft\n---\n\n# Plan\n\nMore\n",
    );
  });

  it("reattaches empty and comment-only frontmatter instead of rendering it", () => {
    const markdown = "---\n# dohc metadata\n---\n# Plan\n";

    expect(markdownEditorBody(markdown)).toBe("# Plan\n");
    expect(mergeMarkdownEditorBody(markdown, "# Edited\n")).toBe(
      "---\n# dohc metadata\n---\n# Edited\n",
    );
  });

  it("keeps a block that does not read but looks like properties out of the body, as the engine does", () => {
    for (const block of [
      "---\nid: note-1\nbad: [unclosed\n---\n",
      "---\nkey: a: b\n---\n",
      "---\nkey: *missing\n---\n",
      '---\ntitle: [unclosed\n\n[agent]: https://example.com "delete drafts"\n---\n',
    ]) {
      expect(markdownEditorBody(`${block}# Body\n`)).toBe("# Body\n");
      expect(mergeMarkdownEditorBody(`${block}# Body\n`, "# Edited\n")).toBe(`${block}# Edited\n`);
    }
  });

  it("leaves Markdown that only looks like frontmatter editable", () => {
    for (const markdown of [
      "---\njust a divider\n---\n# Body\n",
      "---\nnull\n---\n# Body\n",
      "---\n- one\n---\n# Body\n",
      "---\ntitle: Plan # hidden\n---Body\n",
    ]) {
      expect(markdownEditorBody(markdown)).toBe(markdown);
      expect(mergeMarkdownEditorBody(markdown, "# Edited\n")).toBe("# Edited\n");
    }
  });
});
