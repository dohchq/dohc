import { describe, expect, it } from "vitest";
import {
  CHAT_MARKDOWN_MAX_LENGTH,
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

  it("keeps raw HTML as text", () => {
    expect(runs("<script>alert(1)</script> <b>hi</b>")).toEqual([
      text("<script>alert(1)</script> <b>hi</b>"),
    ]);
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
});

describe("blocks", () => {
  it("draws a fenced code block as written, with its language", () => {
    expect(parse("Try:\n```ts\nconst a = **1**; // @Ice\n<b>\n```\nDone")).toEqual<ChatBlock[]>([
      { kind: "paragraph", runs: [text("Try:")] },
      { kind: "codeBlock", lang: "ts", code: "const a = **1**; // @Ice\n<b>" },
      { kind: "paragraph", runs: [text("Done")] },
    ]);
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

  it("parse pathological input in linear time", () => {
    for (const piece of ["*", "_", "[", "`", "**a", "_a", "[a](", "https://", "~~", "```"]) {
      const input = piece.repeat(Math.floor(CHAT_MARKDOWN_MAX_LENGTH / piece.length));
      const started = performance.now();
      parse(input);
      expect(performance.now() - started, piece).toBeLessThan(500);
    }
  });
});
