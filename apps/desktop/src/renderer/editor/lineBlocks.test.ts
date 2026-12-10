import { describe, expect, it } from "vitest";
import { blockForLine } from "./lineBlocks";
import { noteEditorDoc } from "./testDocs";

describe("blockForLine", () => {
  it("spans the block from its first line to its last", () => {
    const body = "First\n\nSecond one\nwrapped\n\nThird";
    expect(blockForLine(body, 1)).toEqual({ index: 0, startLine: 1, endLine: 2 });
    expect(blockForLine(body, 4)).toEqual({ index: 1, startLine: 3, endLine: 5 });
    expect(blockForLine(body, 6)).toEqual({ index: 2, startLine: 6, endLine: 6 });
  });

  it("spans a fenced block, blank lines and closing fence included", () => {
    // 1 "```"  2 "a"  3 ""  4 "b"  5 "```"  6 ""  7 "After"
    // Line 6 is the gap, and the span runs to the line before the next block
    // opens — the same rule the index has, where a gap line resolves to the
    // block above it.
    const body = "```\na\n\nb\n```\n\nAfter";
    expect(blockForLine(body, 4)).toEqual({ index: 0, startLine: 1, endLine: 6 });
  });
});

describe("blockForLine — the index", () => {
  it("treats a fenced block's blank lines and markers as inert", () => {
    //  1 "Before"  2 ""  3 "```js"  4 "const a = 1;"  5 ""
    //  6 "# not a heading"  7 "```"  8 ""  9 "After"
    const body = "Before\n\n```js\nconst a = 1;\n\n# not a heading\n```\n\nAfter";
    expect(blockForLine(body, 1).index).toBe(0);
    expect(blockForLine(body, 3).index).toBe(1);
    expect(blockForLine(body, 6).index).toBe(1);
    expect(blockForLine(body, 9).index).toBe(2);
  });

  it("counts indent in COLUMNS, so a tab reaches code depth", () => {
    for (const prefix of ["\t", " \t", "  \t", "   \t", "    "]) {
      const body = `| A |\n| --- |\n| r |\n${prefix}matched\n\nAfter`;
      expect(blockForLine(body, 4).index).toBe(1);
    }
    expect(blockForLine("Para\n\n   matched\n\nAfter", 3).index).toBe(1);
    expect(blockForLine("Para\n\n   # H\n\nAfter", 3).index).toBe(1);
    // At four columns a marker is literal text, not the block it looks like.
    expect(blockForLine("\t# H\n\tmore\n\nAfter", 2).index).toBe(0);
    expect(blockForLine("\t- item\n\tmore\n\nAfter", 2).index).toBe(0);
    expect(blockForLine("\t> q\n\tmore\n\nAfter", 2).index).toBe(0);
  });

  it("reads a quoted fence by the contract of the quote it is in", () => {
    // A backtick in the info string is the whole difference: the callout
    // tokenizer opens a fence on it and stops absorbing, while an ordinary
    // blockquote leaves it as text and goes on absorbing.
    const bad = "> ```js`bad\n> body\nMatched\n\nAfter";
    expect(blockForLine(`> [!note]\n${bad}`, 4).index).toBe(1);
    expect(blockForLine(`> a\n${bad}`, 4).index).toBe(0);
    const good = "> ```js\n> code\n> ```\nMatched\n\nAfter";
    expect(blockForLine(`> [!note]\n${good}`, 5).index).toBe(1);
    expect(blockForLine(`> a\n${good}`, 5).index).toBe(1);
    // The restriction is a backtick fence's; a tilde fence takes the same
    // info string, so the two contracts agree there.
    const tilde = "> ~~~js`ok\n> code\n> ~~~\nMatched\n\nAfter";
    expect(blockForLine(`> [!note]\n${tilde}`, 5).index).toBe(1);
    expect(blockForLine(`> a\n${tilde}`, 5).index).toBe(1);
  });

  it("counts a link reference definition as a block of its own", () => {
    // The editor seals the definition as the file spells it.
    const body = "Intro\n\n[docs]: https://e.com\n\nAfter";
    expect(blockForLine(body, 3).index).toBe(1);
    expect(blockForLine(body, 5).index).toBe(2);
    // It ends at its own line, so what follows opens a block with no blank
    // line between, where a paragraph would run on.
    expect(blockForLine("Intro\n\n[docs]: https://e.com\nAfter", 4).index).toBe(2);
    // Definitions with no blank line between them are one sealed block.
    expect(blockForLine("Intro\n\n[a]: https://a.com\n[b]: https://b.com\nAfter", 4).index).toBe(1);
    expect(blockForLine("Intro\n\n[a]: https://a.com\n[b]: https://b.com\nAfter", 5).index).toBe(2);
    expect(blockForLine('Intro\n\n[a]: https://a.com "T"\nAfter', 4).index).toBe(2);
    expect(blockForLine('Intro\n\n[a]: https://a.com\n  "T"\nAfter', 4).index).toBe(1);
    expect(blockForLine('Intro\n\n[a]: https://a.com\n  "T"\nAfter', 5).index).toBe(2);
    expect(blockForLine('Intro\n\n[a]: https://a.com\n"T"\nAfter', 4).index).toBe(1);
    expect(blockForLine('Intro\n\n[a]: https://a.com\n"T"\nAfter', 5).index).toBe(2);
    // A definition holds one title, so a quoted line under a definition that
    // already has one is a paragraph of its own.
    const twoTitles = 'Intro\n\n[a]: https://a.test "one"\n"two"\n\n# After';
    expect(blockForLine(twoTitles, 4).index).toBe(2);
    expect(blockForLine(twoTitles, 6).index).toBe(3);
    expect(blockForLine('Intro\n\n[a]:\n  https://a.test "one"\n"two"', 5).index).toBe(2);
  });
});

/** The top-level nodes the engine editor actually shows for this Markdown.
 *  `noteEditorDoc` builds the note the editor binds to, so this is the
 *  editor's own parse rather than a stand-in — which is the point: the
 *  mapping's only job is to agree with it. */
function editorBlocks(body: string): string[] {
  const root = noteEditorDoc(body);
  const texts: string[] = [];
  // An atom (display math) carries no text children — what it shows the
  // reader is its `tex` attribute, so read that when there is no text.
  root.forEach((node) => texts.push(node.textContent || String(node.attrs?.tex ?? "")));
  return texts;
}

describe("blockForLine — the index agrees with the editor's own parse", () => {
  const documents: ReadonlyArray<{
    name: string;
    body: string;
    lands: ReadonlyArray<[line: number, blockText: string]>;
  }> = [
    {
      name: "paragraphs",
      body: "First\n\nSecond one\nwrapped\n\nThird",
      lands: [
        [1, "First"],
        [4, "wrapped"],
        [6, "Third"],
      ],
    },
    {
      name: "a loose list is one node",
      body: "- one\n\n- two\n\nParagraph",
      lands: [
        [3, "two"],
        [5, "Paragraph"],
      ],
    },
    {
      name: "a blank-separated quote is two nodes",
      body: "> one\n\n> two\n\nParagraph",
      lands: [
        [1, "one"],
        [3, "two"],
        [5, "Paragraph"],
      ],
    },
    {
      name: "a heading interrupts a paragraph",
      body: "Intro text\n## Plan\nBody",
      lands: [
        [1, "Intro text"],
        [2, "Plan"],
        [3, "Body"],
      ],
    },
    {
      name: "a fence swallows its blank lines",
      body: "Before\n\n```js\nconst a = 1;\n\n# not a heading\n```\n\nAfter",
      lands: [
        [1, "Before"],
        [6, "const a = 1;"],
        [9, "After"],
      ],
    },
    {
      name: "a fence inside a list item does not split it",
      body: "- item\n  ```\n  code\n  ```\n\nAfter",
      lands: [
        [3, "item"],
        [6, "After"],
      ],
    },
    {
      name: "content indented into a list item stays in that list",
      body: "- item\n\n  matched paragraph\n\nAfter",
      lands: [
        [3, "matched paragraph"],
        [5, "After"],
      ],
    },
    {
      name: "a bullet list interrupts a paragraph",
      body: "Intro\n- matched\n\nAfter",
      lands: [
        [1, "Intro"],
        [2, "matched"],
        [4, "After"],
      ],
    },
    {
      name: "a display-math block is one node across its blank lines",
      body: "$$\nx = 1\n\ny = 2\n$$\n\nAfter",
      lands: [
        [4, "y = 2"],
        [7, "After"],
      ],
    },
    {
      name: "a quoted blank ends the quote's lazy continuation",
      body: "> a\n>\nMatched\n\nAfter",
      lands: [
        [1, "a"],
        [3, "Matched"],
        [5, "After"],
      ],
    },
    {
      name: "a link reference definition is a paragraph of its own text",
      body: "Intro\n\n[docs]: https://e.com\n\nAfter",
      lands: [
        [1, "Intro"],
        [3, "[docs]: https://e.com"],
        [5, "After"],
      ],
    },
    {
      name: "a table interrupts a paragraph",
      body: "Intro\n| A |\n| --- |\n| row |\n\nAfter",
      lands: [
        [1, "Intro"],
        [4, "row"],
        [6, "After"],
      ],
    },
    {
      name: "a tab-indented fence is code, and the next fence is the real one",
      body: "Para\n\n\t```\ncode\n```\n\nAfter",
      lands: [
        [1, "Para"],
        [3, "```"],
        [4, "code"],
      ],
    },
    {
      name: "a blank line keeps a loose checklist together",
      body: "- [ ] a\n\n- [ ] b\n\nAfter",
      lands: [
        [1, "a"],
        [3, "b"],
        [5, "After"],
      ],
    },
  ];

  for (const document of documents) {
    it(document.name, () => {
      const blocks = editorBlocks(document.body);
      expect(
        blockForLine(document.body, Number.MAX_SAFE_INTEGER).index + 1,
        "let quotes resume across a blank line (or stop lists from resuming) -> the counts disagree here and every later line slips.",
      ).toBe(blocks.length);
      for (const [line, blockText] of document.lands) {
        expect(blocks[blockForLine(document.body, line).index]).toContain(blockText);
      }
    });
  }
});
