// @vitest-environment jsdom
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import { getDohcProseMirrorSchema } from "@dohc/ydoc-projection";
import {
  wikilinkLookup,
  makeWikilinkPlugin,
  wikilinkPluginKey,
  type WikilinkFile,
} from "./wikilinkPlugin";

const schema = getDohcProseMirrorSchema();

function docFromParagraphs(texts: string[]) {
  return schema.nodes.doc!.create(
    null,
    texts.map((text) =>
      text.length > 0
        ? schema.nodes.paragraph!.create(null, schema.text(text))
        : schema.nodes.paragraph!.create(),
    ),
  );
}

describe("wikilinkPlugin incremental decorations", () => {
  it.each([
    { written: "Plan.md#Steps", target: "Plan.md#Steps", title: "Root plan" },
    { written: "Plan.md", target: "Plan", title: "Other plan" },
  ])("preserves navigation for [[$written]] from a third folder", ({ written, target, title }) => {
    const files = [{ path: "other/Plan.md", title: "Other plan" }];
    if (written.includes("#")) files.push({ path: "Plan.md", title: "Root plan" });
    const known = wikilinkLookup(files);
    const state = EditorState.create({
      schema,
      doc: docFromParagraphs([`See [[${written}]]`]),
      plugins: [
        makeWikilinkPlugin(
          () => known,
          () => {},
        ),
      ],
    });
    const view = new EditorView(null, { state });
    try {
      const pill = view.dom.querySelector(".dohc-wikilink-pill");
      expect(pill?.textContent).toBe(title);
      expect(pill?.getAttribute("data-wikilink-target")).toBe(target);
    } finally {
      view.destroy();
    }
  });

  it("keeps a typed alias out of the navigation target and resolves headings by file", () => {
    const known = wikilinkLookup([{ path: "Plan.md", title: "Our plan" }]);
    const state = EditorState.create({
      schema,
      doc: docFromParagraphs([
        "See [[Plan|The plan]], [[PLAN#Steps]] and [[plan.md#Steps|First step]].",
      ]),
      plugins: [
        makeWikilinkPlugin(
          () => known,
          () => {},
        ),
      ],
    });
    expect(wikilinkPluginKey.getState(state)!.previews).toMatchObject([
      { target: "Plan", display: "The plan", resolved: true },
      { target: "PLAN#Steps", display: "Our plan", resolved: true },
      { target: "plan.md#Steps", display: "First step", resolved: true },
    ]);
  });

  it("preserves unchanged decorations across whole-document replacement transactions (collab sync / undo)", () => {
    const knownFiles = new Map<string, WikilinkFile>([
      ["a", { path: "a.md", title: "Alpha" }],
      ["b", { path: "b.md", title: "Beta" }],
      ["c", { path: "c.md", title: "Gamma" }],
    ]);
    const doc1 = docFromParagraphs(["First [[a]]", "Second [[b]]", "Third [[c]]"]);
    let state = EditorState.create({
      schema,
      doc: doc1,
      plugins: [
        makeWikilinkPlugin(
          () => knownFiles,
          () => {},
        ),
      ],
    });
    const initialDecos = wikilinkPluginKey.getState(state)!.decorations.find();
    expect(initialDecos).toHaveLength(6); // 3 widgets + 3 hidden inlines

    // Simulate a whole-document replacement where only paragraph 0 changed (paragraphs 1 and 2 reused)
    const nextDoc = doc1.copy(
      doc1.content.replaceChild(
        0,
        schema.nodes.paragraph!.create(null, schema.text("Edited first [[a]]")),
      ),
    );
    const tr = state.tr.replaceWith(0, state.doc.content.size, nextDoc.content);
    tr.setSelection(TextSelection.create(tr.doc, 1));
    state = state.apply(tr);

    const pluginState = wikilinkPluginKey.getState(state)!;
    expect(pluginState.previews.map((r) => r.target)).toEqual(["a", "b", "c"]);
    const afterDecos = pluginState.decorations.find();
    // All 3 wikilinks must still have both widget + inline decorations
    expect(afterDecos).toHaveLength(6);
  });

  it("handles adjacent [[a]][[b]] links without disturbing the neighbor widget or missing shared-boundary source toggles", () => {
    const knownFiles = new Map<string, WikilinkFile>([
      ["a", { path: "a.md", title: "Alpha" }],
      ["b", { path: "b.md", title: "Beta" }],
    ]);
    const doc = docFromParagraphs(["[[a]][[b]] tail"]);
    let state = EditorState.create({
      schema,
      doc,
      plugins: [
        makeWikilinkPlugin(
          () => knownFiles,
          () => {},
        ),
      ],
    });
    const ranges = wikilinkPluginKey.getState(state)!.previews;
    expect(ranges).toHaveLength(2);
    const [a, b] = ranges as [(typeof ranges)[0], (typeof ranges)[0]];
    expect(a.to).toBe(b.from);

    // Move cursor onto the shared boundary a.to === b.from: BOTH enter source mode
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, a.to)));
    expect(wikilinkPluginKey.getState(state)!.previews.map((p) => p.source)).toEqual([true, true]);
    expect(wikilinkPluginKey.getState(state)!.decorations.find()).toHaveLength(2);

    // Move cursor inside [[a]] only: [[a]] stays source, [[b]] returns to pill (widget + inline)
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, a.from + 1)));
    expect(wikilinkPluginKey.getState(state)!.previews.map((p) => p.source)).toEqual([true, false]);
    const decosA = wikilinkPluginKey.getState(state)!.decorations.find();
    expect(decosA).toHaveLength(3); // 1 source inline for a + (1 widget + 1 hidden inline) for b

    // Move cursor outside both: both are pills (4 decorations total)
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, b.to + 2)));
    expect(wikilinkPluginKey.getState(state)!.previews.map((p) => p.source)).toEqual([
      false,
      false,
    ]);
    expect(wikilinkPluginKey.getState(state)!.decorations.find()).toHaveLength(4);
  });

  it("leaves zero ghost pill widgets when deleting a wikilink starting at r.from", () => {
    const knownFiles = new Map<string, WikilinkFile>([
      ["foo", { path: "foo.md", title: "Foo" }],
      ["bar", { path: "bar.md", title: "Bar" }],
    ]);
    const doc = docFromParagraphs(["[[foo]][[bar]]"]);
    let state = EditorState.create({
      schema,
      doc,
      plugins: [
        makeWikilinkPlugin(
          () => knownFiles,
          () => {},
        ),
      ],
    });
    const [foo] = wikilinkPluginKey.getState(state)!.previews;
    // Delete [[foo]] exactly from foo.from to foo.to
    state = state.apply(state.tr.delete(foo!.from, foo!.to));
    const pluginState = wikilinkPluginKey.getState(state)!;
    expect(pluginState.previews.map((r) => r.target)).toEqual(["bar"]);
    // Only [[bar]]'s decorations remain (1 source inline or 1 widget + 1 hidden inline)
    const decos = pluginState.decorations.find();
    const expectedCount = pluginState.previews[0]!.source ? 1 : 2;
    expect(decos).toHaveLength(expectedCount);
  });

  it("keeps downstream widget keys stable when inserting a new wikilink earlier in the document", () => {
    const knownFiles = new Map<string, WikilinkFile>([
      ["first", { path: "first.md", title: "First" }],
      ["second", { path: "second.md", title: "Second" }],
    ]);
    const doc = docFromParagraphs(["Intro", "Downstream [[second]]"]);
    let state = EditorState.create({
      schema,
      doc,
      plugins: [
        makeWikilinkPlugin(
          () => knownFiles,
          () => {},
        ),
      ],
    });
    const keyBefore = wikilinkPluginKey
      .getState(state)!
      .decorations.find()
      .find((d) => d.from === d.to)?.spec.key;
    expect(keyBefore).toBeTruthy();

    // Insert [[first]] into paragraph 0
    state = state.apply(state.tr.insertText(" [[first]]", 6));
    const widgets = wikilinkPluginKey
      .getState(state)!
      .decorations.find()
      .filter((d) => d.from === d.to);
    expect(widgets).toHaveLength(2);
    expect(widgets[1]!.spec.key).toBe(keyBefore);
  });

  it("refreshes link titles when knownFiles map is replaced or meta refresh is dispatched", () => {
    let knownFiles = new Map<string, WikilinkFile>([
      ["doc", { path: "doc.md", title: "Old Title" }],
    ]);
    const doc = docFromParagraphs(["See [[doc]] here"]);
    let state = EditorState.create({
      schema,
      doc,
      plugins: [
        makeWikilinkPlugin(
          () => knownFiles,
          () => {},
        ),
      ],
    });
    // Move cursor outside link so it renders as a pill
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1)));
    expect(wikilinkPluginKey.getState(state)!.previews[0]!.display).toBe("Old Title");

    // In-place mutation + meta refresh
    knownFiles.set("doc", { path: "doc.md", title: "Updated In Place" });
    state = state.apply(state.tr.setMeta(wikilinkPluginKey, true));
    expect(wikilinkPluginKey.getState(state)!.previews[0]!.display).toBe("Updated In Place");

    // Replacing knownFiles map reference
    knownFiles = new Map([["doc", { path: "doc.md", title: "Replaced Map" }]]);
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)));
    expect(wikilinkPluginKey.getState(state)!.previews[0]!.display).toBe("Replaced Map");
  });

  it("rebuilds cleanly when editing a single dense paragraph containing hundreds of wikilinks", () => {
    const knownFiles = new Map<string, WikilinkFile>([["a", { path: "a.md", title: "Alpha" }]]);
    const denseText = Array.from({ length: 200 }, () => "[[a]]").join(" ");
    const doc = docFromParagraphs([denseText, "Second [[a]]"]);
    let state = EditorState.create({
      schema,
      doc,
      plugins: [
        makeWikilinkPlugin(
          () => knownFiles,
          () => {},
        ),
      ],
    });
    expect(wikilinkPluginKey.getState(state)!.previews).toHaveLength(201);

    // Edit at the start of the dense paragraph
    state = state.apply(state.tr.insertText("x ", 1));
    const pluginState = wikilinkPluginKey.getState(state)!;
    expect(pluginState.previews).toHaveLength(201);
    const expectedDecos = pluginState.previews.reduce((sum, p) => sum + (p.source ? 1 : 2), 0);
    expect(pluginState.decorations.find()).toHaveLength(expectedDecos);
  });

  it("stays incremental on a mixed-density edit touching 150 links beside 1,200 untouched linked paragraphs", () => {
    const knownFiles = new Map<string, WikilinkFile>([["a", { path: "a.md", title: "Alpha" }]]);
    const denseText = Array.from({ length: 150 }, () => "[[a]]").join(" ");
    const others = Array.from({ length: 1200 }, (_, i) => `Para ${i} [[a]]`);
    const doc = docFromParagraphs([denseText, ...others]);
    let state = EditorState.create({
      schema,
      doc,
      plugins: [
        makeWikilinkPlugin(
          () => knownFiles,
          () => {},
        ),
      ],
    });
    const before = wikilinkPluginKey.getState(state)!;
    expect(before.previews).toHaveLength(1350);
    const untouchedBefore = before.previews[200]!;
    const untouchedDecosBefore = before.decorations.find(
      untouchedBefore.from,
      untouchedBefore.to,
      (spec: { wikilinkId?: number }) => spec.wikilinkId === untouchedBefore.id,
    );
    expect(untouchedDecosBefore.length).toBeGreaterThan(0);

    state = state.apply(state.tr.insertText("x ", 1));
    const after = wikilinkPluginKey.getState(state)!;
    expect(after.previews).toHaveLength(1350);
    const untouchedAfter = after.previews[200]!;
    expect(untouchedAfter.id).toBe(untouchedBefore.id);
    // Incremental mapping preserves the exact decoration spec objects on untouched paragraphs;
    // a full rebuild would allocate fresh spec objects.
    const untouchedDecosAfter = after.decorations.find(
      untouchedAfter.from,
      untouchedAfter.to,
      (spec: { wikilinkId?: number }) => spec.wikilinkId === untouchedAfter.id,
    );
    expect(untouchedDecosAfter.map((d) => d.spec)).toEqual(untouchedDecosBefore.map((d) => d.spec));
    expect(untouchedDecosAfter[0]!.spec).toBe(untouchedDecosBefore[0]!.spec);
    const expectedDecos = after.previews.reduce((sum, p) => sum + (p.source ? 1 : 2), 0);
    expect(after.decorations.find()).toHaveLength(expectedDecos);
  });
});
