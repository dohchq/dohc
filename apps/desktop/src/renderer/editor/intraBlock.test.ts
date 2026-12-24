import { describe, expect, it } from "vitest";
import { blockTargetForLine, intraBlockRange } from "./intraBlock";
import { noteEditorDoc as editorDoc } from "./testDocs";

function revealed(body: string, line: number): string | null {
  const doc = editorDoc(body);
  const target = blockTargetForLine(body, line);
  const index = Math.min(Math.max(target.index, 0), doc.childCount - 1);
  if (index !== target.index || !target.match) return null;
  let pos = 0;
  for (let before = 0; before < index; before += 1) pos += doc.child(before).nodeSize;
  const range = intraBlockRange(
    doc.child(index),
    pos,
    target.match,
    (source) => editorDoc(source).textContent,
  );
  return range ? doc.textBetween(range.from, range.to, "\n") : null;
}

const items = (count: number, marker: (item: number) => string) =>
  Array.from({ length: count }, (_, item) => marker(item + 1));

describe("a match deep in a long block lands the matched line", () => {
  it("lands a fenced-code line nested under a later list item", () => {
    const codeLines = items(300, (n) => `const value${n} = ${n};`);
    const body = [
      "1. Item one",
      "2. Item two",
      "   ```ts",
      ...codeLines.map((line) => `   ${line}`),
      "   ```",
      "3. Item three",
    ].join("\n");

    const targetLine = editorDoc(body).child(0).child(1).child(1).textContent.split("\n")[249];
    expect(
      targetLine?.trimStart(),
      "number the wrong fence line -> this fixture no longer pins line 250.",
    ).toBe("const value250 = 250;");
    expect(
      revealed(body, 253),
      "keep the item-wide range -> the reveal starts at 'Item two'.",
    ).toBe(targetLine);
  });
});
