import { markdownVerdict } from "@dohc/ydoc-projection/lossy-markdown";
import { expect, it } from "vitest";
import { checklistItems, nextNote } from "./nextNote";

it("makes cards from visible task labels and keeps completion even in nested lists", () => {
  const note = [
    "# The trip",
    "- Travel",
    "  - [x] Book the [ferry](private/booking.md)",
    "  - [ ] Pack ~~lunch~~ **snacks** <!-- allergic -->",
    "  - [ ] ~~Old plan~~",
    "",
    "<!--",
    "- [x] Ignore this",
    "-->",
    "",
    "```",
    "- [ ] Example",
    "```",
    "",
    "- [ ] Call [[team/Mae.md|the driver]]",
  ].join("\n");
  expect(checklistItems(note)).toEqual([
    { title: "Book the ferry", done: true },
    { title: "Pack snacks", done: false },
    { title: "Call the driver", done: false },
  ]);
});

it("handles supplier URLs whose auto-linked parts have no source positions", () => {
  const task = '- [ ] Order from "www.flour.com" today';
  expect(nextNote(task)).toBe('- [ ] Order from "www\\.flour.com" today\n');
  expect(nextNote("Supplier:www.flour.com\n\n- [ ] Bake")).toBe("- [ ] Bake\n");
});

it.each([
  [
    '- [ ] Order flour\n  from "www.flour.com" today\nLast week’s conversation.',
    '- [ ] Order flour from "www\\.flour.com" today\n',
  ],
  [
    '- [ ] Order <!-- a --> "www.flour.com" <!-- old\n  - [ ] Hidden\n  -->',
    '- [ ] Order "www\\.flour.com"\n',
  ],
  [
    '- [ ] Order "www.flour.com" \\<!-- literal\n- [ ] Bake',
    '- [ ] Order "www\\.flour.com" \\<!-- literal\n- [ ] Bake\n',
  ],
])("respects original line breaks and comment boundaries near URLs in %s", (source, expected) => {
  expect(nextNote(source)).toBe(expected);
});

it("keeps indented detail in wrapped tasks without absorbing a later conversation", () => {
  const note = [
    "- [ ] Pack the nut-free boxes, but",
    "  never use the sesame tray",
    "  - [x] Check each label",
    "    against **both** orders",
    "Last week's conversation.",
    "- [ ] Call",
    "  [the driver](../private.md) after lunch",
    "A different topic.",
  ].join("\r\n");
  const pack = "- [ ] Pack the nut-free boxes, but never use the sesame tray\n";
  const call = "- [ ] Call the driver after lunch\n";
  expect(nextNote(note)).toBe(pack + call);
  expect(nextNote(note, "repeat")).toBe(
    pack + "  - [ ] Check each label against both orders\n" + call,
  );
});

it("keeps explicit task continuations and ordinary punctuation when reopening a checklist", () => {
  const source =
    "# Market 8:00 - 12:00\n\n- [ ] Bring $50 (small bills) for 12.5 kg flour.  \n  No sesame!\n- [x] Count bags\\\n  twice\nLast week's conversation.";
  const open =
    "# Market 8:00 - 12:00\n\n- [ ] Bring $50 (small bills) for 12.5 kg flour. No sesame!\n";
  expect(nextNote(source)).toBe(open);
  const repeated = open + "- [ ] Count bags twice\n";
  expect(nextNote(source, "repeat")).toBe(repeated);
  expect(nextNote(repeated)).toBe(repeated);
  expect(markdownVerdict(repeated)).toBe("clear");
});

it("keeps the outline and only the branches needed to find unfinished work", () => {
  const next = nextNote(`Market
======

Sold out by noon.

## Bake
- Bread
  - [x] Mix dough
  - [ ] Shape rolls
    - [ ] Dust trays
    - [X] Oil pans
  - [x] Pack bread
    - [ ] Bring bags
  - [X]
    - [ ] Bring labels
- Cakes
  - [x] Slice
- [ ] Feed starter
Last week's decision.

## Pack
* [X] Count coins
- Old decision
  ### Receipts

## Stall
+ [ ] Bring change`);
  expect(next).toBe(`# Market

## Bake

- Bread
  - [ ] Shape rolls
    - [ ] Dust trays
  - [ ] Bring bags
  - [ ] Bring labels
- [ ] Feed starter

## Pack

### Receipts

## Stall

- [ ] Bring change
`);
  expect(markdownVerdict(next)).toBe("clear");
  expect(nextNote(next)).toBe(next);
  expect(nextNote("- [x]  \n  - [ ] Keep\n- [ ] Bake\n  ## Tray")).toBe(
    "- [ ] Keep\n- [ ] Bake\n  ## Tray\n",
  );
});

it("skips properties, hidden comments and examples even when nested in the checklist", () => {
  const note = [
    "---",
    "notes: |",
    "  # Private",
    "  - [ ] Property",
    "---",
    "# Prep <!-- old date -->",
    "<!--",
    "- [ ] Hidden",
    "# Hidden",
    "-->",
    "",
    "    - [ ] Indented code",
    "~~~~md",
    "~~~",
    "# Example",
    "- [ ] Example",
    "~~~~",
    "- [ ] Wash <!-- sink --> trays",
    "  ```md",
    "  - [ ] In a fence",
    "  ```",
    "- [ ] Weigh flour <!-- last week",
    "  - [ ] Don't repeat",
    "  -->",
    "- [ ] Restock",
  ];
  expect(nextNote(note.join("\r\n"))).toBe(
    "# Prep\n\n- [ ] Wash trays\n- [ ] Weigh flour\n- [ ] Restock\n",
  );
  expect(nextNote("Plain notes\n\n- [x] Done\n- [ ] <!-- hidden -->")).toBe("");
});

it("writes readable labels and inert literal examples that survive another round", () => {
  const next = nextNote(
    "# [Bake](../recipe.md)\n" +
      "- [ ] Compare ![round loaf](photos/loaf.png) with **[diagram][plan]**\n" +
      "- [ ] Check ~~rice~~ [[Stock.md|flour]] and `[x] *two*` &amp; \\#3\n" +
      "- [ ] Compare ![[photos/loaf.png]] and \\[\\[sample\\]\\]\n\n" +
      "[plan]: ../drawing.pdf\n",
  );
  expect(next).toBe(
    "# Bake\n\n- [ ] Compare round loaf with diagram\n" +
      "- [ ] Check flour and \\[x\\] \\*two\\* \\& \\#3\n" +
      "- [ ] Compare loaf and \\[\\[sample\\]\\]\n",
  );
  expect(markdownVerdict(next)).toBe("clear");
  expect(nextNote(next)).toBe(next);
});
