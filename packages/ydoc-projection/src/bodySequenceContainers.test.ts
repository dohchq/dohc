import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { getDohcProseMirrorSchema } from "./import-export.js";
import { recordsOfContainer } from "./bodySequenceGrammar.js";
import { readBodySequence } from "./bodySequenceYjs.js";
import { BLOCK_ELEMENT, BODY_CONTAINERS_FIELD, BODY_SEQUENCE_FIELD } from "./bodySequenceStore.js";

const schema = getDohcProseMirrorSchema();
const FIELD = BODY_SEQUENCE_FIELD;
const CONTAINERS = BODY_CONTAINERS_FIELD;
const REMOTE = Symbol("remote");
const LOCAL = Symbol("local");
const docs: Y.Doc[] = [];
afterEach(() => {
  for (const doc of docs.splice(0)) doc.destroy();
});

type Change = { insert: unknown; attributes?: Record<string, unknown> };
const isBoundary = (value: unknown): value is Y.XmlElement =>
  value instanceof Y.XmlElement && value.nodeName === BLOCK_ELEMENT;

function shown(doc: Y.Doc) {
  const node = readBodySequence(schema, doc);
  node.check();
  return node.toJSON() as unknown;
}

function boundary(path: string[]) {
  const element = new Y.XmlElement(BLOCK_ELEMENT);
  element.setAttribute("type", "paragraph");
  element.setAttribute("path", path as unknown as string);
  return element;
}

type Line = { path: string[]; text: string };

function note(records: Record<string, unknown>, ...lines: Line[]) {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const text = doc.getText(FIELD);
  for (const [id, type] of Object.entries(records))
    if (!id.includes("."))
      for (const [key, value] of recordsOfContainer(schema, { id, type: String(type), attrs: {} }))
        doc.getMap(CONTAINERS).set(key, value);
  for (const [key, value] of Object.entries(records))
    if (key.includes(".")) doc.getMap(CONTAINERS).set(key, value);
  for (const line of lines) {
    text.insertEmbed(text.length, boundary(line.path), {});
    text.insert(text.length, line.text, {});
  }
  const baseline = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return baseline;
}

function person(baseline: Uint8Array, clientID: number) {
  const doc = new Y.Doc();
  docs.push(doc);
  doc.clientID = clientID;
  const text = doc.getText(FIELD);
  const records = doc.getMap<unknown>(CONTAINERS);
  Y.applyUpdate(doc, baseline, REMOTE);
  const sent: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE) sent.push(update);
  });
  const history = new Y.UndoManager([text, records], {
    trackedOrigins: new Set([LOCAL]),
    ignoreRemoteMapChanges: true,
    deleteFilter: (item) =>
      item.parent !== records &&
      !(
        item.parent instanceof Y.XmlElement &&
        item.parent.nodeName === BLOCK_ELEMENT &&
        item.parentSub !== null
      ),
  });
  const changes = () => text.toDelta() as Change[];
  return {
    doc,
    text,
    records,
    sent,
    history,
    change: (act: () => void) => doc.transact(act, LOCAL),
    create(id: string, type: string, attrs: Record<string, unknown> = {}) {
      for (const [key, value] of recordsOfContainer(schema, { id, type, attrs }))
        records.set(key, value);
    },
    line: (index: number) =>
      changes()
        .map(({ insert }) => insert)
        .filter(isBoundary)[index]!,
    indexOf(index: number) {
      let at = 0;
      let seen = 0;
      for (const { insert } of changes()) {
        if (isBoundary(insert) && seen++ === index) return at;
        at += typeof insert === "string" ? insert.length : 1;
      }
      throw new Error("no such line");
    },
  };
}
type Person = ReturnType<typeof person>;

function settle(...people: Person[]) {
  const all = people.map((each) => each.sent.splice(0));
  people.forEach((to, index) =>
    all.forEach((updates, from) => {
      if (from !== index) for (const update of updates) Y.applyUpdate(to.doc, update, REMOTE);
    }),
  );
  const first = shown(people[0]!.doc);
  for (const each of people) {
    expect(shown(each.doc)).toEqual(first);
    const reopened = new Y.Doc();
    reopened.getText(FIELD);
    reopened.getMap(CONTAINERS);
    Y.applyUpdate(reopened, Y.encodeStateAsUpdate(each.doc));
    expect(shown(reopened)).toEqual(first);
    reopened.destroy();
  }
  return first;
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const todo = (checked: boolean, ...content: unknown[]) => ({
  type: "taskItem",
  attrs: { checked },
  content,
});
const twoTodos = () =>
  note(
    { L: "taskList", I1: "taskItem", "I1.checked": false, I2: "taskItem", "I2.checked": false },
    { path: ["L", "I1"], text: "one" },
    { path: ["L", "I2"], text: "two" },
  );

function indentSecondUnderFirst(indenter: Person) {
  indenter.change(() => {
    indenter.create("L2", "taskList");
    indenter.line(1).setAttribute("path", ["L", "I1", "L2", "I2"] as unknown as string);
  });
}

it("keeps a tick when someone indents the same to-do at the same moment", () => {
  for (const tickerId of [10, 30]) {
    const ticker = person(twoTodos(), tickerId);
    const indenter = person(twoTodos(), 20);
    ticker.change(() => ticker.records.set("I2.checked", true));
    indentSecondUnderFirst(indenter);
    expect(settle(ticker, indenter), String(tickerId)).toMatchObject({
      content: [
        {
          type: "taskList",
          content: [
            todo(false, paragraph("one"), {
              type: "taskList",
              content: [todo(true, paragraph("two"))],
            }),
          ],
        },
      ],
    });
  }
});

it("keeps a tick through a second paragraph added at the same moment and the first one's later delete", () => {
  const baseline = note(
    { L: "taskList", I1: "taskItem", "I1.checked": false },
    { path: ["L", "I1"], text: "one" },
  );
  const ticker = person(baseline, 10);
  const writer = person(baseline, 20);
  ticker.change(() => ticker.records.set("I1.checked", true));
  writer.change(() => {
    writer.text.insertEmbed(writer.text.length, boundary(["L", "I1"]), {});
    writer.text.insert(writer.text.length, "more", {});
  });
  expect(settle(ticker, writer)).toMatchObject({
    content: [{ type: "taskList", content: [todo(true, paragraph("one"), paragraph("more"))] }],
  });
  ticker.change(() => ticker.text.delete(ticker.indexOf(0), 4));
  expect(settle(ticker, writer)).toMatchObject({
    content: [{ type: "taskList", content: [todo(true, paragraph("more"))] }],
  });
});

it("keeps a list's start number when its first item is joined away at the same moment", () => {
  const baseline = note(
    { L: "orderedList", "L.start": 1, a: "listItem", b: "listItem", c: "listItem" },
    { path: [], text: "intro" },
    { path: ["L", "a"], text: "a" },
    { path: ["L", "b"], text: "b" },
    { path: ["L", "c"], text: "c" },
  );
  const renumberer = person(baseline, 10);
  const joiner = person(baseline, 20);
  renumberer.change(() => renumberer.records.set("L.start", 5));
  joiner.change(() => joiner.text.delete(joiner.indexOf(1), 1));
  expect(settle(renumberer, joiner)).toMatchObject({
    content: [
      paragraph("introa"),
      {
        type: "orderedList",
        attrs: { start: 5 },
        content: [
          { type: "listItem", content: [paragraph("b")] },
          { type: "listItem", content: [paragraph("c")] },
        ],
      },
    ],
  });
});

it("takes one person's whole path when one indents and another outdents a to-do", () => {
  for (const [inner, outer] of [
    [10, 20],
    [20, 10],
  ] as const) {
    const indenter = person(twoTodos(), inner);
    const outdenter = person(twoTodos(), outer);
    indentSecondUnderFirst(indenter);
    outdenter.change(() => outdenter.line(1).setAttribute("path", [] as unknown as string));
    const top = (settle(indenter, outdenter) as { content: { type: string }[] }).content;
    const stored = [indenter, outdenter].map(
      (each) => each.line(1).getAttribute("path") as unknown,
    );
    expect(stored[0]).toEqual(stored[1]);
    expect([["L", "I1", "L2", "I2"], []]).toContainEqual(stored[0]);
    const nested = {
      content: [
        {
          type: "taskList",
          content: [
            todo(false, paragraph("one"), {
              type: "taskList",
              content: [todo(false, paragraph("two"))],
            }),
          ],
        },
      ],
    };
    const lifted = {
      content: [{ type: "taskList", content: [todo(false, paragraph("one"))] }, paragraph("two")],
    };
    expect({ content: top }).toMatchObject((stored[0] as unknown[]).length > 0 ? nested : lifted);
  }
});

const twoBullets = () =>
  note(
    { L: "bulletList", a: "listItem", b: "listItem" },
    { path: ["L", "a"], text: "a" },
    { path: ["L", "b"], text: "b" },
  );
const item = (type: string, text: string) => ({ type, content: [paragraph(text)] });
const toTodos = (changer: Person) =>
  changer.change(() => {
    changer.records.set("L", "taskList");
    for (const id of ["a", "b"]) {
      changer.records.set(id, "taskItem");
      changer.records.set(`${id}.checked`, false);
    }
  });

it("keeps a list one list when it becomes to-dos and someone adds an item in the middle", () => {
  const changer = person(twoBullets(), 10);
  const adder = person(twoBullets(), 20);
  toTodos(changer);
  adder.change(() => {
    adder.create("c", "listItem");
    const at = adder.indexOf(1);
    adder.text.insertEmbed(at, boundary(["L", "c"]), {});
    adder.text.insert(at + 1, "c", {});
  });
  expect(settle(changer, adder)).toMatchObject({
    content: [
      {
        type: "taskList",
        content: [item("taskItem", "a"), item("taskItem", "c"), item("taskItem", "b")],
      },
    ],
  });
});

it("keeps a list one list when two people change its kind differently at the same moment", () => {
  for (const [numberer, ticker] of [
    [20, 10],
    [10, 20],
  ] as const) {
    const first = person(twoBullets(), numberer);
    const second = person(twoBullets(), ticker);
    first.change(() => first.records.set("L", "orderedList"));
    toTodos(second);
    const top = (settle(first, second) as { content: { type: string; content: unknown[] }[] })
      .content;
    expect(top).toHaveLength(1);
    const kind = top[0]!.type;
    expect(["orderedList", "taskList"]).toContain(kind);
    const each = kind === "taskList" ? "taskItem" : "listItem";
    expect(top[0]).toMatchObject({ content: [item(each, "a"), item(each, "b")] });
  }
});

it("leaves a line someone added to a quote in the quote when the quote is undone", () => {
  const baseline = note({}, { path: [], text: "one" });
  const wrapper = person(baseline, 10);
  const writer = person(baseline, 20);
  wrapper.change(() => {
    wrapper.create("q", "blockquote");
    wrapper.line(0).setAttribute("path", ["q"] as unknown as string);
  });
  settle(wrapper, writer);
  writer.change(() => {
    writer.text.insertEmbed(writer.text.length, boundary(["q"]), {});
    writer.text.insert(writer.text.length, "two", {});
  });
  wrapper.history.undo();
  expect(settle(wrapper, writer)).toEqual({
    type: "doc",
    content: [paragraph("one"), { type: "blockquote", content: [paragraph("two")] }],
  });
});

it("keeps a callout's settings for a line someone added when the callout's making is undone", () => {
  const baseline = note({}, { path: [], text: "one" });
  const maker = person(baseline, 10);
  const adder = person(baseline, 20);
  maker.change(() => {
    maker.create("c1", "callout", { calloutType: "warning", title: "Danger", fold: "-" });
    maker.line(0).setAttribute("path", ["c1"] as unknown as string);
  });
  settle(maker, adder);
  adder.change(() => {
    adder.text.insertEmbed(adder.text.length, boundary(["c1"]), {});
    adder.text.insert(adder.text.length, "two", {});
  });
  settle(maker, adder);
  maker.history.undo();
  expect(settle(maker, adder)).toMatchObject({
    content: [
      paragraph("one"),
      {
        type: "callout",
        attrs: { calloutType: "warning", title: "Danger", fold: "-" },
        content: [paragraph("two")],
      },
    ],
  });
});
