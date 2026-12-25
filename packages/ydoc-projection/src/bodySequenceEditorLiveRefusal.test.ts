// @vitest-environment jsdom
import { Plugin } from "@tiptap/pm/state";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { readBodySequence } from "./bodySequenceYjs.js";
import {
  editorOn,
  LINES,
  note,
  page,
  schema,
  stopEveryone,
  type Person,
} from "./bodySequenceTestSupport.js";

const live = vi.hoisted(() => ({ refusesSecond: false, calls: 0 }));
vi.mock("./bodySequenceWriting.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./bodySequenceWriting.js")>();
  return {
    ...real,
    writeTransaction: (...args: Parameters<typeof real.writeTransaction>) => {
      live.calls += 1;
      if (live.refusesSecond && live.calls === 2) return false;
      return real.writeTransaction(...args);
    },
  };
});

afterEach(stopEveryone);

function secondWriteRefused(act: () => void) {
  live.refusesSecond = true;
  live.calls = 0;
  try {
    act();
  } finally {
    live.refusesSecond = false;
  }
}

function expectEveryoneToAgree(a: Person, baseline: Uint8Array) {
  a.expectMirror();
  const peer = new Y.Doc();
  Y.applyUpdate(peer, baseline);
  for (const update of a.sent) Y.applyUpdate(peer, update);
  expect(readBodySequence(schema, peer).toJSON()).toEqual(a.view.state.doc.toJSON());
}

it("keeps the part of a dispatch written before the note refused the rest, as one undo step", () => {
  const told: string[] = [];
  const baseline = note(...LINES);
  const echo = new Plugin({
    appendTransaction: (transactions, _old, state) =>
      transactions.some((each) => each.getMeta("echo") === true)
        ? state.tr.insertText("y", state.selection.from)
        : null,
  });
  const a = editorOn(page(baseline, 10), "bare", [echo], [], {
    unwritten: (why) => told.push(why),
  });
  const before = a.view.state.doc.toJSON();
  a.select([1, 2]);
  secondWriteRefused(() => a.view.dispatch(a.view.state.tr.insertText("x").setMeta("echo", true)));
  expect(told).toEqual(["unwritable"]);
  expect(a.lines()[1]).toBe("Twxo two two");
  expect(a.sent).toHaveLength(1);
  expectEveryoneToAgree(a, baseline);
  expect(a.undo()).toBe(true);
  expect(a.view.state.doc.toJSON()).toEqual(before);
});
