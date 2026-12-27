import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { boundary, page, schema, stopEveryone } from "./bodySequenceTestSupport.js";
import { noteIn } from "./bodySequenceEditorPlaySupport.js";
import { recordsOfContainer } from "./bodySequenceGrammar.js";
import { readBodySequence } from "./bodySequenceYjs.js";
import { BLOCK_ELEMENT, BODY_CONTAINERS_FIELD, BODY_SEQUENCE_FIELD } from "./bodySequenceStore.js";

const FIELD = BODY_SEQUENCE_FIELD;
const CONTAINERS = BODY_CONTAINERS_FIELD;
afterEach(stopEveryone);

type Change = { insert: unknown; attributes?: Record<string, unknown> };
const isBoundary = (value: unknown): value is Y.XmlElement =>
  value instanceof Y.XmlElement && value.nodeName === BLOCK_ELEMENT;

function shown(doc: Y.Doc) {
  const node = readBodySequence(schema, doc);
  node.check();
  return node.toJSON() as unknown;
}

function person(baseline: Uint8Array, clientID: number) {
  const { doc, sequence: text, containers: records, sent, receive } = page(baseline, clientID);
  const changes = () => text.toDelta() as Change[];
  return {
    doc,
    text,
    records,
    sent,
    receive,
    change: (act: () => void) => doc.transact(act),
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
      if (from !== index) for (const update of updates) to.receive(update);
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
  noteIn(
    [
      ["L", "taskList"],
      ["I1", "taskItem", { checked: false }],
      ["I2", "taskItem", { checked: false }],
    ],
    [
      [["L", "I1"], "one"],
      [["L", "I2"], "two"],
    ],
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

const twoBullets = () =>
  noteIn(
    [
      ["L", "bulletList"],
      ["a", "listItem"],
      ["b", "listItem"],
    ],
    [
      [["L", "a"], "a"],
      [["L", "b"], "b"],
    ],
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
    adder.text.insertEmbed(at, boundary({ path: ["L", "c"] }), {});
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
