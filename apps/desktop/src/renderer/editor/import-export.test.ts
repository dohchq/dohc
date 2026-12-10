import { describe, expect, it } from "vitest";
import type { JSONContent } from "@tiptap/core";
import {
  getDohcYDocFrontmatter,
  markdownToYDoc,
  serializeRichdocBody,
} from "@dohc/ydoc-projection";
import { escapeHighlightMarkdown } from "@dohc/ydoc-projection/markdown-extensions";
import { yDocToMarkdown } from "./import-export";
import { noteEditorDoc } from "./testDocs";

type ExpectedMarkdownFragment = string | RegExp;

// The Markdown the editor writes for a body, as a saved note ends it.
function bodyMarkdown(content: JSONContent[]): string {
  return `${serializeRichdocBody(escapeHighlightMarkdown({ type: "doc", content })).trimEnd()}\n`;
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

describe("desktop editor markdown round-trip", () => {
  it("keeps malformed frontmatter visible instead of dropping it", () => {
    const input = ["---", "id: atom_1", "bad: [unclosed", "---", "# Body"].join("\n");

    const doc = markdownToYDoc(input);
    const output = yDocToMarkdown(doc);

    expect(getDohcYDocFrontmatter(doc)).toEqual({});
    expect(output).toContain("id: atom_1");
    expect(output).toContain("bad: [unclosed");
    expect(output).toContain("# Body");
  });

  it("is idempotent: a second round-trip is a no-op (the byte-stable-on-disk gate)", () => {
    // The round-trip normalizes on the first pass (list markers, escaping,
    // frontmatter key order) but must be stable thereafter — the desktop only
    // writes on real edits, so once === twice is what keeps disk bytes from
    // churning on every settle.
    const input = [
      "---",
      "title: Notes",
      "id: n1",
      "tags:",
      "  - a",
      "  - b",
      "---",
      "",
      "# Heading",
      "",
      "A paragraph with **bold** and a [[wiki/link|Label]] and an {rate: 150} atom.",
      "",
      "- one",
      "- two",
      "",
      "> a quote",
      "",
      "```ts",
      "const x = 1",
      "```",
    ].join("\n");

    const once = yDocToMarkdown(markdownToYDoc(input));
    const twice = yDocToMarkdown(markdownToYDoc(once));
    expect(twice).toBe(once);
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
      bodyMarkdown([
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
    ).toBe("![split]()\n");
    // Backslash traversal (a Windows-style `..\secret\pic.png`) stays blocked:
    // backslashes are folded to '/' before the check and a `..` backslash path
    // is never legitimate authored markdown (unlike a forward-slash `../`,
    // which is now preserved above). Driven through the node attrs directly so
    // the raw backslashes reach the sanitizer verbatim.
    expect(
      bodyMarkdown([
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
    ).toBe("![backslash]()\n");
  });
});

// A bare TaskItem takes `paragraph+`, so an indented list under a checkbox is
// schema-invalid and the Y.Doc -> ProseMirror conversion returned an empty
// document: the whole task list disappeared on open.
describe("a list nested inside a task item", () => {
  const CASES = [
    ["bullet", "- [ ] parent\n  - child one\n  - child two"],
    ["ordered", "- [x] parent\n  1. first\n  2. second"],
    ["task", "- [ ] parent\n  - [x] done child\n  - [ ] open child"],
  ] as const;

  for (const [kind, markdown] of CASES) {
    it(`survives the Y.Doc round-trip as a ${kind} list`, () => {
      expect(yDocToMarkdown(markdownToYDoc(markdown))).toBe(`${markdown}\n`);
    });
  }
});

// CommonMark lets a fenced code block's opener carry up to three leading
// spaces. Four or more make an indented code block instead, which is a
// different construct. The import path must keep a top-level fence indented
// 1-3 spaces together with its whole body. Dropping it would write the
// deletion back to disk when such a document opens and settles.
describe("desktop editor markdown import: indented code fences", () => {
  function bodyBlocks(markdown: string): JSONContent[] {
    const root = noteEditorDoc(markdown).toJSON() as JSONContent;
    return root.content ?? [];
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
});
