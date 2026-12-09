// @vitest-environment jsdom
import { Fragment } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import { mountLiveBodyEditor, renderReadOnlyBody } from "./browser-editor.js";
import commonmark from "./fixtures/commonmark-edit-meaning.json" with { type: "json" };
import { markdownToYDoc, NoteDoesNotFitError, readNote } from "./import-export.js";

const OPTIONS = { linkSpelling: true, literalPunctuation: true } as const;

const NOTES = {
  "headings, marks and links": `# Trip

## Day 1

Some **bold**, *italic*, ~~struck~~, \`code\`, ==marked== and [a link](https://example.com "Title").
A bare https://example.org and <mail@example.com>.

### Day 2

Line one\\
line two after a break.
`,
  lists: `- one
- two
  - nested **bold**
  -

1. first
2. second

- [ ] open to-do
- [x] done to-do
- [ ]
`,
  "quotes, code, rules and raw HTML": `> A quote
> over two lines

\`\`\`ts
const a = 1;

\`\`\`

---

<div>raw html</div>

[ref]: https://example.com
`,
  table: `| Name | Count |
| :--- | ---: |
| a \`x\` | 1 |
| **b** | |
`,
  "images and frontmatter": `---
title: Trip
tags: [a, b]
---

![A beach](beach.png "Sunny") and ![](blank.png)

![](only.png)
`,
  empty: "",
  "blank paragraphs": "a\n\n\n\nb\n",
};

function drawnByEditor(markdown: string): string {
  const host = document.createElement("div");
  const doc = markdownToYDoc(markdown, OPTIONS);
  const editor = mountLiveBodyEditor(host, {
    doc,
    label: "Trip",
    canEdit: () => false,
    edit: () => false,
  });
  // The editor selects a note's first node when no text comes before it; nothing on the page styles that selection.
  for (const selected of host.querySelectorAll(".ProseMirror-selectednode")) {
    selected.classList.remove("ProseMirror-selectednode");
    if (selected.classList.length === 0) selected.removeAttribute("class");
    selected.removeAttribute("draggable");
  }
  const html = host.innerHTML;
  editor.destroy();
  doc.destroy();
  return html;
}

function drawnStatic(markdown: string): string {
  const host = document.createElement("div");
  const { body, doc } = readNote(markdown, OPTIONS);
  renderReadOnlyBody(host, body, { label: "Trip" });
  doc.destroy();
  return host.innerHTML;
}

describe("a note's body drawn read-only without an editor", () => {
  it.each(Object.entries(NOTES))("draws %s as the read-only editor does", (_name, markdown) => {
    expect(drawnStatic(markdown)).toBe(drawnByEditor(markdown));
  });

  it("draws every CommonMark example that fits a note as the read-only editor does", () => {
    let drawn = 0;
    for (const { example, markdown } of commonmark.examples) {
      try {
        readNote(markdown, OPTIONS).doc.destroy();
      } catch (error) {
        if (error instanceof NoteDoesNotFitError) continue;
        throw error;
      }
      expect(drawnStatic(markdown), `example ${example}`).toBe(drawnByEditor(markdown));
      drawn += 1;
    }
    expect(drawn).toBeGreaterThan(400);
  });

  it("keeps a to-do's box as the note has it when tapped, and doesn't follow a link", () => {
    const host = document.createElement("div");
    document.body.append(host);
    renderReadOnlyBody(host, readNote("- [ ] open\n\n[a link](https://example.com)\n").body, {
      label: "Trip",
    });
    const box = host.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    box.click();
    expect(box.checked).toBe(false);
    const link = new MouseEvent("click", { bubbles: true, cancelable: true });
    host.querySelector("a")!.dispatchEvent(link);
    expect(link.defaultPrevented).toBe(true);
    host.remove();
  });

  it("gives a line ending in a line break after an image no separator, as the editor does", () => {
    // Markdown can't end a line with a break, so the line is built from the image's own note.
    const { body, doc } = readNote("![](a.png)\n", OPTIONS);
    const { schema } = body.type;
    const image = body.firstChild!.firstChild!;
    const line = schema.nodes.paragraph!.create(null, [image, schema.nodes.hardBreak!.create()]);
    const host = document.createElement("div");
    renderReadOnlyBody(host, body.copy(Fragment.from(line)), { label: "Trip" });
    doc.destroy();
    expect(host.querySelector(".ProseMirror-separator")).toBeNull();
    expect(host.querySelector("p")!.lastElementChild!.className).toBe("ProseMirror-trailingBreak");
  });

  it("reads the note's properties from the document it returns", () => {
    const { doc } = readNote("---\ntitle: Trip\ncount: 3\n---\n\nBody\n", OPTIONS);
    expect(doc.getMap("frontmatter").toJSON()).toMatchObject({ title: "Trip", count: 3 });
    expect(doc.getText("bodySequence").length).toBe(0);
    doc.destroy();
  });
});
