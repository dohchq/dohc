// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  EditorState,
  NodeSelection,
  Plugin,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { recordsOfContainer } from "./bodySequenceGrammar.js";
import {
  bodySequenceAnchor,
  bodySequenceAnchorPosition,
  createBodySequenceHistory,
} from "./bodySequenceEditor.js";
import { readBodySequence } from "./bodySequenceYjs.js";
import {
  boundary,
  declared,
  editorOn,
  element,
  elementsOf,
  exchange,
  LINES,
  note,
  noteOf,
  onStop,
  page,
  person,
  quiet,
  reconnect,
  schema,
  stopEveryone,
  tokensOf,
  type Page,
  type Person,
} from "./bodySequenceTestSupport.js";
import {
  HARD_BREAK,
  WIKILINK,
  CODE,
  IN_ITEM,
  stored,
  noteOfLines,
  boundariesMadeIn,
  containerRulesBroken,
  textPlaces,
} from "./bodySequenceEditorTestSupport.js";
import { declareBodySequence, keepBodySequenceFormatting } from "./bodySequenceStore.js";

afterEach(stopEveryone);

const BOUNDARY = { ...quiet(), boundaries: 1, attributes: 2 };

describe("what one editor change does to the items of the sequence", () => {
  it("deletes one boundary and no letter for Backspace at the start of a line", () => {
    const a = person(note(...LINES), 10);
    const lower = a.boundaryIds()[1]!;
    const effects = a.effects(() => a.join(1));
    expect(effects).toEqual({
      made: quiet(),
      gone: BOUNDARY,
      other: 0,
      goneLetters: "",
      madeLetters: "",
      goneBoundaries: [lower],
      madeBoundaries: [],
      shown: 0,
    });
    expect(a.lines()).toEqual(["One oneTwo two two", "Three"]);
    a.expectMirror();
  });

  it("deletes one boundary and no letter for Delete at the end of a line", () => {
    const a = person(note(...LINES), 10);
    const lower = a.boundaryIds()[1]!;
    a.select([0, 7]);
    const effects = a.effects(() => expect(a.press("Delete")).toBe(true));
    expect(effects).toEqual({
      made: quiet(),
      gone: BOUNDARY,
      other: 0,
      goneLetters: "",
      madeLetters: "",
      goneBoundaries: [lower],
      madeBoundaries: [],
      shown: 0,
    });
    expect(a.lines()).toEqual(["One oneTwo two two", "Three"]);
    a.expectMirror();
  });

  it("deletes the empty upper line's boundary for Backspace below an empty line", () => {
    const a = person(note("One", "", "Three"), 10);
    const [, upper] = a.boundaryIds();
    const effects = a.effects(() => a.join(2));
    expect(effects.gone).toEqual(BOUNDARY);
    expect(effects.made).toEqual(quiet());
    expect(effects.goneBoundaries).toEqual([upper]);
    expect(a.lines()).toEqual(["One", "Three"]);
    a.expectMirror();
  });

  it("inserts one boundary with its type and path, and no letter, for Enter", () => {
    const a = person(note(...LINES), 10);
    const effects = a.effects(() => a.split(1, 4));
    expect(effects).toMatchObject({
      made: BOUNDARY,
      gone: quiet(),
      other: 0,
      goneLetters: "",
      madeLetters: "",
      goneBoundaries: [],
    });
    expect(effects.madeBoundaries).toHaveLength(1);
    const made = tokensOf(a.sequence).find((token) => token.id === effects.madeBoundaries[0]);
    expect(made).toMatchObject({ attrs: '[["path",[]],["type","paragraph"]]' });
    expect(a.lines()).toEqual(["One one", "Two ", "two two", "Three"]);
    a.expectMirror();
  });

  it("leaves the old boundary with the text for Enter at the start of a line that has text", () => {
    const a = person(note(...LINES), 10);
    const [first, second, third] = a.boundaryIds();
    const effects = a.effects(() => a.split(1, 0));
    expect(effects).toMatchObject({ made: BOUNDARY, gone: quiet(), other: 0 });
    const [made] = effects.madeBoundaries;
    expect(a.boundaryLines()).toEqual([
      { id: first, text: "One one" },
      { id: made, text: "" },
      { id: second, text: "Two two two" },
      { id: third, text: "Three" },
    ]);
    a.expectMirror();
  });

  it("puts the new boundary after the old one for Enter in an empty line", () => {
    const a = person(note("One", "", "Three"), 10);
    const [first, second, third] = a.boundaryIds();
    const effects = a.effects(() => a.split(1, 0));
    expect(effects).toMatchObject({ made: BOUNDARY, gone: quiet(), other: 0 });
    expect(a.boundaryIds()).toEqual([first, second, effects.madeBoundaries[0], third]);
    a.expectMirror();
  });

  it("keeps a heading's boundary with its text and gives the new line above its own", () => {
    const a = person(
      noteOf(({ sequence }) => {
        sequence.insertEmbed(0, boundary({ type: "heading", level: 2 }), {});
        sequence.insert(1, "Title", {});
      }),
      10,
    );
    const [heading] = a.boundaryIds();
    const effects = a.effects(() => a.split(0, 0));
    expect(effects.gone).toEqual(quiet());
    expect(effects.made.boundaries).toBe(1);
    expect(a.boundaryLines()).toEqual([
      { id: effects.madeBoundaries[0], text: "" },
      { id: heading, text: "Title" },
    ]);
    expect(a.blocks()).toEqual(["paragraph", "h2"]);
    a.expectMirror();
  });

  it("inserts n letters and nothing else for n typed letters", () => {
    const a = person(note(...LINES), 10);
    const effects = a.effects(() => a.typeAt(1, 3, "hello"));
    expect(effects).toEqual({
      made: { ...quiet(), letters: 5 },
      gone: quiet(),
      other: 0,
      goneLetters: "",
      madeLetters: "hello",
      goneBoundaries: [],
      madeBoundaries: [],
      shown: 0,
    });
    expect(a.lines()[1]).toBe("Twohello two two");
    a.expectMirror();
  });

  it("changes formatting only when a mark is toggled across lines", () => {
    const a = person(note(...LINES), 10);
    a.select([0, 4], [1, 3]);
    const on = a.effects(() => a.toggle("bold"));
    expect(on).toEqual({
      made: { ...quiet(), formats: 2 },
      gone: quiet(),
      other: 0,
      goneLetters: "",
      madeLetters: "",
      goneBoundaries: [],
      madeBoundaries: [],
      shown: 0,
    });
    expect(a.lettersMarked("bold")).toBe("oneTwo");
    a.expectMirror();
    const off = a.effects(() => a.toggle("bold"));
    expect(off).toMatchObject({
      made: quiet(),
      gone: { ...quiet(), formats: 2 },
      other: 0,
      goneLetters: "",
      madeLetters: "",
    });
    expect(a.lettersMarked("bold")).toBe("");
    a.expectMirror();
  });

  it("keeps a link's attributes on the letters it covers", () => {
    const a = person(note(...LINES), 10);
    const b = person(note(...LINES), 20);
    a.select([1, 0], [1, 3]);
    const effects = a.effects(() => a.mark("link", { href: "https://example.com/a" }));
    expect(effects.made).toEqual({ ...quiet(), formats: 2 });
    exchange(a, b);
    b.expectMirror();
    expect(b.view.state.doc.child(1).firstChild!.marks[0]!.attrs.href).toBe(
      "https://example.com/a",
    );
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
  });

  it("sets attributes on the same boundary for paragraph to heading and back", () => {
    const a = person(note(...LINES), 10);
    const before = a.boundaryIds();
    a.select([1, 2]);
    const up = a.effects(() => a.retype("heading", { level: 2 }));
    expect(up).toEqual({
      made: { ...quiet(), attributes: 2 },
      gone: { ...quiet(), attributes: 1 },
      other: 0,
      goneLetters: "",
      madeLetters: "",
      goneBoundaries: [],
      madeBoundaries: [],
      shown: 0,
    });
    expect(a.blocks()).toEqual(["paragraph", "h2", "paragraph"]);
    a.expectMirror();
    const down = a.effects(() => a.retype("paragraph"));
    expect(down).toMatchObject({
      made: { ...quiet(), attributes: 1 },
      gone: { ...quiet(), attributes: 1 },
      other: 0,
    });
    expect(a.boundaryIds()).toEqual(before);
    expect(a.blocks()).toEqual(["paragraph", "paragraph", "paragraph"]);
    a.expectMirror();
    const again = a.effects(() => a.retype("heading", { level: 2 }));
    expect(again.made).toEqual({ ...quiet(), attributes: 1 });
    const first = a.effects(() => a.retype("heading", { level: 1 }));
    expect(first.made).toEqual({ ...quiet(), attributes: 1 });
    expect(a.blocks()).toEqual(["paragraph", "h1", "paragraph"]);
    expect(a.boundaryIds()).toEqual(before);
    a.expectMirror();
  });

  it("writes every attribute of a kind when a boundary takes it, defaults too", () => {
    const a = person(note(...LINES), 10);
    a.select([0, 0]);
    a.retype("heading", { level: 1 });
    a.select([1, 0]);
    a.retype("codeBlock");
    const [heading, code] = elementsOf(a.sequence, "boundary");
    expect(heading!.attrs).toBe('[["level",1],["path",[]],["type","heading"]]');
    expect(code!.attrs).toBe('[["language",null],["path",[]],["type","codeBlock"]]');
    a.expectMirror();
  });

  it("deletes the selected letters and the boundaries inside a selection across three lines", () => {
    const a = person(note(...LINES), 10);
    const [, second, third] = a.boundaryIds();
    a.select([0, 4], [2, 2]);
    const effects = a.effects(() => expect(a.press("Backspace")).toBe(true));
    expect(effects).toEqual({
      made: quiet(),
      gone: { ...quiet(), letters: 16, boundaries: 2, attributes: 4 },
      other: 0,
      goneLetters: "oneTwo two twoTh",
      madeLetters: "",
      goneBoundaries: [second, third],
      madeBoundaries: [],
      shown: 0,
    });
    expect(a.lines()).toEqual(["One ree"]);
    a.expectMirror();
  });

  it("inserts the pasted letters and one boundary for two paragraphs pasted in a line", () => {
    const a = person(note(...LINES), 10);
    a.select([1, 4]);
    const effects = a.effects(() =>
      a.view.pasteHTML("<p>Xx</p><p>Yy</p>", new window.Event("paste") as ClipboardEvent),
    );
    expect(effects).toMatchObject({
      made: { ...BOUNDARY, letters: 4 },
      gone: quiet(),
      other: 0,
      goneLetters: "",
      madeLetters: "XxYy",
      goneBoundaries: [],
    });
    expect(a.lines()).toEqual(["One one", "Two Xx", "Yytwo two", "Three"]);
    a.expectMirror();
  });

  it("keeps a line's boundary with its text when lines are pasted at its start", () => {
    const a = person(note(...LINES), 10);
    const [first, second, third] = a.boundaryIds();
    a.select([1, 0]);
    const effects = a.effects(() =>
      a.view.pasteHTML("<p>Xx</p><p>Yy</p>", new window.Event("paste") as ClipboardEvent),
    );
    expect(effects.gone).toEqual(quiet());
    expect(effects.made).toEqual({ ...BOUNDARY, letters: 4 });
    expect(a.boundaryLines()).toEqual([
      { id: first, text: "One one" },
      { id: effects.madeBoundaries[0], text: "Xx" },
      { id: second, text: "YyTwo two two" },
      { id: third, text: "Three" },
    ]);
    a.expectMirror();
  });

  it("keeps the first line's boundary when everything is selected and deleted", () => {
    const a = person(note(...LINES), 10);
    const [first, second, third] = a.boundaryIds();
    a.select([0, 0], [2, 5]);
    const effects = a.effects(() => expect(a.press("Backspace")).toBe(true));
    expect(effects.goneBoundaries).toEqual([second, third]);
    expect(effects.made).toEqual(quiet());
    expect(a.boundaryIds()).toEqual([first]);
    expect(a.lines()).toEqual([""]);
    a.expectMirror();
  });

  it("inserts one element for each inline atom kind and deletes that element", () => {
    for (const [name, attrs, attributes] of [
      ["hardBreak", {}, 0],
      ["image", { src: "/a.png", alt: "A", title: null }, 3],
      ["wikilink", { target: "Page", label: "shown" }, 2],
      ["mathInline", { tex: "x^2" }, 1],
      ["inlineAtom", { atomId: "date", params: "{}", source: "{{date}}" }, 3],
      ["escapedPunctuation", { value: "*" }, 1],
      ["rawInline", { source: "<b>" }, 1],
    ] as const) {
      const a = person(note(...LINES), 10);
      const b = person(note(...LINES), 20);
      a.select([1, 3]);
      const made = a.effects(() => a.put(name, attrs));
      expect(made).toMatchObject({
        made: { ...quiet(), items: 1, attributes },
        gone: quiet(),
        other: 0,
      });
      expect(elementsOf(a.sequence, "item")).toMatchObject([{ name }]);
      expect(a.view.state.doc.child(1).child(1).type.name).toBe(name);
      expect(a.view.state.doc.child(1).child(1).attrs).toEqual(attrs);
      a.expectMirror();
      exchange(a, b);
      b.expectMirror();
      expect(b.view.state.doc.toJSON()).toEqual(a.view.state.doc.toJSON());
      a.select([1, 3], [1, 4]);
      const gone = a.effects(() => expect(a.press("Backspace")).toBe(true));
      expect(gone).toMatchObject({
        made: quiet(),
        gone: { ...quiet(), items: 1, attributes },
        other: 0,
        goneLetters: "",
      });
      expect(a.lines()).toEqual(LINES);
      a.expectMirror();
    }
  });

  it("sets the attributes of the same element when an inline item is changed", () => {
    const a = person(note(...LINES), 10);
    a.select([1, 3]);
    a.put("wikilink", { target: "Page", label: null });
    const [before] = elementsOf(a.sequence, "item");
    const pos = a.view.state.doc.child(0).nodeSize + 4;
    const effects = a.effects(() =>
      a.view.dispatch(a.view.state.tr.setNodeMarkup(pos, null, { target: "Other", label: null })),
    );
    expect(effects).toMatchObject({
      made: { ...quiet(), attributes: 1 },
      gone: { ...quiet(), attributes: 1 },
      other: 0,
    });
    const [after] = elementsOf(a.sequence, "item");
    expect(after!.id).toBe(before!.id);
    expect(after!.attrs).toBe('[["label",null],["target","Other"]]');
    a.expectMirror();
  });

  it("holds a code block's letters, a line feed at the very end of the note too", () => {
    const a = person(note("One", "x"), 10);
    const b = person(note("One", "x"), 20);
    a.select([1, 0]);
    const retyped = a.effects(() => a.retype("codeBlock"));
    expect(retyped.made).toEqual({ ...quiet(), attributes: 2 });
    expect(retyped.goneBoundaries).toEqual([]);
    a.select([1, 1]);
    const effects = a.effects(() => a.type("\n"));
    expect(effects.made).toEqual({ ...quiet(), letters: 1 });
    expect(a.sequence.toString().endsWith("x\n")).toBe(true);
    a.type("y");
    expect(a.lines()).toEqual(["One", "x\ny"]);
    a.expectMirror();
    exchange(a, b);
    b.expectMirror();
    expect(b.blocks()).toEqual(["paragraph", "codeBlock"]);
  });

  it("stores a rule as one boundary, and deletes that boundary with the rule", () => {
    const a = person(note("One", "", "Three"), 10);
    a.select([1, 0]);
    const effects = a.effects(() => a.put("horizontalRule"));
    expect(effects.other).toBe(0);
    expect(effects.madeLetters).toBe("");
    expect(a.blocks()).toContain("horizontalRule");
    a.expectMirror();
    expect(elementsOf(a.sequence, "boundary").map((token) => token.attrs)).toContain(
      '[["path",[]],["type","horizontalRule"]]',
    );
    const b = person(Y.encodeStateAsUpdate(a.doc), 20);
    b.expectMirror();
    expect(b.blocks()).toEqual(a.blocks());
  });

  it("writes nothing back for a change that came from the sequence", () => {
    const a = person(note(...LINES), 10);
    const b = person(note(...LINES), 20);
    a.split(1, 4);
    a.typeAt(0, 0, "x");
    a.select([2, 0], [2, 3]);
    a.toggle("italic");
    a.select([0, 1]);
    a.put("hardBreak");
    for (const update of a.sent.splice(0)) b.receive(update);
    expect(b.sent).toEqual([]);
    b.expectMirror();
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
  });

  it("writes a list and a quote around a line, as one change each, which someone else reads", () => {
    const a = person(note(...LINES), 10);
    const { bulletList, listItem, blockquote } = schema.nodes;
    a.view.dispatch(
      a.view.state.tr.replaceWith(
        0,
        a.view.state.doc.child(0).nodeSize,
        bulletList!.create(null, listItem!.create(null, a.view.state.doc.child(0))),
      ),
    );
    a.view.dispatch(
      a.view.state.tr.wrap(a.view.state.doc.resolve(1).blockRange()!, [{ type: blockquote! }]),
    );
    expect(a.view.state.doc.child(0).toString()).toBe(
      `blockquote(bulletList(listItem(paragraph("${LINES[0]!}"))))`,
    );
    expect(a.sent).toHaveLength(2);
    a.expectMirror();
    const b = person(Y.encodeStateAsUpdate(a.doc), 20);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
  });
});

describe("a note with no boundary for some of its blocks", () => {
  it("gives an empty note's line its boundary before the first letter typed in it, and writes one boundary for each split after", () => {
    const a = person(Y.encodeStateAsUpdate(new Y.Doc()), 10);
    const b = person(Y.encodeStateAsUpdate(new Y.Doc()), 20);
    expect(a.lines()).toEqual([""]);
    expect(a.effects(() => a.type("a")).made).toEqual({ ...BOUNDARY, letters: 1 });
    expect(a.sent).toHaveLength(2);
    expect(boundariesMadeIn(a.sent[0]!)).toEqual(a.boundaryIds());
    expect(a.effects(() => a.type("b")).made).toEqual({ ...quiet(), letters: 1 });
    expect(a.sent).toHaveLength(3);
    a.expectMirror();
    expect(a.effects(() => a.split(0, 1)).made).toEqual(BOUNDARY);
    expect(a.lines()).toEqual(["a", "b"]);
    a.expectMirror();
    const split = a.effects(() => a.split(0, 0));
    expect(split.made).toEqual(BOUNDARY);
    expect(a.lines()).toEqual(["", "a", "b"]);
    expect(a.boundaryLines().map((line) => line.text)).toEqual(["", "a", "b"]);
    a.expectMirror();
    exchange(a, b);
    b.expectMirror();
    expect(b.lines()).toEqual(["", "a", "b"]);
  });

  it("writes two boundaries for Enter in an empty note", () => {
    const a = person(Y.encodeStateAsUpdate(new Y.Doc()), 10);
    const effects = a.effects(() => a.split(0, 0));
    expect(effects.made).toEqual({ ...quiet(), boundaries: 2, attributes: 4 });
    expect(a.lines()).toEqual(["", ""]);
    a.expectMirror();
    expect(a.undo()).toBe(true);
    expect(a.lines()).toEqual([""]);
    expect(a.boundaryIds()).toHaveLength(1);
    a.expectMirror();
  });

  it("gives the text before the first boundary a boundary when its kind changes or it is emptied", () => {
    const head = () =>
      noteOf(({ sequence }) => {
        sequence.insert(0, "ab", {});
        sequence.insertEmbed(2, boundary(), {});
        sequence.insert(3, "cd", {});
      });
    const a = person(head(), 10);
    expect(a.lines()).toEqual(["ab", "cd"]);
    a.select([0, 1]);
    const retyped = a.effects(() => a.retype("heading", { level: 2 }));
    expect(retyped.made).toEqual({ ...quiet(), boundaries: 1, attributes: 4 });
    expect(a.sent).toHaveLength(2);
    expect(tokensOf(a.sequence)[0]).toMatchObject({ kind: "boundary" });
    expect(a.blocks()).toEqual(["h2", "paragraph"]);
    a.expectMirror();

    const b = person(head(), 20);
    b.select([0, 0], [0, 2]);
    const emptied = b.effects(() => b.press("Backspace"));
    expect(emptied.goneLetters).toBe("ab");
    expect(emptied.made).toEqual(BOUNDARY);
    expect(b.lines()).toEqual(["", "cd"]);
    b.expectMirror();

    const c = person(head(), 30);
    expect(c.effects(() => c.typeAt(0, 1, "x")).made).toEqual({ ...BOUNDARY, letters: 1 });
    expect(c.effects(() => c.join(1)).gone).toEqual(BOUNDARY);
    expect(c.lines()).toEqual(["axbcd"]);
    c.expectMirror();
  });

  it("shows and edits the paragraph after a rule, and the one after a code block's first inline item", () => {
    const a = person(
      noteOf(({ sequence }) => {
        sequence.insertEmbed(0, boundary({ type: "horizontalRule" }), {});
        sequence.insert(1, "after", {});
        sequence.insertEmbed(6, boundary({ type: "codeBlock", language: null }), {});
        sequence.insert(7, "code", {});
        sequence.insertEmbed(11, element("wikilink", { target: "Page", label: null }), {});
        sequence.insert(12, "tail", {});
      }),
      10,
    );
    expect(a.blocks()).toEqual(["horizontalRule", "paragraph", "codeBlock", "paragraph"]);
    expect(a.lines()).toEqual(["", "after", "code", "tail"]);
    a.expectMirror();
    expect(a.effects(() => a.typeAt(1, 5, "!")).made).toEqual({ ...BOUNDARY, letters: 1 });
    expect(a.effects(() => a.typeAt(1, 0, ">")).made).toEqual({ ...quiet(), letters: 1 });
    expect(a.lines()).toEqual(["", ">after!", "code", "tail"]);
    a.expectMirror();
    a.typeAt(3, 0, "x");
    expect(a.lines()).toEqual(["", ">after!", "code", "xtail"]);
    expect(a.blocks()).toEqual(["horizontalRule", "paragraph", "codeBlock", "paragraph"]);
    a.expectMirror();
    a.select([1, 0], [1, 7]);
    a.press("Backspace");
    expect(a.blocks()).toEqual(["horizontalRule", "paragraph", "codeBlock", "paragraph"]);
    expect(a.lines()).toEqual(["", "", "code", "xtail"]);
    a.expectMirror();
    a.typeAt(2, 4, "!");
    expect(a.lines()).toEqual(["", "", "code!", "xtail"]);
    a.expectMirror();
  });
});

const PASTE = "<p>Xx</p><p>Yy</p>";
const paste = (a: Person) => a.view.pasteHTML(PASTE, new window.Event("paste") as ClipboardEvent);

const ACTIONS: [string, (a: Person) => void][] = [
  ["typed letters", (a) => a.typeAt(1, 3, "hello")],
  ["Enter in a line", (a) => a.split(1, 4)],
  ["Enter at the start of a line", (a) => a.split(1, 0)],
  ["Backspace at the start of a line", (a) => a.join(1)],
  [
    "Delete at the end of a line",
    (a) => {
      a.select([0, 7]);
      a.press("Delete");
    },
  ],
  [
    "a mark across lines",
    (a) => {
      a.select([0, 4], [1, 3]);
      a.toggle("bold");
    },
  ],
  [
    "a link",
    (a) => {
      a.select([1, 0], [1, 3]);
      a.mark("link", { href: "https://example.com/a" });
    },
  ],
  [
    "a paragraph made a heading",
    (a) => {
      a.select([1, 2]);
      a.retype("heading", { level: 2 });
    },
  ],
  [
    "a paragraph made a code block",
    (a) => {
      a.select([1, 2]);
      a.retype("codeBlock");
    },
  ],
  [
    "a selection across three lines deleted",
    (a) => {
      a.select([0, 4], [2, 2]);
      a.press("Backspace");
    },
  ],
  [
    "two paragraphs pasted in a line",
    (a) => {
      a.select([1, 4]);
      paste(a);
    },
  ],
  [
    "an inline item",
    (a) => {
      a.select([1, 3]);
      a.put("wikilink", { target: "Page", label: null });
    },
  ],
  [
    "a rule",
    (a) => {
      a.select([2, 5]);
      a.put("horizontalRule");
    },
  ],
];

describe.each(["bare", "hosted"] as const)("undo and redo on a %s page", (shape) => {
  it.each(ACTIONS)("undoes and redoes %s, and never someone else's change", (_name, change) => {
    const a = person(note(...LINES), 10, shape);
    const b = person(note(...LINES), 20, shape);
    b.typeAt(2, 5, "?");
    exchange(a, b);
    const before = a.view.state.doc.toJSON();
    change(a);
    const after = a.view.state.doc.toJSON();
    expect(after).not.toEqual(before);
    a.expectMirror();
    exchange(a, b);
    expect(b.view.state.doc.toJSON()).toEqual(after);
    expect(a.undo()).toBe(true);
    while (a.undo());
    a.expectMirror();
    expect(a.view.state.doc.toJSON()).toEqual(before);
    exchange(a, b);
    b.expectMirror();
    expect(b.view.state.doc.toJSON()).toEqual(before);
    expect(a.redo()).toBe(true);
    while (a.redo());
    a.expectMirror();
    expect(a.view.state.doc.toJSON()).toEqual(after);
    exchange(a, b);
    b.expectMirror();
    expect(b.view.state.doc.toJSON()).toEqual(after);
    expect(b.sent).toEqual([]);
  });

  it("undoes an inline item's deletion with its attributes", () => {
    const a = person(note(...LINES), 10, shape);
    a.select([1, 3]);
    a.put("image", { src: "/a.png", alt: "A", title: null });
    const withItem = a.view.state.doc.toJSON();
    a.select([1, 3], [1, 4]);
    a.press("Backspace");
    expect(a.lines()).toEqual(LINES);
    expect(a.undo()).toBe(true);
    expect(a.view.state.doc.toJSON()).toEqual(withItem);
    a.expectMirror();
  });

  it("undoes and redoes with Mod-z, Mod-Shift-z and Mod-y", () => {
    const a = person(note(...LINES), 10, shape);
    const b = person(note(...LINES), 20, shape);
    a.typeAt(0, 7, "!");
    b.typeAt(2, 5, "?");
    exchange(a, b);
    expect(a.lines()).toEqual(["One one!", "Two two two", "Three?"]);
    expect(a.press("z", { ctrlKey: true })).toBe(true);
    expect(a.press("z", { ctrlKey: true })).toBe(false);
    exchange(a, b);
    expect(b.lines()).toEqual(["One one", "Two two two", "Three?"]);
    expect(a.press("y", { ctrlKey: true })).toBe(true);
    exchange(a, b);
    expect(b.lines()).toEqual(["One one!", "Two two two", "Three?"]);
    expect(a.press("z", { ctrlKey: true })).toBe(true);
    expect(a.press("Z", { ctrlKey: true, shiftKey: true, keyCode: 90 })).toBe(true);
    exchange(a, b);
    expect(b.lines()).toEqual(["One one!", "Two two two", "Three?"]);
    a.expectMirror();
    b.expectMirror();
  });

  it("removes an image's title that had no value before it was set, and keeps the text typed before", () => {
    const a = person(
      noteOf(({ sequence }) => {
        sequence.insertEmbed(0, boundary(), {});
        sequence.insert(1, "One", {});
        sequence.insertEmbed(4, element("image", { src: "/a.png", alt: "A" }), {});
      }),
      10,
      shape,
    );
    const title = () => a.view.state.doc.child(0).lastChild!.attrs.title as unknown;
    a.typeAt(0, 3, "x");
    a.view.dispatch(
      a.view.state.tr.setNodeMarkup(5, null, { src: "/a.png", alt: "A", title: "Shown" }),
    );
    expect(title()).toBe("Shown");
    expect(elementsOf(a.sequence, "item")[0]!.attrs).toContain('["title","Shown"]');
    expect(a.undo()).toBe(true);
    expect(a.lines()).toEqual(["Onex"]);
    expect(title()).toBe(null);
    expect(elementsOf(a.sequence, "item")[0]!.attrs).toBe('[["alt","A"],["src","/a.png"]]');
    a.expectMirror();
    expect(a.undo()).toBe(true);
    expect(a.lines()).toEqual(["One"]);
    expect(a.undo()).toBe(false);
    expect(a.redo()).toBe(true);
    expect(a.redo()).toBe(true);
    expect(a.lines()).toEqual(["Onex"]);
    expect(title()).toBe("Shown");
    a.expectMirror();
  });

  it("leaves a heading's level on the boundary when the change to a heading is undone", () => {
    const a = person(note(...LINES), 10, shape);
    a.select([1, 0]);
    a.retype("heading", { level: 2 });
    expect(a.undo()).toBe(true);
    expect(a.blocks()).toEqual(["paragraph", "paragraph", "paragraph"]);
    expect(elementsOf(a.sequence, "boundary")[1]!.attrs).toBe(
      '[["level",2],["path",[]],["type","paragraph"]]',
    );
    const again = a.effects(() => a.retype("heading", { level: 3 }));
    expect(again.made).toEqual({ ...quiet(), attributes: 2 });
    expect(a.blocks()).toEqual(["paragraph", "h3", "paragraph"]);
    a.expectMirror();
  });

  it("keeps a change from someone else out of a person's undo, also one made in their line", () => {
    const a = person(note(...LINES), 10, shape);
    const b = person(note(...LINES), 20, shape);
    b.typeAt(1, 0, ">");
    b.split(1, 5);
    b.select([0, 0], [0, 3]);
    b.toggle("bold");
    exchange(b, a);
    expect(a.history.undoStack).toHaveLength(0);
    expect(a.undo()).toBe(false);
    a.typeAt(1, 1, "x");
    exchange(a, b);
    expect(a.history.undoStack).toHaveLength(1);
    expect(a.undo()).toBe(true);
    expect(a.undo()).toBe(false);
    exchange(a, b);
    expect(a.lines()).toEqual(["One one", ">Two ", "two two", "Three"]);
    expect(a.lettersMarked("bold")).toBe("One");
    expect(b.view.state.doc.toJSON()).toEqual(a.view.state.doc.toJSON());
  });

  it("puts the caret where an undone change was", () => {
    const a = person(note(...LINES), 10, shape);
    a.typeAt(2, 5, "!");
    a.select([0, 0]);
    a.undo();
    expect(a.view.state.selection.from).toBe(a.view.state.doc.content.size - 1);
    a.join(1);
    a.select([1, 2]);
    a.undo();
    expect(a.lines()).toEqual(LINES);
    expect(a.view.state.selection.$from.parentOffset).toBe(0);
    expect(a.view.state.selection.$from.index(0)).toBe(1);
  });
});

describe("a change of the sequence from elsewhere", () => {
  it("keeps the selection around its letters while someone else changes the note around it", () => {
    const a = person(note(...LINES), 10);
    const b = person(note(...LINES), 20);
    a.select([1, 4], [1, 7]);
    b.typeAt(0, 0, "Zero ");
    b.split(0, 5);
    b.typeAt(2, 0, "> ");
    b.join(3);
    exchange(b, a);
    expect(a.lines()).toEqual(["Zero ", "One one", "> Two two twoThree"]);
    const { from, to } = a.view.state.selection;
    expect(a.view.state.doc.textBetween(from, to)).toBe("two");
    a.expectMirror();
  });

  it("keeps the selection around its letters when letters land at both of its ends", () => {
    const a = person(note(...LINES), 10);
    const b = person(note(...LINES), 20);
    a.select([1, 4], [1, 7]);
    b.typeAt(1, 7, "]");
    b.typeAt(1, 4, "[");
    exchange(b, a);
    expect(a.lines()[1]).toBe("Two [two] two");
    const { from, to } = a.view.state.selection;
    expect(a.view.state.doc.textBetween(from, to)).toBe("two");
  });

  it("leaves a caret at the end of its line when someone else presses Enter there", () => {
    const a = person(note(...LINES), 10);
    const b = person(note(...LINES), 20);
    a.select([0, 7]);
    b.split(0, 7);
    b.type("new");
    exchange(b, a);
    expect(a.lines()).toEqual(["One one", "new", "Two two two", "Three"]);
    expect(a.view.state.selection.$from.index(0)).toBe(0);
    expect(a.view.state.selection.$from.parentOffset).toBe(7);
  });

  it("keeps a selected rule selected", () => {
    const rule = () =>
      noteOf(({ sequence }) => {
        sequence.insertEmbed(0, boundary(), {});
        sequence.insert(1, "One", {});
        sequence.insertEmbed(4, boundary({ type: "horizontalRule" }), {});
        sequence.insertEmbed(5, boundary(), {});
        sequence.insert(6, "Two", {});
      });
    const a = person(rule(), 10);
    const b = person(rule(), 20);
    a.view.dispatch(
      a.view.state.tr.setSelection(
        NodeSelection.create(a.view.state.doc, a.view.state.doc.child(0).nodeSize),
      ),
    );
    b.typeAt(0, 0, "Zero ");
    b.split(0, 5);
    exchange(b, a);
    expect(a.view.state.selection.toJSON()).toMatchObject({ type: "node" });
    expect(a.view.state.doc.nodeAt(a.view.state.selection.from)!.type.name).toBe("horizontalRule");
  });

  it("keeps bold that was switched on for the next letter", () => {
    const a = person(note(...LINES), 10);
    const b = person(note(...LINES), 20);
    a.select([1, 3]);
    a.toggle("bold");
    b.typeAt(0, 0, "Zero ");
    exchange(b, a);
    a.type("x");
    expect(a.lettersMarked("bold")).toBe("x");
    expect(a.lines()[1]).toBe("Twox two two");
  });

  it("keeps the nodes of the lines it does not touch", () => {
    const a = person(note(...LINES, "Four", "Five"), 10);
    const b = person(note(...LINES, "Four", "Five"), 20);
    const before = [0, 1, 3, 4].map((line) => a.view.state.doc.child(line));
    b.typeAt(2, 5, "!");
    exchange(b, a);
    for (const [at, line] of [0, 1, 3, 4].entries())
      expect(a.view.state.doc.child(line)).toBe(before[at]);
    a.typeAt(2, 0, "x");
    b.typeAt(4, 0, "y");
    exchange(a, b);
    for (const [at, line] of [0, 1, 3].entries())
      expect(a.view.state.doc.child(line)).toBe(before[at]);
    a.expectMirror();
  });

  it("shows many changes that arrive as one update, as after a reconnect", () => {
    const a = person(note(...LINES), 10);
    const b = person(note(...LINES), 20);
    a.select([2, 1], [2, 4]);
    b.typeAt(0, 0, "Zero ");
    b.split(0, 5);
    b.select([1, 4], [2, 3]);
    b.press("Backspace");
    b.select([2, 0]);
    b.retype("heading", { level: 2 });
    b.select([2, 0], [2, 3]);
    b.toggle("bold");
    b.typeAt(2, 5, "!");
    b.split(1, 2);
    reconnect(b, a);
    a.expectMirror();
    expect(a.view.state.doc.toJSON()).toEqual(b.view.state.doc.toJSON());
    expect(a.lines()).toEqual(["Zero ", "On", "e  two two", "Three!"]);
    const { from, to } = a.view.state.selection;
    expect(a.view.state.doc.textBetween(from, to)).toBe("hre");
  });

  it("reads marks again from the sequence after code is removed here", () => {
    const a = person(note("One two"), 10);
    const b = person(note("One two"), 20);
    a.select([0, 0], [0, 3]);
    a.mark("code");
    b.select([0, 0], [0, 3]);
    b.mark("bold");
    exchange(a, b);
    const marks = (each: Person) =>
      each.view.state.doc.child(0).firstChild!.marks.map((mark) => mark.type.name);
    expect(marks(a)).toEqual(["code"]);
    expect(marks(b)).toEqual(["code"]);
    a.select([0, 0], [0, 3]);
    a.toggle("code");
    expect(marks(a)).toEqual(["bold"]);
    a.expectMirror();
    exchange(a, b);
    expect(marks(b)).toEqual(["bold"]);
  });

  it("shows no mark on an inline item, as the sequence reads", () => {
    const a = person(note(...LINES), 10);
    a.select([1, 3]);
    a.put("hardBreak");
    a.select([1, 0], [1, 6]);
    a.toggle("bold");
    expect(a.view.state.doc.child(1).child(1).marks).toEqual([]);
    expect(a.lettersMarked("bold")).toBe("Two t");
    a.expectMirror();
  });

  it("keeps the caret where a written dispatch left it when the note is then shown again only to drop a mark the format does not keep", () => {
    const a = person(note(...LINES), 10);
    a.select([1, 3]);
    const caret = a.view.state.selection.from;
    const shown = a.shown.count;
    const marked = schema.nodes.hardBreak!.create(null, null, [schema.marks.bold!.create()]);
    a.view.dispatch(a.view.state.tr.replaceSelectionWith(marked, false));
    expect(a.shown.count).toBe(shown + 1);
    expect(a.view.state.doc.child(1).child(1).marks).toEqual([]);
    expect(a.view.state.selection.from).toBe(caret + 1);
    expect(a.sent).toHaveLength(1);
    a.expectMirror();
  });

  it("gives an anchor that stays with its letters through changes and in another editor", () => {
    const a = person(note(...LINES), 10);
    const b = person(note(...LINES), 20);
    a.select([1, 4], [1, 7]);
    const { from, to } = a.view.state.selection;
    const anchors = [from, to].map((pos) => bodySequenceAnchor(a.view.state, pos)!);
    b.typeAt(1, 0, "> ");
    b.join(1);
    b.split(0, 3);
    exchange(b, a);
    a.typeAt(0, 0, "x");
    const [start, end] = anchors.map((anchor) => bodySequenceAnchorPosition(a.view.state, anchor)!);
    expect(a.view.state.doc.textBetween(start!, end!)).toBe("two");
    exchange(a, b);
    const [there, thereEnd] = anchors.map((anchor) =>
      bodySequenceAnchorPosition(b.view.state, anchor)!,
    );
    expect(b.view.state.doc.textBetween(there!, thereEnd!)).toBe("two");
    const lineEnd = a.view.state.doc.child(0).nodeSize - 1;
    const atLineEnd = bodySequenceAnchor(a.view.state, lineEnd)!;
    const atLineStart = bodySequenceAnchor(a.view.state, lineEnd + 2)!;
    expect(bodySequenceAnchorPosition(a.view.state, atLineEnd)).toBe(lineEnd);
    expect(bodySequenceAnchorPosition(a.view.state, atLineStart)).toBe(lineEnd + 2);
  });

  it("applies nothing another plugin adds while the editor shows the note: at its mount, for a change from elsewhere, for an undo", () => {
    const lastLineEmpty = new Plugin({
      appendTransaction(_transactions, _before, state) {
        if (state.doc.lastChild!.content.size === 0) return null;
        return state.tr.insert(state.doc.content.size, schema.nodes.paragraph!.create());
      },
    });
    const a = person(note(...LINES), 10, "bare", [lastLineEmpty]);
    a.expectMirror();
    expect(a.lines()).toEqual(LINES);
    expect(a.sent).toEqual([]);
    const b = person(note(...LINES), 20);
    b.typeAt(2, 5, "F");
    exchange(b, a);
    a.expectMirror();
    expect(a.lines()).toEqual(["One one", "Two two two", "ThreeF"]);
    expect(a.sent).toEqual([]);
    a.select([0, 0]);
    expect(a.lines()).toEqual(["One one", "Two two two", "ThreeF", ""]);
    expect(a.sent).toHaveLength(1);
    a.expectMirror();
    expect(a.undo()).toBe(true);
    expect(a.lines()).toEqual(["One one", "Two two two", "ThreeF"]);
    expect(a.sent).toHaveLength(2);
    a.expectMirror();
  });

  it("shows the sequence again when a host swaps in a state it never read from it", () => {
    const a = person(note(...LINES), 10);
    a.view.updateState(
      EditorState.create({
        schema,
        plugins: a.view.state.plugins,
        doc: schema.topNodeType.createAndFill()!,
      }),
    );
    expect(a.lines()).toEqual(LINES);
    expect(a.sent).toEqual([]);
    a.expectMirror();
  });
});

const CONTAINERS = [
  ["L", "bulletList"],
  ["a", "listItem"],
  ["b", "listItem"],
  ["q", "callout"],
  ["T", "table"],
  ["r", "tableRow"],
  ["c1", "tableCell"],
  ["c2", "tableCell"],
  ["N", "taskList"],
  ["t", "taskItem"],
] as const;

function noteWithContainers(): Uint8Array {
  return noteOf(({ sequence, containers }) => {
    for (const [id, type] of CONTAINERS)
      for (const [key, value] of recordsOfContainer(schema, { id, type, attrs: {} }))
        containers.set(key, value);
    containers.set("q.title", "Careful");
    const line = (path: string[], text: string, attrs: Record<string, unknown> = {}) => {
      sequence.insertEmbed(sequence.length, boundary({ path, ...attrs }), {});
      sequence.insert(sequence.length, text, {});
    };
    line([], "Top");
    line(["L", "a"], "first");
    line(["L", "a"], "more of first");
    line(["L", "b"], "second");
    line(["q"], "inside a callout");
    line(["T", "r", "c1"], "cell one");
    line(["T", "r", "c2"], "cell two");
    line(["N", "t"], "a to-do", { type: "heading", level: 2 });
    line([], "Bottom");
  });
}

const NESTED = [
  "Top",
  "first",
  "more of first",
  "second",
  "inside a callout",
  "cell one",
  "cell two",
  "",
  "a to-do",
  "Bottom",
];

const pathsOf = (a: Person) =>
  elementsOf(a.sequence, "boundary").map((token) =>
    (
      Object.fromEntries(JSON.parse(token.attrs) as [string, unknown][]) as {
        path: string[];
      }
    ).path.join("/"),
  );

describe("a note that has lists, a callout and a table, written by someone else", () => {
  it("shows what the sequence reads as and writes nothing on opening", () => {
    const a = person(noteWithContainers(), 10);
    a.expectMirror();
    expect(a.lines()).toEqual(NESTED);
    expect(a.view.state.doc.childCount).toBe(6);
    expect(a.sent).toEqual([]);
  });

  it("types, marks, splits and joins inside a container, and each new boundary has the container's path", () => {
    const a = person(noteWithContainers(), 10);
    const b = person(noteWithContainers(), 20);
    for (const line of [1, 3, 4, 5, 6, 8])
      expect(a.effects(() => a.typeAt(line, 2, "x"))).toMatchObject({
        made: { ...quiet(), letters: 1 },
        gone: quiet(),
        shown: 0,
      });
    a.select([1, 0], [3, 3]);
    expect(a.effects(() => a.toggle("bold")).made).toEqual({ ...quiet(), formats: 2 });
    expect(a.effects(() => a.split(4, 3))).toMatchObject({ made: BOUNDARY, gone: quiet() });
    expect(a.lines().slice(4, 6)).toEqual(["inx", "side a callout"]);
    expect(pathsOf(a).slice(3, 7)).toEqual(["L/b", "q", "q", "T/r/c1"]);
    expect(a.effects(() => a.join(5)).gone).toEqual(BOUNDARY);
    expect(a.lines()[4]).toBe("inxside a callout");
    expect(a.effects(() => a.split(5, 4)).made).toEqual(BOUNDARY);
    expect(pathsOf(a).slice(5, 8)).toEqual(["T/r/c1", "T/r/c1", "T/r/c2"]);
    a.expectMirror();
    exchange(a, b);
    b.expectMirror();
    expect(b.view.state.doc.toJSON()).toEqual(a.view.state.doc.toJSON());
  });

  it("gives a to-do's added first paragraph a boundary with the item's path when it is typed in", () => {
    const a = person(noteWithContainers(), 10);
    const b = person(noteWithContainers(), 20);
    expect(a.blocks().slice(7, 9)).toEqual(["paragraph", "h2"]);
    const effects = a.effects(() => a.typeAt(7, 0, "x"));
    expect(effects.made).toEqual({ ...BOUNDARY, letters: 1 });
    expect(effects.gone).toEqual(quiet());
    expect(a.lines().slice(7, 9)).toEqual(["x", "a to-do"]);
    expect(pathsOf(a).slice(7, 9)).toEqual(["N/t", "N/t"]);
    a.expectMirror();
    exchange(a, b);
    b.expectMirror();
    expect(a.undo()).toBe(true);
    expect(a.lines().slice(7, 9)).toEqual(["", "a to-do"]);
    a.expectMirror();
  });

  it("writes a join out of a list, a delete across two items and a tick, which undo takes back", () => {
    const a = person(noteWithContainers(), 10);
    const b = person(noteWithContainers(), 20);
    const was = page(noteWithContainers(), 30);
    a.select([3, 0]);
    a.press("Backspace");
    a.select([1, 2], [3, 2]);
    a.press("Backspace");
    let tick = -1;
    a.view.state.doc.descendants((node, pos) => {
      if (node.type.name === "taskItem") tick = pos;
    });
    const item = a.view.state.doc.nodeAt(tick)!;
    a.view.dispatch(a.view.state.tr.setNodeMarkup(tick, null, { ...item.attrs, checked: true }));
    expect(a.sent).toHaveLength(3);
    expect(a.containers.get("t.checked")).toBe(true);
    expect(containerRulesBroken(was.doc, a.doc)).toEqual([]);
    a.expectMirror();
    exchange(a, b);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
    while (a.undo());
    expect(a.lines()).toEqual(NESTED);
    expect(a.containers.get("t.checked")).toBe(false);
    a.expectMirror();
  });

  it("deletes a whole container", () => {
    const a = person(noteWithContainers(), 10);
    const before = a.view.state.doc;
    const list = before.child(1);
    const from = before.child(0).nodeSize;
    const effects = a.effects(() =>
      a.view.dispatch(a.view.state.tr.delete(from, from + list.nodeSize)),
    );
    expect(effects.gone.boundaries).toBe(3);
    expect(effects.made).toEqual(quiet());
    expect(a.lines().slice(0, 2)).toEqual(["Top", "inside a callout"]);
    expect(a.containers.get("L")).toBe("bulletList");
    a.expectMirror();
    expect(a.undo()).toBe(true);
    expect(a.lines()).toEqual(NESTED);
    a.expectMirror();
  });

  it("shows a setting and a list's kind that someone else changes", () => {
    const a = person(noteWithContainers(), 10);
    const writer = page(noteWithContainers(), 30);
    const untouched = a.view.state.doc.child(1);
    writer.doc.transact(() => {
      writer.containers.set("t.checked", true);
      writer.containers.set("q.title", "Now");
    });
    exchange(writer, a);
    expect(a.view.state.doc.child(4).firstChild!.attrs.checked).toBe(true);
    expect(a.view.state.doc.child(2).attrs.title).toBe("Now");
    expect(a.view.state.doc.child(1)).toBe(untouched);
    writer.containers.set("L", "orderedList");
    exchange(writer, a);
    expect(a.view.state.doc.child(1).type.name).toBe("orderedList");
    expect(a.sent).toEqual([]);
    a.expectMirror();
  });

  type Fixture = { name: string; update: string };
  const FIXTURES = JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures", "body-sequence.json"), "utf8"),
  ) as Fixture[];

  it.each(FIXTURES)(
    "shows the stored note with $name, and types at every place in it",
    ({ update }) => {
      const baseline = Buffer.from(update, "base64");
      const a = person(baseline, 10);
      const b = person(baseline, 20);
      a.expectMirror();
      expect(a.sent).toEqual([]);
      const asStored = a.view.state.doc.toJSON();
      const totalPlaces = textPlaces(a.view.state.doc).length;
      const sampleIndices = [
        ...new Set([
          0,
          Math.floor(totalPlaces / 3),
          Math.floor((2 * totalPlaces) / 3),
          totalPlaces - 1,
        ]),
      ].filter((index) => index >= 0 && index < totalPlaces);
      let typed = 0;
      for (const index of sampleIndices) {
        const place = textPlaces(a.view.state.doc)[index];
        if (!place) break;
        a.view.dispatch(
          a.view.state.tr.setSelection(
            TextSelection.create(a.view.state.doc, place.pos + place.size),
          ),
        );
        a.type("x");
        a.expectMirror();
        expect(textPlaces(a.view.state.doc)[index]!.size).toBe(place.size + 1);
        a.view.dispatch(
          a.view.state.tr.setSelection(TextSelection.create(a.view.state.doc, place.pos)),
        );
        a.type("y");
        a.expectMirror();
        typed += 1;
      }
      expect(typed).toBeGreaterThan(0);
      exchange(a, b);
      b.expectMirror();
      expect(b.view.state.doc.toJSON()).toEqual(a.view.state.doc.toJSON());
      while (a.undo());
      a.expectMirror();
      exchange(a, b);
      b.expectMirror();
      expect(b.view.state.doc.toJSON()).toEqual(asStored);
    },
  );
});

describe("letters that are two units long", () => {
  const FACE = String.fromCodePoint(0x1f600);

  it("refuses to delete, split, type or format between the two units of one", () => {
    const a = person(note(`a${FACE}b`), 10);
    const inside = 3;
    const before = a.view.state.doc;
    a.view.dispatch(a.view.state.tr.delete(inside - 1, inside));
    a.view.dispatch(a.view.state.tr.delete(inside, inside + 1));
    a.view.dispatch(a.view.state.tr.split(inside));
    a.view.dispatch(a.view.state.tr.insertText("x", inside));
    a.view.dispatch(a.view.state.tr.addMark(1, inside, schema.marks.bold!.create()));
    expect(a.view.state.doc).toBe(before);
    expect(a.sent).toEqual([]);
    const whole = a.effects(() => a.view.dispatch(a.view.state.tr.delete(2, 4)));
    expect(whole.goneLetters).toBe(FACE);
    expect(a.lines()).toEqual(["ab"]);
    a.expectMirror();
  });

  it("refuses to put in half of one, or its two halves with a mark between them, which a peer would read as other letters, and puts in a whole one", () => {
    const a = person(note("ab"), 10);
    const b = person(note("ab"), 20);
    const before = a.view.state.doc;
    const [high, low] = [FACE[0]!, FACE[1]!];
    a.view.dispatch(a.view.state.tr.insertText(high, 2));
    a.view.dispatch(a.view.state.tr.insertText(low, 2));
    a.view.dispatch(
      a.view.state.tr.replaceWith(2, 2, [
        schema.text(high, [schema.marks.bold!.create()]),
        schema.text(low),
      ]),
    );
    expect(a.view.state.doc).toBe(before);
    expect(a.sent).toEqual([]);
    a.view.dispatch(a.view.state.tr.insertText(FACE, 2));
    exchange(a, b);
    for (const each of [a, b]) {
      each.expectMirror();
      expect(each.lines()).toEqual([`a${FACE}b`]);
    }
  });

  const link = (href: string) => schema.marks.link!.create({ href });
  const math = (tex: string) => schema.nodes.mathBlock!.create({ tex });
  const image = (alt: string) => schema.nodes.image!.create({ src: "/a.png", alt });
  const inlineMath = (tex: string) => schema.nodes.mathInline!.create({ tex });
  type Attributed = (tr: Transaction, value: string) => Transaction;
  it.each<[string, Attributed]>([
    ["a math block's tex as it is put in", (tr, value) => tr.insert(0, math(value))],
    [
      "a math block's tex as it is changed",
      (tr, value) => tr.setNodeAttribute(tr.doc.content.size - 1, "tex", value),
    ],
    ["an image's alt as it is put in", (tr, value) => tr.insert(1, image(value))],
    [
      "an inline formula's tex as it is changed",
      (tr, value) => tr.setNodeAttribute(5, "tex", value),
    ],
    [
      "a code block's language",
      (tr, value) => tr.setBlockType(1, 1, schema.nodes.codeBlock!, { language: value }),
    ],
    ["a link's href put on letters", (tr, value) => tr.addMark(3, 5, link(value))],
    [
      "a link's href on letters put in",
      (tr, value) => tr.insert(2, schema.text("x", [link(value)])),
    ],
  ])(
    "refuses half of one in %s, says it cannot be written, and writes a whole one",
    (_name, change) => {
      const start = (a: Person) => {
        const { tr } = a.view.state;
        tr.insert(4, inlineMath("x")).insert(2, image("x"));
        a.view.dispatch(tr.insert(tr.doc.content.size, math("x")));
      };
      const told: string[] = [];
      const a = editorOn(page(note("abcd"), 10), "bare", [], [], {
        unwritten: (why) => told.push(why),
      });
      const b = person(note("abcd"), 20);
      start(a);
      exchange(a, b);
      const before = a.view.state.doc;
      a.view.dispatch(change(a.view.state.tr, FACE[0]!));
      a.view.dispatch(change(a.view.state.tr, FACE[1]!));
      expect(a.view.state.doc).toBe(before);
      expect(a.sent).toEqual([]);
      expect(told).toEqual(["unwritable", "unwritable"]);
      a.expectMirror();
      const whole = change(a.view.state.tr, FACE);
      a.view.dispatch(whole);
      expect(told).toHaveLength(2);
      exchange(a, b);
      for (const each of [a, b]) {
        each.expectMirror();
        expect(each.view.state.doc.toJSON()).toEqual(whole.doc.toJSON());
      }
    },
  );
});

describe("formatting items Yjs would delete on its own", () => {
  const formats = (sequence: Y.Text) => {
    let count = 0;
    for (let item = sequence._start; item !== null; item = item.right)
      if (!item.deleted && item.content instanceof Y.ContentFormat) count += 1;
    return count;
  };

  it.each([
    ["the bold first", [0, 1, 2]],
    ["the delete first", [1, 0, 2]],
    ["the typed letter first", [2, 1, 0]],
  ] as const)(
    "stay, and nobody sends a change of their own, when a word is made bold, deleted and typed in at once, %s",
    (_name, order) => {
      const people = [10, 20, 30].map((clientID) => person(note("One word here"), clientID));
      const [bolder, deleter, typist] = people as [Person, Person, Person];
      bolder.select([0, 4], [0, 8]);
      bolder.toggle("bold");
      deleter.select([0, 4], [0, 8]);
      deleter.press("Backspace");
      typist.typeAt(0, 6, "x");
      const waiting = people.map((each) => each.sent.splice(0));
      for (const from of order)
        for (const update of waiting[from]!)
          people.forEach((to, at) => {
            if (at !== from) to.receive(update);
          });
      for (const each of people) {
        expect(each.sent).toEqual([]);
        each.expectMirror();
        expect(tokensOf(each.sequence)).toEqual(tokensOf(bolder.sequence));
        expect(each.view.state.doc.toJSON()).toEqual(bolder.view.state.doc.toJSON());
        const reopened = declared(99);
        Y.applyUpdate(reopened.doc, Y.encodeStateAsUpdate(each.doc));
        expect(readBodySequence(schema, reopened.doc).toJSON()).toEqual(
          each.view.state.doc.toJSON(),
        );
        reopened.doc.destroy();
      }
      expect(bolder.lines()).toEqual(["One x here"]);
      expect(bolder.lettersMarked("bold")).toBe("x");
    },
  );

  it("are deleted by Yjs through the field the adapter clears, on a document with no adapter", () => {
    const receiveDelete = (keep: boolean) => {
      const bolder = page(note("One word here"), 10);
      const deleter = page(note("One word here"), 20);
      bolder.sequence.format(5, 4, { bold: {} });
      deleter.sequence.delete(5, 4);
      const flags: boolean[] = [];
      bolder.doc.on("afterTransaction", (transaction: Y.Transaction) =>
        flags.push(transaction._needFormattingCleanup),
      );
      const release = keep ? keepBodySequenceFormatting(bolder.sequence) : () => {};
      bolder.sent.length = 0;
      for (const update of deleter.sent) bolder.receive(update);
      release();
      return { flags, sent: bolder.sent.length, formats: formats(bolder.sequence) };
    };
    expect(receiveDelete(false)).toEqual({ flags: [true, false], sent: 1, formats: 1 });
    expect(receiveDelete(true)).toEqual({ flags: [false], sent: 0, formats: 2 });
  });

  it.each(["with no editor", "under an editor"] as const)(
    "are kept %s at no cost for each boundary a change from elsewhere touches: Yjs sorts no events by their place in the note",
    (how) => {
      const base = page(note("one", "two", "three"), 10);
      const peer = page(note("one", "two", "three"), 20);
      const release =
        how === "under an editor"
          ? (editorOn(base), () => {})
          : keepBodySequenceFormatting(base.sequence);
      peer.doc.transact(() => {
        for (const item of peer.sequence.toDelta() as { insert: unknown }[])
          if (item.insert instanceof Y.XmlElement) item.insert.setAttribute("type", "heading");
      });
      const places = vi.spyOn(Y.YEvent.prototype, "path", "get");
      try {
        for (const update of peer.sent) base.receive(update);
        expect(places).not.toHaveBeenCalled();
      } finally {
        places.mockRestore();
      }
      release();
      expect(readBodySequence(schema, base.doc).toString()).toBe(
        'doc(heading("one"), heading("two"), heading("three"))',
      );
    },
  );

  it.each(["with no editor", "under an editor"] as const)(
    "stay when a listener the host registered first throws from afterTransaction, %s: the note's document sends no change of its own",
    (how) => {
      const base = page(note("One word here"), 10);
      const deleter = page(note("One word here"), 20);
      let armed = false;
      base.doc.on("afterTransaction", () => {
        if (!armed) return;
        armed = false;
        throw new Error("the host's listener");
      });
      const release =
        how === "under an editor"
          ? (editorOn(base), () => {})
          : keepBodySequenceFormatting(base.sequence);
      base.sequence.format(5, 4, { bold: {} });
      deleter.sequence.delete(5, 4);
      base.sent.length = 0;
      armed = true;
      expect(() => {
        for (const update of deleter.sent) base.receive(update);
      }).toThrow("the host's listener");
      release();
      expect(base.sent).toEqual([]);
      expect(formats(base.sequence)).toBe(2);
    },
  );

  it("stay under an editor mounted, unmounted and mounted again on a note its host declared", () => {
    const base = page(note("One word here"), 10);
    const deleter = page(note("One word here"), 20);
    declareBodySequence(base.doc);
    editorOn(base).view.destroy();
    const again = editorOn(base);
    base.sequence.format(5, 4, { bold: {} });
    deleter.sequence.delete(5, 4);
    base.sent.length = 0;
    for (const update of deleter.sent) base.receive(update);
    expect(again.lines()).toEqual(["One  here"]);
    expect(base.sent).toEqual([]);
    expect(formats(base.sequence)).toBe(2);
  });
});

describe.each(["bare", "hosted"] as const)("one dispatch of the editor on a %s page", (shape) => {
  const replacesXWithZ = () =>
    new Plugin({
      appendTransaction(transactions, _before, state) {
        if (!transactions.some((transaction) => transaction.getMeta("replaceX") === true))
          return null;
        return state.tr.insertText("Z", 2, 3).setMeta("addToHistory", false);
      },
    });
  const typeX = (a: Person) =>
    a.view.dispatch(a.view.state.tr.insertText("X", 2).setMeta("replaceX", true));

  it("is one update and one undo step, also for what a plugin appended to it outside the history", () => {
    const a = person(note("abc"), 10, shape, [replacesXWithZ()]);
    const peer = page(note("abc"), 20);
    typeX(a);
    expect(a.lines()).toEqual(["aZbc"]);
    expect(a.sent).toHaveLength(1);
    peer.receive(a.sent[0]!);
    expect(readBodySequence(schema, peer.doc).textContent).toBe("aZbc");
    expect(a.history.undoStack).toHaveLength(1);
    expect(a.undo()).toBe(true);
    expect(a.lines()).toEqual(["abc"]);
    expect(a.undo()).toBe(false);
    expect(a.redo()).toBe(true);
    expect(a.lines()).toEqual(["aZbc"]);
    a.expectMirror();
  });

  it("is not undoable when every transaction in it is kept out of the history", () => {
    const a = person(note("abc"), 10, shape);
    a.view.dispatch(a.view.state.tr.insertText("Q", 1).setMeta("addToHistory", false));
    expect(a.lines()).toEqual(["Qabc"]);
    expect(a.sent).toHaveLength(1);
    expect(a.history.undoStack).toHaveLength(0);
    expect(a.undo()).toBe(false);
    expect(a.lines()).toEqual(["Qabc"]);
    a.expectMirror();
  });

  it("loses nothing when a change from someone else arrives while its update is sent", () => {
    const a = person(note("abc"), 10, shape, [replacesXWithZ()]);
    const b = person(note("abc"), 20, shape);
    b.typeAt(0, 0, "!");
    const fromPeer = b.sent.splice(0);
    let delivered = false;
    a.doc.on("update", () => {
      if (delivered) return;
      delivered = true;
      for (const update of fromPeer) a.receive(update);
    });
    typeX(a);
    exchange(a, b);
    for (const each of [a, b]) {
      each.expectMirror();
      expect(each.lines()).toEqual(["!aZbc"]);
    }
    expect(tokensOf(b.sequence)).toEqual(tokensOf(a.sequence));
  });

  it("is written whole when the editor is destroyed while its update is sent", () => {
    const a = person(note("abc"), 10, shape, [replacesXWithZ()]);
    const b = person(note("abc"), 20, shape);
    let destroyed = false;
    a.doc.on("update", () => {
      if (destroyed) return;
      destroyed = true;
      a.view.destroy();
    });
    typeX(a);
    expect(readBodySequence(schema, a.doc).textContent).toBe("aZbc");
    for (const update of a.sent.splice(0)) b.receive(update);
    b.expectMirror();
    expect(b.lines()).toEqual(["aZbc"]);
  });

  it("writes nothing and takes no undo step for a step that leaves the document as it was", () => {
    const a = person(noteOfLines([stored(CODE, "ab", HARD_BREAK, "cd")]), 10, shape);
    a.typeAt(1, 3, "!");
    expect(a.lines()).toEqual(["ab", "cd!"]);
    const before = a.view.state.doc;
    const steps = a.history.undoStack.length;
    a.view.dispatch(a.view.state.tr.setSelection(TextSelection.create(before, 3, 5)));
    const effects = a.effects(() => expect(a.press("Delete")).toBe(true));
    expect(effects).toMatchObject({ made: quiet(), gone: quiet(), other: 0, shown: 0 });
    expect(a.view.state.doc.eq(before)).toBe(true);
    expect(a.history.undoStack).toHaveLength(steps);
    expect(a.undo()).toBe(true);
    expect(a.lines()).toEqual(["ab", "cd"]);
    a.expectMirror();
  });

  it("gives a line with no boundary its boundary for an attribute step that sets the value already there: the note reads the same, and undo has no step", () => {
    const lines = [stored(CODE, "ab", WIKILINK, "cd")];
    const a = person(noteOfLines(lines), 10, shape);
    const b = person(noteOfLines(lines), 20, shape);
    const before = a.view.state.doc;
    const link = textPlaces(before)[1]!.pos;
    expect(before.nodeAt(link)!.attrs.target).toBe("Page");
    a.view.dispatch(a.view.state.tr.setNodeAttribute(link, "target", "Page"));
    expect(a.boundaryIds()).toHaveLength(2);
    expect(a.sent).toHaveLength(1);
    expect(a.history.undoStack).toHaveLength(0);
    expect(a.undo()).toBe(false);
    exchange(a, b);
    for (const each of [a, b]) {
      each.expectMirror();
      expect(each.view.state.doc.eq(before)).toBe(true);
    }
  });
});

describe("an anchor", () => {
  it("is not given while the editor's document is ahead of what the sequence reads as, which a plugin in front of the adapter sees inside a dispatch", () => {
    const asked: (Y.RelativePosition | null)[] = [];
    let asks = false;
    const inFront = new Plugin({
      view: () => ({
        update(view) {
          if (asks) asked.push(bodySequenceAnchor(view.state, 3));
        },
      }),
    });
    const a = person(note("abc"), 10, "bare", [], [inFront]);
    a.select([0, 0]);
    asks = true;
    a.type("x");
    asks = false;
    expect(asked).toEqual([null]);
    expect(a.lines()).toEqual(["xabc"]);
    const anchor = bodySequenceAnchor(a.view.state, 3);
    expect(anchor).not.toBeNull();
    expect(bodySequenceAnchorPosition(a.view.state, anchor!)).toBe(3);
  });

  it("stays in a list item's added paragraph when someone types there", () => {
    const item = () => noteOfLines([stored({ type: "heading", level: 2, ...IN_ITEM }, "Title")]);
    const a = person(item(), 10);
    const b = person(item(), 20);
    expect(a.view.state.doc.toString()).toBe(
      'doc(bulletList(listItem(paragraph, heading("Title"))))',
    );
    const anchor = bodySequenceAnchor(a.view.state, 3)!;
    expect(bodySequenceAnchorPosition(a.view.state, anchor)).toBe(3);
    a.view.dispatch(a.view.state.tr.insertText("!", 3));
    expect(a.view.state.doc.toString()).toBe(
      'doc(bulletList(listItem(paragraph("!"), heading("Title"))))',
    );
    expect(bodySequenceAnchorPosition(a.view.state, anchor)).toBe(4);
    exchange(a, b);
    expect(bodySequenceAnchorPosition(b.view.state, anchor)).toBe(4);
  });

  it("reads the association a caller gives by its sign alone", () => {
    const a = person(noteOfLines([stored(CODE, "ab", HARD_BREAK, "cd")]), 10);
    const resolved = (pos: number, assoc?: number) =>
      bodySequenceAnchorPosition(a.view.state, bodySequenceAnchor(a.view.state, pos, assoc)!);
    for (const assoc of [undefined, 0, 1, 2, 7]) {
      expect(resolved(3, assoc)).toBe(3);
      expect(resolved(5, assoc)).toBe(5);
    }
    expect(resolved(3, -1)).toBe(3);
    expect(resolved(5, -1)).toBe(3);
    expect(resolved(6, 1)).toBe(6);
  });
});
const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;

describe.each(["bare", "hosted"] as const)(
  "on a %s page, a dispatch while Yjs tells of a transaction",
  (shape) => {
    it("is refused, so a change taken from a peer in the update callback cannot bisect a letter", () => {
      const start = `a${String.fromCodePoint(0x1f600)}bc`;
      const a = person(note(start), 10, shape);
      const b = person(note(start), 20, shape);
      b.typeAt(0, 0, "!");
      const fromPeer = b.sent.splice(0);
      let delivered = false;
      a.doc.on("update", () => {
        if (delivered) return;
        delivered = true;
        for (const update of fromPeer) a.receive(update);
        a.view.dispatch(a.view.state.tr.insertText("Y", 5));
      });
      a.view.dispatch(a.view.state.tr.insertText("X", 2));
      exchange(a, b);
      for (const each of [a, b]) {
        each.expectMirror();
        expect(each.lines()).toEqual([`!aX${String.fromCodePoint(0x1f600)}bc`]);
        expect(loneSurrogate.test(each.sequence.toString())).toBe(false);
      }
      a.typeAt(0, 3, "Y");
      expect(a.lines()).toEqual([`!aXY${String.fromCodePoint(0x1f600)}bc`]);
      a.expectMirror();
    });

    it("is refused from afterTransaction, so no peer reads a state the writer never showed", () => {
      const a = person(note("abc"), 10, shape);
      const peer = page(note("abc"), 20);
      let replaced = false;
      a.doc.on("afterTransaction", () => {
        if (replaced) return;
        replaced = true;
        a.view.dispatch(a.view.state.tr.insertText("Z", 2, 3));
      });
      a.view.dispatch(a.view.state.tr.insertText("X", 2));
      const seen = a.sent.map((update) => {
        peer.receive(update);
        return readBodySequence(schema, peer.doc).textContent;
      });
      expect(replaced).toBe(true);
      expect(seen).toEqual(["aXbc"]);
      expect(a.lines()).toEqual(["aXbc"]);
      a.expectMirror();
    });

    it("refuses an undo asked for from Yjs's update callback or inside an open Yjs transaction, so the redo is not lost", () => {
      const a = person(note("ab"), 10, shape);
      let fromUpdate: boolean | null = null;
      a.doc.on("update", () => {
        fromUpdate ??= a.undo();
      });
      a.typeAt(0, 1, "X");
      expect(fromUpdate).toBe(false);
      expect(a.lines()).toEqual(["aXb"]);
      let inside = true;
      a.doc.transact(() => {
        inside = a.undo();
      });
      expect(inside).toBe(false);
      expect(a.lines()).toEqual(["aXb"]);
      expect(a.undo()).toBe(true);
      expect(a.lines()).toEqual(["ab"]);
      let redoInside = true;
      a.doc.transact(() => {
        redoInside = a.redo();
      });
      expect(redoInside).toBe(false);
      expect(a.redo()).toBe(true);
      expect(a.lines()).toEqual(["aXb"]);
      a.expectMirror();
    });

    it("writes what a plugin dispatches from its own view update with the edit that caused it", () => {
      let added = false;
      const addsYAtEnd = new Plugin({
        view: () => ({
          update(view) {
            if (added || !view.state.doc.textContent.includes("X")) return;
            added = true;
            view.dispatch(
              view.state.tr
                .insertText("Y", view.state.doc.content.size - 1)
                .setMeta("addToHistory", false),
            );
          },
        }),
      });
      const a = person(note("abc"), 10, shape, [], [addsYAtEnd]);
      a.view.dispatch(a.view.state.tr.insertText("X", 2));
      expect(a.lines()).toEqual(["aXbcY"]);
      expect(a.sent).toHaveLength(1);
      expect(a.history.undoStack).toHaveLength(1);
      a.expectMirror();
      expect(a.undo()).toBe(true);
      expect(a.lines()).toEqual(["abc"]);
      expect(a.undo()).toBe(false);
    });
  },
);
describe.each(["bare", "hosted"] as const)("on a %s page, two editors on one document", (shape) => {
  it("keeps their histories apart when each has its own: neither undoes the other's letter", () => {
    const base = page(note("ab"), 10, shape);
    const a = editorOn(base, shape);
    const b = editorOn(base, shape);
    a.typeAt(0, 1, "A");
    b.typeAt(0, 2, "B");
    expect(a.lines()).toEqual(["aABb"]);
    expect(a.undo()).toBe(true);
    expect(b.lines()).toEqual(["aBb"]);
    expect(a.undo()).toBe(false);
    expect(b.undo()).toBe(true);
    expect(a.lines()).toEqual(["ab"]);
    expect(b.undo()).toBe(false);
    expect(a.redo()).toBe(true);
    expect(b.redo()).toBe(true);
    for (const each of [a, b]) {
      each.expectMirror();
      expect(each.lines()).toEqual(["aABb"]);
    }
  });

  it("shares undo when both are given one history, as two panes on one note are", () => {
    const base = page(note("ab"), 10, shape);
    const history = createBodySequenceHistory(base.doc, { captureTimeout: 0 });
    onStop(() => history.destroy());
    const a = editorOn(base, shape, [], [], { history });
    const b = editorOn(base, shape, [], [], { history });
    a.typeAt(0, 1, "A");
    b.typeAt(0, 2, "B");
    expect(history.undoStack).toHaveLength(2);
    expect(a.undo()).toBe(true);
    for (const each of [a, b]) expect(each.lines()).toEqual(["aAb"]);
    expect(b.undo()).toBe(true);
    for (const each of [a, b]) expect(each.lines()).toEqual(["ab"]);
    expect(a.undo()).toBe(false);
    expect(b.redo()).toBe(true);
    expect(a.redo()).toBe(true);
    for (const each of [a, b]) {
      each.expectMirror();
      expect(each.lines()).toEqual(["aABb"]);
    }
  });

  it.each([
    [
      "that createBodySequenceHistory did not make",
      (base: Page) => new Y.UndoManager(base.sequence),
      "createBodySequenceHistory",
    ],
    [
      "of another note",
      () => createBodySequenceHistory(page(note("cd"), 20, shape).doc),
      "of this note",
    ],
  ])(
    "takes no history %s, and leaves nothing listening to the note and no mount on the page",
    (_name, make, message) => {
      const mounts = window.document.body.childElementCount;
      const base = page(note("ab"), 10, shape);
      const history = make(base);
      onStop(() => history.destroy());
      const listening = () => base.doc._observers.get("afterTransaction")?.size ?? 0;
      const before = listening();
      expect(() => editorOn(base, shape, [], [], { history })).toThrow(message);
      expect(listening()).toBe(before);
      stopEveryone();
      expect(window.document.body.childElementCount).toBe(mounts);
    },
  );
});
