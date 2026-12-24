// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { type Node as ProseMirrorNode } from "@tiptap/pm/model";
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
});

describe("a dispatch the editor writes whole or not at all", () => {
  const refusedWhole = (a: Person, told: BodySequenceUnwritten[], lines: string[]) => {
    expect(told).toEqual(["unwritable"]);
    expect(a.sent).toEqual([]);
    expect(a.lines()).toEqual(lines);
    a.expectMirror();
  };

  it("deletes the line between two quotes that share an id, with a list item's added paragraph further in the lower one, all in one write", () => {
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
    a.view.dispatch(a.view.state.tr.delete(from, from + doc.child(1).nodeSize));
    expect(told).toEqual([]);
    expect(a.sent).toHaveLength(2);
    expect(a.view.state.doc.childCount).toBe(2);
    expect(a.lines()).toEqual(["a", "c", "d", "e", "", "T"]);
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
  });

  it("refuses a paste longer than the room takes in one change", () => {
    const { a, told } = toldOf(note("a"));
    a.view.dispatch(a.view.state.tr.insertText("x".repeat(2_200_000), 2));
    refusedWhole(a, told, ["a"]);
  });
});
