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
  it("rejects a same-count list whose matched child holds different text", () => {
    const body = "1. x\n2. a";
    const target = blockTargetForLine(body, 2);
    const list = editorDoc("1. x\n2. b").child(0);
    expect(target).toEqual({
      index: 0,
      match: { lines: ["1. x", "2. a"], offset: 1 },
    });
    expect(list.type.name).toBe("orderedList");
    expect(list.childCount).toBe(2);
    expect(list.child(1).textContent).toBe("b");
    expect(
      intraBlockRange(list, 0, target.match!, (source) => editorDoc(source).textContent),
    ).toBeNull();
  });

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

describe("an unsure intra-block match falls back to the block start", () => {
  const unsure: ReadonlyArray<{ name: string; body: string; line: number }> = [
    {
      name: "the matched line is the block's own first line",
      body: ["- Item 1", "- Item 2", "- Item 3"].join("\n"),
      line: 1,
    },
    {
      name: "the matched line is the fence's opener",
      body: "```\nalpha\nbeta\n```",
      line: 1,
    },
    {
      name: "an INDENTED code block, whose text the parse strips",
      body: ["Intro", "", "    alpha", "    beta", "    gamma"].join("\n"),
      line: 4,
    },
    {
      name: "a fenced block's matched line is empty",
      body: "```\nalpha\n\ngamma\n```",
      line: 3,
    },
    {
      name: "a long quote, which no rule here maps onto its children",
      body: ["> one", "> two", "> three", "> four"].join("\n"),
      line: 3,
    },
    {
      name: "a table",
      body: ["| A | B |", "| --- | --- |", "| 1 | 2 |", "| 3 | 4 |"].join("\n"),
      line: 4,
    },
    {
      name: "a paragraph, whose lines are one node",
      body: ["one", "two", "three"].join("\n"),
      line: 3,
    },
    {
      name: "a heading",
      body: "# Title\nBody",
      line: 2,
    },
    {
      name: "a nested item, which belongs to the item the block opens with",
      // Three columns reaches inside `- `'s two-column content, so this line
      // is item one's own — and item one starts where the block does.
      body: ["- Item 1", "   - nested", "- Item 2"].join("\n"),
      line: 2,
    },
  ];

  for (const document of unsure) {
    it(document.name, () => {
      expect(
        revealed(document.body, document.line),
        "drop the body equality in codeLineRange -> the indented code case lands a line the parse never held. Dropping the count gate in listItemRange shows up in the drift test below instead: these documents all agree with the parse, which is why they are here.",
      ).toBeNull();
    });
  }

  it("rejects a match whose lines no longer describe the node", () => {
    // The Y.Doc is canonical and the artifact search numbered can lag it. A
    // block target built from text the node no longer holds proves nothing.
    const doc = editorDoc("```\nalpha\nbeta\ngamma\n```");
    const drifted = { lines: ["```", "one", "two", "three", "```"], offset: 2 };
    expect(intraBlockRange(doc.child(0), 0, drifted)).toBeNull();

    const list = editorDoc("- a\n- b\n- c");
    expect(intraBlockRange(list.child(0), 0, { lines: ["- a", "- b"], offset: 1 })).toBeNull();
  });
});
