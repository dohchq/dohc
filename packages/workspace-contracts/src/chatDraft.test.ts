import { describe, expect, it } from "vitest";
import { joinComposerDraft, splitComposerDraft } from "./chatDraft";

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
});
