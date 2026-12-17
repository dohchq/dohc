import { describe, expect, it } from "vitest";
import { splitMarkdownBlocks } from "./splitMarkdownBlocks";

describe("splitMarkdownBlocks", () => {
  it("never splits inside a fenced code block", () => {
    const fence = "```js\nconst a = 1;\n\n\nconst b = 2;\n```";
    const filler = Array.from({ length: 400 }, (_, i) => `Paragraph ${i} with some words.`).join(
      "\n\n",
    );
    const doc = `${filler}\n\n${fence}\n\n${filler}`;
    const chunks = splitMarkdownBlocks(doc);
    expect(chunks.length).toBeGreaterThan(1);
    const holders = chunks.filter((c) => c.includes("const a = 1;"));
    expect(holders).toHaveLength(1);
    expect(holders[0]).toContain("const b = 2;");
    expect(holders[0]).toContain("```js");
  });

  it("appends reference link definitions to every chunk so links resolve", () => {
    const filler = Array.from({ length: 400 }, (_, i) => `Line ${i} [docs][d] here.`).join("\n\n");
    const doc = `${filler}\n\n[d]: https://example.test/docs`;
    const chunks = splitMarkdownBlocks(doc);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk).toContain("[d]: https://example.test/docs");
    }
  });
});
