import { describe, expect, it } from "vitest";
import { extractChatFileReferences } from "@dohc/workspace-contracts/chat-mentions";
import { joinComposerDraft, splitComposerDraft } from "./composerDraft";

const split = (value: string) => {
  const { text, files } = splitComposerDraft(value);
  return { text, files: files.map((file) => file.path) };
};

describe("splitComposerDraft", () => {
  it.each([
    ["@[a.png]", "", ["a.png"]],
    ["hi\n@[a.png] @[My notes.pdf]", "hi", ["a.png", "My notes.pdf"]],
    ["hi\n\n@[a.png]", "hi\n", ["a.png"]],
    ["hi\n@[x.md]\n@[a.png]", "hi\n@[x.md]", ["a.png"]],
    // A code fence the words leave open does not hide the files.
    ["```js\n@[a.png]", "```js", ["a.png"]],
    ["```js\nlet a\n```` \n@[a.png]", "```js\nlet a", ["a.png"]],
    ["```js\nlet a\n```\n@[a.png]", "```js\nlet a\n```", ["a.png"]],
    // A longer close the person typed stays.
    ["```js\nlet a\n````\n@[a.png]", "```js\nlet a\n````", ["a.png"]],
    // Words on the line, a link with a heading, or a trailing space keep the links as words.
    ["see @[a.png]", "see @[a.png]", []],
    ["hi\n@[notes.md#plan]", "hi\n@[notes.md#plan]", []],
    ["hi\n@[notes.md#plan] @[a.png]", "hi\n@[notes.md#plan] @[a.png]", []],
    ["hi\n@[a.png] ", "hi\n@[a.png] ", []],
    ["hi\n@[a.png]  @[b.png]", "hi\n@[a.png]  @[b.png]", []],
    ["", "", []],
  ])("splits %j", (value, text, files) => {
    expect(split(value)).toEqual({ text, files });
  });

  it.each([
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
  ])("gives back the words %j and their files", (text, links) => {
    const joined = joinComposerDraft(
      text,
      links.map((link) => ({ text: link })),
    );
    const parts = splitComposerDraft(joined);
    expect(parts.text).toBe(text);
    expect(parts.files.map((file) => file.text)).toEqual(links);
  });

  it("sends files after an open code fence as links, not code", () => {
    const value = joinComposerDraft("```js\nlet a", [{ text: "@[a.png]" }]);
    expect(extractChatFileReferences(value)).toEqual([{ path: "a.png" }]);
  });
});
