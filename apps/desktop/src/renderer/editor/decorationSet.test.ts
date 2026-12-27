// @vitest-environment jsdom
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { expect, it } from "vitest";
import { doc, paragraph, schema } from "./testDocs";

it("keeps crossing and boundary decorations at their parent for ordered and unsorted spans", () => {
  const quote = schema.node("blockquote", null, [paragraph("def"), paragraph("ghi")]);
  const page = doc(paragraph("abc"), quote, paragraph("jkl"));
  const first = Decoration.inline(1, 3, {});
  const acrossPage = Decoration.inline(2, 21, {});
  const block = Decoration.node(5, 17, {});
  const boundary = Decoration.widget(5, () => document.createElement("span"));
  const left = Decoration.inline(7, 10, {});
  const acrossQuote = Decoration.inline(8, 14, {});
  const right = Decoration.inline(12, 15, {});
  const last = Decoration.inline(18, 21, {});
  const ordered = [first, acrossPage, block, boundary, left, acrossQuote, right, last];

  // find() visits a parent's local decorations before descending into its children.
  for (const spans of [ordered, ordered.toReversed()]) {
    expect(DecorationSet.create(page, spans).find()).toEqual([
      acrossPage,
      boundary,
      block,
      first,
      acrossQuote,
      left,
      right,
      last,
    ]);
  }
});
