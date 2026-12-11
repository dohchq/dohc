import { describe, expect, it } from "vitest";
import {
  CHAT_MARKDOWN_MAX_DEPTH,
  CHAT_MARKDOWN_MAX_LENGTH,
  CHAT_MARKDOWN_MAX_NODES,
  hasMarkdownSyntax,
  parseChatMarkdown,
  type ChatBlock,
} from "./chatMarkdown";
import type { Segment } from "./types";

const parse = (text: string) => parseChatMarkdown([{ text }]);
const runs = (text: string) => {
  const [block] = parse(text);
  if (block?.kind !== "paragraph") throw new Error(`not a paragraph: ${JSON.stringify(block)}`);
  return block.runs;
};
const text = (value: string) => ({ kind: "text" as const, text: value });

describe("the plain-text fast path", () => {
  it("skips text with no Markdown or link markers", () => {
    expect(hasMarkdownSyntax([{ text: "See you at 10, ok?" }, { mention: "Ice" }])).toBe(false);
    expect(hasMarkdownSyntax([{ file: "notes_v2.md" }])).toBe(false);
  });

  it("takes text with any marker", () => {
    for (const marked of [
      "**b**",
      "_i_",
      "~~s~~",
      "`c`",
      "[a](b)",
      "> q",
      "# h",
      "- a",
      "+ a",
      "1. a",
      "go to https://dohc.app",
      "mailto:a@b.c",
    ])
      expect(hasMarkdownSyntax([{ text: marked }]), marked).toBe(true);
  });
});

describe("inline Markdown", () => {
  it("draws bold, italic and strike", () => {
    expect(runs("a **b** _c_ *d* ~~e~~")).toEqual([
      text("a "),
      { kind: "bold", children: [text("b")] },
      text(" "),
      { kind: "italic", children: [text("c")] },
      text(" "),
      { kind: "italic", children: [text("d")] },
      text(" "),
      { kind: "strike", children: [text("e")] },
    ]);
  });

  it("nests bold and italic, as CommonMark does", () => {
    expect(runs("***both***")).toEqual([
      { kind: "italic", children: [{ kind: "bold", children: [text("both")] }] },
    ]);
    expect(runs("**bold _and italic_**")).toEqual([
      {
        kind: "bold",
        children: [text("bold "), { kind: "italic", children: [text("and italic")] }],
      },
    ]);
  });

  it("leaves snake_case and inner underscores as text", () => {
    expect(runs("call snake_case_identifier now")).toEqual([
      text("call snake_case_identifier now"),
    ]);
    expect(runs("2*3*4 and a * b")).toEqual([
      text("2"),
      { kind: "italic", children: [text("3")] },
      text("4 and a * b"),
    ]);
  });

  it("leaves an unclosed delimiter as text", () => {
    expect(runs("**open and `tick and ~~strike")).toEqual([text("**open and `tick and ~~strike")]);
  });

  it("never lets two pairs cross", () => {
    const drawn = runs("*a _b* c_");
    expect(drawn).toEqual([{ kind: "italic", children: [text("a _b")] }, text(" c_")]);
  });

  it("draws inline code as written, with no Markdown inside", () => {
    expect(runs("run `**not bold** <b>` now")).toEqual([
      text("run "),
      { kind: "code", text: "**not bold** <b>" },
      text(" now"),
    ]);
    expect(runs("`` a ` b ``")).toEqual([{ kind: "code", text: "a ` b" }]);
  });

  it("keeps an escaped marker as text", () => {
    expect(runs("\\*not italic\\*")).toEqual([text("*not italic*")]);
  });

  it("keeps raw HTML as text", () => {
    expect(runs("<script>alert(1)</script> <b>hi</b>")).toEqual([
      text("<script>alert(1)</script> <b>hi</b>"),
    ]);
  });

  it("keeps a single line break inside a paragraph", () => {
    expect(parse("one\ntwo")).toEqual([{ kind: "paragraph", runs: [text("one\ntwo")] }]);
  });
});

describe("links", () => {
  it("draws a labelled link to http, https or mailto", () => {
    expect(runs("see [the plan](https://dohc.app/plan) or [mail](mailto:a@b.c)")).toEqual([
      text("see "),
      { kind: "link", href: "https://dohc.app/plan", label: "the plan" },
      text(" or "),
      { kind: "link", href: "mailto:a@b.c", label: "mail" },
    ]);
  });

  it("keeps any other scheme as text", () => {
    for (const unsafe of [
      "[x](javascript:alert(1))",
      "[x](data:text/html,hi)",
      "[x](file:///etc/passwd)",
      "[x](/relative)",
    ])
      expect(runs(unsafe), unsafe).toEqual([text(unsafe)]);
  });

  it("links a bare URL, leaving trailing punctuation and an unbalanced paren out", () => {
    expect(runs("Open https://dohc.app/a_b*c, then (see http://x.io/p).")).toEqual([
      text("Open "),
      { kind: "link", href: "https://dohc.app/a_b*c", label: "https://dohc.app/a_b*c" },
      text(", then (see "),
      { kind: "link", href: "http://x.io/p", label: "http://x.io/p" },
      text(")."),
    ]);
    expect(runs("https://en.wikipedia.org/wiki/Foo_(bar)!")).toEqual([
      {
        kind: "link",
        href: "https://en.wikipedia.org/wiki/Foo_(bar)",
        label: "https://en.wikipedia.org/wiki/Foo_(bar)",
      },
      text("!"),
    ]);
    expect(runs('<https://dohc.app/a> and "https://dohc.app/b"')).toEqual([
      text("<"),
      { kind: "link", href: "https://dohc.app/a", label: "https://dohc.app/a" },
      text('> and "'),
      { kind: "link", href: "https://dohc.app/b", label: "https://dohc.app/b" },
      text('"'),
    ]);
    expect(runs("**https://x.com/a** _https://x.com/b_ ~~https://y.io~~")).toEqual([
      {
        kind: "bold",
        children: [{ kind: "link", href: "https://x.com/a", label: "https://x.com/a" }],
      },
      text(" "),
      {
        kind: "italic",
        children: [{ kind: "link", href: "https://x.com/b", label: "https://x.com/b" }],
      },
      text(" "),
      { kind: "strike", children: [{ kind: "link", href: "https://y.io", label: "https://y.io" }] },
    ]);
  });

  it("links only the inner label of nested brackets and keeps balanced parens in URLs", () => {
    expect(runs("[a [b](https://x.io)")).toEqual([
      text("[a "),
      { kind: "link", href: "https://x.io", label: "b" },
    ]);
    expect(runs("See [wiki](https://en.wikipedia.org/wiki/Foo_(bar)).")).toEqual([
      text("See "),
      { kind: "link", href: "https://en.wikipedia.org/wiki/Foo_(bar)", label: "wiki" },
      text("."),
    ]);
  });

  it("leaves a scheme with nothing after it, or inside a word, as text", () => {
    expect(runs("https:// and xhttps://a.b")).toEqual([text("https:// and xhttps://a.b")]);
  });
});

describe("blocks", () => {
  it("draws a fenced code block as written, with its language", () => {
    expect(parse("Try:\n```ts\nconst a = **1**; // @Ice\n<b>\n```\nDone")).toEqual<ChatBlock[]>([
      { kind: "paragraph", runs: [text("Try:")] },
      { kind: "codeBlock", lang: "ts", code: "const a = **1**; // @Ice\n<b>" },
      { kind: "paragraph", runs: [text("Done")] },
    ]);
  });

  it("runs an unclosed fence to the end, as the desktop does", () => {
    expect(parse("```\nstill code")).toEqual([{ kind: "codeBlock", code: "still code" }]);
  });

  it("draws quotes, lists and headings", () => {
    expect(parse("> one\n> **two**\n\n- a\n* b\n\n1. x\n2) y\n  more\n\n## Title")).toEqual([
      {
        kind: "blockquote",
        lines: [[text("one")], [{ kind: "bold", children: [text("two")] }]],
      },
      {
        kind: "list",
        ordered: false,
        items: [
          { marker: "•", runs: [text("a")] },
          { marker: "•", runs: [text("b")] },
        ],
      },
      {
        kind: "list",
        ordered: true,
        items: [
          { marker: "1.", runs: [text("x")] },
          { marker: "2)", runs: [text("y\n  more")] },
        ],
      },
      { kind: "paragraph", runs: [{ kind: "bold", children: [text("Title")] }] },
    ]);
  });

  it("keeps inline triple-backtick code in the same paragraph instead of splitting it as a fence", () => {
    expect(parse("one\n```inline```\ntwo")).toEqual([
      {
        kind: "paragraph",
        runs: [text("one\n"), { kind: "code", text: "inline" }, text("\ntwo")],
      },
    ]);
  });

  it("normalizes CRLF line endings in fences, rules, and inline code", () => {
    expect(parse("```ts\r\nconst x = 1;\r\n```\r\n---\r\n`a\r\nb`\r\nafter")).toEqual<ChatBlock[]>([
      { kind: "codeBlock", lang: "ts", code: "const x = 1;" },
      { kind: "paragraph", runs: [{ kind: "code", text: "a b" }, text("\nafter")] },
    ]);
  });

  it("drops a thematic break and keeps a hashtag as text", () => {
    expect(parse("a\n\n---\n\n#tag")).toEqual([
      { kind: "paragraph", runs: [text("a")] },
      { kind: "paragraph", runs: [text("#tag")] },
    ]);
  });
});

describe("mentions and files", () => {
  const segments: Segment[] = [
    { text: "**Hey** " },
    { mention: "Scout", agent: true },
    { text: ", see " },
    { file: "trip/plan.md", heading: "Day 1", objectId: "obj-1" },
    { text: " _now_" },
  ];

  it("stay whole among the runs, inside emphasis too", () => {
    expect(parseChatMarkdown(segments)).toEqual([
      {
        kind: "paragraph",
        runs: [
          { kind: "bold", children: [text("Hey")] },
          text(" "),
          { kind: "mention", mention: "Scout", agent: true },
          text(", see "),
          { kind: "file", file: "trip/plan.md", heading: "Day 1", objectId: "obj-1" },
          text(" "),
          { kind: "italic", children: [text("now")] },
        ],
      },
    ]);
    expect(parseChatMarkdown([{ text: "**" }, { mention: "Ice" }, { text: "**" }])).toEqual([
      {
        kind: "paragraph",
        runs: [{ kind: "bold", children: [{ kind: "mention", mention: "Ice" }] }],
      },
    ]);
  });

  it("keep a work link whole, and read it as written inside code", () => {
    const work = "A".repeat(43);
    expect(parseChatMarkdown([{ text: "**see** " }, { work }])).toEqual([
      {
        kind: "paragraph",
        runs: [{ kind: "bold", children: [text("see")] }, text(" "), { kind: "work", work }],
      },
    ]);
    expect(parseChatMarkdown([{ text: "`" }, { work }, { text: "`" }])).toEqual([
      { kind: "paragraph", runs: [{ kind: "code", text: `@[work:${work}]` }] },
    ]);
  });

  it("read as written inside code", () => {
    expect(parseChatMarkdown([{ text: "```\n" }, { mention: "Ice" }, { text: "\n```" }])).toEqual([
      { kind: "codeBlock", code: "@Ice" },
    ]);
  });

  it("never end a link's label", () => {
    expect(
      parseChatMarkdown([{ text: "[" }, { mention: "Ice" }, { text: "](https://x.io)" }]),
    ).toEqual([
      {
        kind: "paragraph",
        runs: [
          text("["),
          { kind: "mention", mention: "Ice" },
          text("]("),
          { kind: "link", href: "https://x.io", label: "https://x.io" },
          text(")"),
        ],
      },
    ]);
  });
});

describe("the caps", () => {
  it("draw a message over the length cap as one plain paragraph, keeping mentions and files", () => {
    const long = "*a* ".repeat(CHAT_MARKDOWN_MAX_LENGTH / 4 + 1);
    const segments: Segment[] = [{ text: long }, { mention: "Ice" }, { file: "a.pdf" }];
    expect(parseChatMarkdown(segments)).toEqual([
      {
        kind: "paragraph",
        runs: [text(long), { kind: "mention", mention: "Ice" }, { kind: "file", file: "a.pdf" }],
      },
    ]);
  });

  it("draw a message over the node cap as plain text", () => {
    const many = "`a` ".repeat(CHAT_MARKDOWN_MAX_NODES / 2 + 1);
    expect(many.length).toBeLessThanOrEqual(CHAT_MARKDOWN_MAX_LENGTH);
    expect(parse(many)).toEqual([{ kind: "paragraph", runs: [text(many)] }]);
  });

  it("draw emphasis nested past the depth cap as plain text", () => {
    const deep = `${"*a ".repeat(CHAT_MARKDOWN_MAX_DEPTH + 1)}b${" a*".repeat(CHAT_MARKDOWN_MAX_DEPTH + 1)}`;
    expect(parse(deep)).toEqual([{ kind: "paragraph", runs: [text(deep)] }]);
  });

  it("cap empty blockquote lines and massive same-delimiter runs without quadratic blowup", () => {
    const emptyQuotes = ">\n".repeat(CHAT_MARKDOWN_MAX_NODES + 1);
    expect(emptyQuotes.length).toBeLessThanOrEqual(CHAT_MARKDOWN_MAX_LENGTH);
    expect(parse(emptyQuotes)).toEqual([{ kind: "paragraph", runs: [text(emptyQuotes)] }]);

    const starStorm = `${"*".repeat(24_999)}a${"*".repeat(24_999)}`;
    const started = performance.now();
    expect(parse(starStorm)).toEqual([{ kind: "paragraph", runs: [text(starStorm)] }]);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("parse pathological input in linear time", () => {
    for (const piece of ["*", "_", "[", "`", "**a", "_a", "[a](", "https://", "~~", "```"]) {
      const input = piece.repeat(Math.floor(CHAT_MARKDOWN_MAX_LENGTH / piece.length));
      const started = performance.now();
      parse(input);
      expect(performance.now() - started, piece).toBeLessThan(500);
    }
  });
});
