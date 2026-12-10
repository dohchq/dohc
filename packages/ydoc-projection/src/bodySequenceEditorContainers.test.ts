// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { NodeRange, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { type BodySequenceUnwritten } from "./bodySequenceEditor.js";
import {
  editorOn,
  elementsOf,
  exchange,
  note,
  page,
  person,
  schema,
  stopEveryone,
  type Person,
} from "./bodySequenceTestSupport.js";
import { containerRulesBroken } from "./bodySequenceEditorTestSupport.js";
import { noteIn, type Frame } from "./bodySequenceEditorPlaySupport.js";

afterEach(stopEveryone);

const pathsOf = (a: Person) =>
  elementsOf(a.sequence, "boundary").map(
    (token) =>
      (Object.fromEntries(JSON.parse(token.attrs) as [string, unknown][]) as { path: string[] })
        .path,
  );

const toldOf = (baseline: Uint8Array, clientID = 10) => {
  const told: BodySequenceUnwritten[] = [];
  const a = editorOn(page(baseline, clientID), "bare", [], [], {
    unwritten: (why) => told.push(why),
  });
  return { a, told };
};

const quotes = (count: number) =>
  Array.from({ length: count }, () => ({ type: schema.nodes.blockquote! }));

const posOfChild = (doc: ProseMirrorNode, index: number) => {
  let pos = 0;
  for (let at = 0; at < index; at++) pos += doc.child(at).nodeSize;
  return pos;
};

describe("containers the editor writes", () => {
  it("changes the title of one of two callouts that share an id, and leaves the other as it was", () => {
    const baseline = noteIn(
      [["C", "callout", { title: "Same" }]],
      [
        [["C"], "one"],
        [[], "between"],
        [["C"], "two"],
      ],
    );
    const a = person(baseline, 10);
    const b = person(baseline, 20);
    const titles = () => [0, 2].map((at) => a.view.state.doc.child(at).attrs.title as string);
    expect(titles()).toEqual(["Same", "Same"]);
    const lower = posOfChild(a.view.state.doc, 2);
    a.view.dispatch(a.view.state.tr.setNodeAttribute(lower, "title", "Mine"));
    expect(a.sent).toHaveLength(1);
    expect(titles()).toEqual(["Same", "Mine"]);
    a.expectMirror();
    expect(containerRulesBroken(page(baseline, 30).doc, a.doc)).toEqual([]);
    exchange(a, b);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
    expect(a.undo()).toBe(true);
    expect(titles()).toEqual(["Same", "Same"]);
    a.expectMirror();
  });

  it("changes the title of a callout inside another that starts at the same line, and keeps each callout's id", () => {
    const baseline = noteIn(
      [
        ["O", "callout", { title: "Outer" }],
        ["I", "callout", { title: "Inner" }],
      ],
      [
        [["O", "I"], "one"],
        [["O"], "two"],
      ],
    );
    const a = person(baseline, 10);
    const inner = 1;
    expect(a.view.state.doc.nodeAt(inner)!.attrs.title).toBe("Inner");
    a.view.dispatch(a.view.state.tr.setNodeAttribute(inner, "title", "Mine"));
    expect(a.sent).toHaveLength(1);
    expect(pathsOf(a)).toEqual([["O", "I"], ["O"]]);
    expect(a.view.state.doc.child(0).attrs.title).toBe("Outer");
    expect(a.view.state.doc.nodeAt(inner)!.attrs.title).toBe("Mine");
    a.expectMirror();
  });

  it("writes a quote around lines that hold a list item's added paragraph far from both ends, and gives that paragraph its boundary first", () => {
    const baseline = noteIn(
      [
        ["L", "bulletList"],
        ["I", "listItem"],
      ],
      [
        [[], "a"],
        [[], "b"],
        [["L", "I"], "T", { type: "heading", level: 2 }],
        [[], "d"],
        [[], "e"],
      ],
    );
    const a = person(baseline, 10);
    const b = person(baseline, 20);
    expect(a.view.state.doc.child(2).toString()).toBe(
      'bulletList(listItem(paragraph, heading("T")))',
    );
    const { doc } = a.view.state;
    a.view.dispatch(
      a.view.state.tr.wrap(new NodeRange(doc.resolve(0), doc.resolve(doc.content.size), 0), [
        { type: schema.nodes.blockquote! },
      ]),
    );
    expect(a.view.state.doc.toString()).toBe(
      'doc(blockquote(paragraph("a"), paragraph("b"), bulletList(listItem(paragraph, heading("T"))), paragraph("d"), paragraph("e")))',
    );
    expect(a.sent).toHaveLength(2);
    const [quote] = pathsOf(a)[0]!;
    expect(pathsOf(a)).toEqual([
      [quote],
      [quote],
      [quote, "L", "I"],
      [quote, "L", "I"],
      [quote],
      [quote],
    ]);
    a.expectMirror();
    exchange(a, b);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
    while (a.undo());
    expect(a.view.state.doc.eq(person(baseline, 30).view.state.doc)).toBe(true);
    a.expectMirror();
  });

  it("refuses a dispatch whose later step nests a line 65 deep, and writes none of its steps", () => {
    const { a, told } = toldOf(note("> quoted", "after"));
    const tr = a.view.state.tr.delete(1, 3);
    tr.wrap(tr.doc.resolve(1).blockRange()!, quotes(65));
    a.view.dispatch(tr);
    expect(told).toEqual(["unwritable"]);
    expect(a.sent).toEqual([]);
    expect(a.lines()).toEqual(["> quoted", "after"]);
    a.expectMirror();
  });

  it("writes a line nested 64 deep", () => {
    const { a, told } = toldOf(note("deep", "after"));
    a.view.dispatch(a.view.state.tr.wrap(a.view.state.doc.resolve(1).blockRange()!, quotes(64)));
    expect(told).toEqual([]);
    expect(pathsOf(a)[0]).toHaveLength(64);
    a.expectMirror();
  });

  it("refuses a change the room would refuse, and writes none of it", () => {
    const ids = Array.from({ length: 60 }, (_, at) => `q${String(at)}`);
    const baseline = noteIn(
      ids.map((id) => [id, "blockquote"] as Frame),
      [[ids, "deep"]],
    );
    const { a, told } = toldOf(baseline);
    const lines = Array.from({ length: 1_700 }, () =>
      schema.nodes.paragraph!.create(null, schema.text("x")),
    );
    const end = a.view.state.doc.content.size - 60;
    a.view.dispatch(a.view.state.tr.insert(end, lines));
    expect(told).toEqual(["unwritable"]);
    expect(a.sent).toEqual([]);
    expect(a.lines()).toEqual(["deep"]);
    a.expectMirror();
  });

  it("writes an ordered list's first number, which someone else reads and undo takes back", () => {
    const baseline = noteIn(
      [
        ["L", "orderedList"],
        ["I", "listItem"],
        ["J", "listItem"],
      ],
      [
        [["L", "I"], "one"],
        [["L", "J"], "two"],
      ],
    );
    const a = person(baseline, 10);
    const b = person(baseline, 20);
    a.view.dispatch(a.view.state.tr.setNodeAttribute(0, "start", 9));
    expect(a.sent).toHaveLength(1);
    expect(a.containers.get("L.start")).toBe(9);
    a.expectMirror();
    exchange(a, b);
    expect(b.view.state.doc.child(0).attrs.start).toBe(9);
    expect(a.undo()).toBe(true);
    expect(a.containers.get("L.start")).toBe(1);
    a.expectMirror();
  });

  it("ticks a to-do as the editors do, writing only its record, which someone else reads and undo takes back", () => {
    const baseline = noteIn(
      [
        ["T", "taskList"],
        ["I", "taskItem"],
        ["J", "taskItem"],
        ["K", "taskItem"],
      ],
      [
        [["T", "I"], "one"],
        [["T", "J"], "two"],
        [["T", "K"], "three"],
      ],
    );
    const a = person(baseline, 10);
    const b = person(baseline, 20);
    const ticks = (one: Person) =>
      [0, 1, 2].map((at) => one.view.state.doc.child(0).child(at).attrs.checked as boolean);
    const pos = 1 + a.view.state.doc.child(0).child(0).nodeSize;
    const { attrs } = a.view.state.doc.nodeAt(pos)!;
    const sequenceBefore = Y.encodeStateVector(a.doc);
    a.view.dispatch(a.view.state.tr.setNodeMarkup(pos, undefined, { ...attrs, checked: true }));
    expect(a.sent).toHaveLength(1);
    expect(ticks(a)).toEqual([false, true, false]);
    expect(a.containers.get("J.checked")).toBe(true);
    const written = Y.decodeUpdate(Y.encodeStateAsUpdate(a.doc, sequenceBefore)).structs;
    expect(written).toHaveLength(1);
    a.expectMirror();
    exchange(a, b);
    expect(ticks(b)).toEqual([false, true, false]);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
    expect(a.undo()).toBe(true);
    expect(ticks(a)).toEqual([false, false, false]);
    a.expectMirror();
  });

  it("gives no boundary to the added paragraph of an item whose first stored line sits deeper in it, when a change elsewhere moves neither", () => {
    const baseline = noteIn(
      [
        ["L", "bulletList"],
        ["I", "listItem"],
        ["Q", "blockquote"],
      ],
      [
        [[], "top"],
        [["L", "I", "Q"], "x"],
      ],
    );
    const a = person(baseline, 10);
    expect(a.view.state.doc.child(1).toString()).toBe(
      'bulletList(listItem(paragraph, blockquote(paragraph("x"))))',
    );
    const boundaries = a.boundaryIds().length;
    a.view.dispatch(a.view.state.tr.wrap(a.view.state.doc.resolve(1).blockRange()!, quotes(1)));
    expect(a.sent).toHaveLength(1);
    expect(a.boundaryIds()).toHaveLength(boundaries);
    a.expectMirror();
  });

  it("keeps a callout's id when it is lifted out of the quote it was alone in", () => {
    const baseline = noteIn(
      [
        ["Q", "blockquote"],
        ["C", "callout", { title: "T" }],
      ],
      [[["Q", "C"], "x"]],
    );
    const a = person(baseline, 10);
    const { doc } = a.view.state;
    const callout = doc.child(0).child(0);
    a.view.dispatch(
      a.view.state.tr.lift(new NodeRange(doc.resolve(1), doc.resolve(1 + callout.nodeSize), 1), 0),
    );
    expect(a.view.state.doc.toString()).toBe('doc(callout(paragraph("x")))');
    expect(pathsOf(a)).toEqual([["C"]]);
    expect(a.containers.get("C.title")).toBe("T");
    a.expectMirror();
  });

  it("keeps the inner callout's id when it is lifted out of the outer one and given a new title", () => {
    const baseline = noteIn(
      [
        ["C1", "callout", { title: "One" }],
        ["C2", "callout", { title: "Two" }],
      ],
      [[["C1", "C2"], "x"]],
    );
    const a = person(baseline, 10);
    const { doc } = a.view.state;
    const inner = doc.child(0).child(0);
    const tr = a.view.state.tr.lift(
      new NodeRange(doc.resolve(1), doc.resolve(1 + inner.nodeSize), 1),
      0,
    );
    a.view.dispatch(tr.setNodeMarkup(0, undefined, { ...tr.doc.child(0).attrs, title: "Lifted" }));
    expect(pathsOf(a)).toEqual([["C2"]]);
    expect(a.containers.get("C2.title")).toBe("Lifted");
    expect(a.containers.get("C1.title")).toBe("One");
    a.expectMirror();
  });

  it("gives a new id to a quote put back around a line lifted out of it, when the same write types in the line still in the quote", () => {
    const a = person(
      noteIn(
        [["Q", "blockquote"]],
        [
          [["Q"], "a"],
          [["Q"], "b"],
        ],
      ),
      10,
    );
    let state = a.view.state;
    state = state.apply(state.tr.lift(state.doc.resolve(2).blockRange()!, 0));
    state = state.apply(state.tr.insertText("!", state.doc.child(0).nodeSize + 3));
    state = state.apply(state.tr.wrap(state.doc.resolve(1).blockRange()!, quotes(1)));
    a.view.updateState(state);
    expect(a.lines()).toEqual(["a", "b!"]);
    const [first, second] = pathsOf(a);
    expect(second).toEqual(["Q"]);
    expect(first).toHaveLength(1);
    expect(first![0]).toMatch(/^[0-9a-f]{32}$/);
    a.expectMirror();
  });

  it("gives the containers two people make at once ids of their own, made at random", () => {
    const baseline = note("one", "two");
    const a = person(baseline, 10);
    const b = person(baseline, 20);
    for (const each of [a, b])
      each.view.dispatch(
        each.view.state.tr.wrap(each.view.state.doc.resolve(1).blockRange()!, quotes(1)),
      );
    const [ofA] = pathsOf(a)[0]!;
    const [ofB] = pathsOf(b)[0]!;
    expect(ofA).toMatch(/^[0-9a-f]{32}$/);
    expect(ofB).toMatch(/^[0-9a-f]{32}$/);
    expect(ofA).not.toBe(ofB);
    exchange(a, b);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
    a.expectMirror();
  });

  it("writes a quote around two quotes that share an id, and both keep it", () => {
    const baseline = noteIn(
      [["Q", "blockquote"]],
      [
        [["Q"], "a"],
        [[], "b"],
        [["Q"], "c"],
      ],
    );
    const { a, told } = toldOf(baseline);
    const b = person(baseline, 20);
    const was = page(Y.encodeStateAsUpdate(a.doc), 30);
    const { doc } = a.view.state;
    a.view.dispatch(
      a.view.state.tr.wrap(
        doc.resolve(1).blockRange(doc.resolve(doc.content.size - 1))!,
        quotes(1),
      ),
    );
    expect(told).toEqual([]);
    expect(a.view.state.doc.toString()).toBe(
      'doc(blockquote(blockquote(paragraph("a")), paragraph("b"), blockquote(paragraph("c"))))',
    );
    const [[outer]] = pathsOf(a) as [string[]];
    expect(outer).toMatch(/^[0-9a-f]{32}$/);
    expect(pathsOf(a)).toEqual([[outer, "Q"], [outer], [outer, "Q"]]);
    expect(containerRulesBroken(was.doc, a.doc)).toEqual([]);
    exchange(a, b);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
    a.expectMirror();
    a.undo();
    expect(pathsOf(a)).toEqual([["Q"], [], ["Q"]]);
  });

  it("refuses a callout title with half a surrogate pair, and writes nothing", () => {
    const { a, told } = toldOf(noteIn([["C", "callout"]], [[["C"], "x"]]));
    a.view.dispatch(a.view.state.tr.setNodeAttribute(0, "title", "\ud800"));
    expect(told).toEqual(["unwritable"]);
    expect(a.sent).toEqual([]);
    expect(a.containers.get("C.title")).toBe("");
    a.expectMirror();
  });
});

describe("a dispatch the editor writes whole or not at all", () => {
  const refusedWhole = (a: Person, told: BodySequenceUnwritten[], lines: string[]) => {
    expect(told).toEqual(["unwritable"]);
    expect(a.sent).toEqual([]);
    expect(a.lines()).toEqual(lines);
    a.expectMirror();
  };

  it.each(["", "!"])(
    "deletes the line between two quotes that share an id, with a list item's added paragraph further in the lower one, and types %j after, all in one write",
    (typed) => {
      const baseline = noteIn(
        [
          ["Q", "blockquote"],
          ["L", "bulletList"],
          ["I", "listItem"],
        ],
        [
          [["Q"], "a"],
          [[], "b"],
          [["Q"], "c"],
          [["Q"], "d"],
          [["Q"], "e"],
          [["Q", "L", "I"], "T", { type: "heading", level: 2 }],
        ],
      );
      const { a, told } = toldOf(baseline);
      const b = person(baseline, 20);
      const was = page(Y.encodeStateAsUpdate(a.doc), 30);
      const { doc } = a.view.state;
      const from = doc.child(0).nodeSize;
      const tr = a.view.state.tr.delete(from, from + doc.child(1).nodeSize);
      if (typed) tr.insertText(typed, 2);
      a.view.dispatch(tr);
      expect(told).toEqual([]);
      expect(a.sent).toHaveLength(2);
      expect(a.view.state.doc.childCount).toBe(2);
      expect(a.lines()).toEqual([`${typed}a`, "c", "d", "e", "", "T"]);
      const lower = pathsOf(a)[1]![0]!;
      expect(lower).toMatch(/^[0-9a-f]{32}$/);
      expect(pathsOf(a)).toEqual([
        ["Q"],
        [lower],
        [lower],
        [lower],
        [lower, "L", "I"],
        [lower, "L", "I"],
      ]);
      expect(containerRulesBroken(was.doc, a.doc)).toEqual([]);
      a.expectMirror();
      exchange(a, b);
      expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
      expect(a.undo()).toBe(true);
      expect(a.lines()).toEqual(["a", "b", "c", "d", "e", "", "T"]);
      a.expectMirror();
    },
  );

  it("refuses a paste longer than the room takes in one change", () => {
    const { a, told } = toldOf(note("a"));
    a.view.dispatch(a.view.state.tr.insertText("x".repeat(2_200_000), 2));
    refusedWhole(a, told, ["a"]);
  });
});
