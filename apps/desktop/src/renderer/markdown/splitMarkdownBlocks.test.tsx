import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { expect, it } from "vitest";
import { blockForLine } from "../editor/lineBlocks";
import { splitMarkdownBlocks } from "./splitMarkdownBlocks";

const long = "x".repeat(4200);
function html(source: string) {
  return renderToStaticMarkup(<Markdown remarkPlugins={[remarkGfm]}>{source}</Markdown>);
}

it.each([
  ["a longer outer fence", ["````js", long, "```js", "", "", "code", "````"]],
  ["a shorter fence inside code", ["~~~~", long, "~~~", "", "", "code", "~~~~"]],
  [
    "inline backticks before code",
    ["```npm test``` runs it.", "```sh", long, "", "", "# code", "```"],
  ],
  ["a loose ordered list", ["10. " + long, "", "    continued", "", "11. end"]],
  ["indented code", ["    " + long, "", "", "    end"]],
  [
    "a list containing a fence",
    ["10. Run", "    ```sh", "    " + long, "", "", "    echo hi", "    ```"],
  ],
] as const)("preserves %s at a chunk boundary", (_, lines) => {
  const source = [...lines, "", "Next paragraph"].join("\n");
  const chunks = splitMarkdownBlocks(source);
  expect(chunks).toHaveLength(2);
  expect(chunks.map((chunk) => html(chunk.source)).join("\n")).toBe(html(source));
});

it("numbers footnotes once across a long page and keeps ordinary references incremental", () => {
  const page = long + "[^n]\n\ntwo[^n]\n\n[^n]: note";
  expect(
    splitMarkdownBlocks(page)
      .map((chunk) => html(chunk.source))
      .join("\n"),
  ).toBe(html(page));
  const links = splitMarkdownBlocks(long + " [ref]\n\nMore\n\n[ref]: https://example.com");
  expect(links).toHaveLength(2);
  expect(html(links[0]!.source)).toContain('href="https://example.com"');
});

it("lands below a callout when the quoted paragraph ends with a checkbox", () => {
  expect(blockForLine("> [!note] T\n> - [ ] a\nBody", 3).index).toBe(1);
});
