import { describe, expect, it } from "vitest";
import { extractChatFileReferences } from "./chatMentions";
import { joinComposerDraft, splitComposerDraft } from "./chatDraft";

const split = (value: string) => {
  const { text, files } = splitComposerDraft(value);
  return { text, files: files.map((file) => ("path" in file ? file.path : file.reference)) };
};

describe("splitComposerDraft", () => {
  it("restores a mix of work links and files in the same order without moving inline mentions", () => {
    const reference = "R".repeat(43);
    const link = `@[work:${reference}]`;
    const text = `Read ${link} first\n\n\`\`\`ts\nlet a`;
    const files = [
      { reference, text: link },
      { path: "a.pdf", text: "@[a.pdf]" },
    ];
    expect(splitComposerDraft(joinComposerDraft(text, files))).toEqual({ text, files });
    expect(splitComposerDraft(`Read ${link}`)).toEqual({ text: `Read ${link}`, files: [] });
  });

  it("splits drafts into words and files", () => {
    for (const [value, text, files] of [
      ["@[a.png]", "", ["a.png"]],
      ["hi\n@[a.png] @[My notes.pdf]", "hi", ["a.png", "My notes.pdf"]],
      ["hi\n\n@[a.png]", "hi\n", ["a.png"]],
      ["hi\n@[x.md]\n@[a.png]", "hi\n@[x.md]", ["a.png"]],
      ["```js\n@[a.png]", "```js", ["a.png"]],
      ["```js\nlet a\n```` \n@[a.png]", "```js\nlet a", ["a.png"]],
      ["```js\nlet a\n```\n@[a.png]", "```js\nlet a\n```", ["a.png"]],
      ["```js\nlet a\n````\n@[a.png]", "```js\nlet a\n````", ["a.png"]],
      ["see @[a.png]", "see @[a.png]", []],
      ["hi\n@[notes.md#plan]", "hi\n@[notes.md#plan]", []],
      ["hi\n@[notes.md#plan] @[a.png]", "hi\n@[notes.md#plan] @[a.png]", []],
      ["hi\n@[a.png] ", "hi\n@[a.png] ", []],
      ["hi\n@[a.png]  @[b.png]", "hi\n@[a.png]  @[b.png]", []],
      ["", "", []],
    ] as const) {
      expect(split(value)).toEqual({ text, files });
    }
  });

  it("gives back the words and their files", () => {
    for (const [text, links] of [
      ["", ["@[a.png]"]],
      ["hi", ["@[a.png]", "@[b.pdf]"]],
      ["hi\n", ["@[a.png]"]],
      ["hi\n@[x.md]", ["@[a.png]"]],
      ["```js\nlet a", ["@[a.png]"]],
      ["```js\nlet a\n```", ["@[a.png]"]],
      ["~~~~\nlet a\n~~~", ["@[a.png]"]],
      ["```js\nlet a\n````", ["@[a.png]"]],
      ["- item\n  ```js\n  let a", ["@[a.png]"]],
      ["hi", []],
    ] as const) {
      const joined = joinComposerDraft(
        text,
        links.map((link) => ({ text: link })),
      );
      const parts = splitComposerDraft(joined);
      expect(parts.text).toBe(text);
      expect(parts.files.map((file) => file.text)).toEqual(links);
    }
  });

  it("sends files after an open code fence as links, not code", () => {
    const value = joinComposerDraft("```js\nlet a", [{ text: "@[a.png]" }]);
    expect(extractChatFileReferences(value)).toEqual([{ path: "a.png" }]);
  });
});
