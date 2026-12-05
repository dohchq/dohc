// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { createBodySequenceHistory } from "@dohc/ydoc-projection/body-sequence-editor";
import { BodySequence } from "@dohc/ydoc-projection/body-sequence-tiptap";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  declareBodySequence,
} from "@dohc/ydoc-projection/body-sequence-yjs";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** Where `needle` starts in the sequence, counting each embedded item as one. */
function indexOf(sequence: Y.Text, needle: string): number {
  let index = 0;
  for (const { insert } of sequence.toDelta() as Array<{ insert: string | object }>) {
    if (typeof insert === "string" && insert.includes(needle))
      return index + insert.indexOf(needle);
    index += typeof insert === "string" ? insert.length : 1;
  }
  throw new Error(`The sequence holds no ${needle}.`);
}

it("keeps every block a remote edit did not touch, so the next keystroke compares only what changed", () => {
  const remote = markdownToYDoc(
    Array.from({ length: 50 }, (_, index) => `Paragraph ${index}`).join("\n\n"),
  );
  const local = new Y.Doc();
  declareBodySequence(local);
  Y.applyUpdate(local, Y.encodeStateAsUpdate(remote));
  const history = createBodySequenceHistory(local);
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ undoRedo: false, trailingNode: false }),
      BodySequence.configure({
        sequence: local.getText(BODY_SEQUENCE_FIELD),
        containers: local.getMap(BODY_CONTAINERS_FIELD),
        history,
      }),
    ],
  });
  stops.push(() => {
    editor.destroy();
    history.destroy();
    local.destroy();
    remote.destroy();
  });
  const before = editor.state.doc;

  const vector = Y.encodeStateVector(remote);
  const sequence = remote.getText(BODY_SEQUENCE_FIELD);
  sequence.insert(indexOf(sequence, "Paragraph 20"), "Edited ");
  Y.applyUpdate(local, Y.encodeStateAsUpdate(remote, vector));

  const after = editor.state.doc;
  expect(after.child(20).textContent).toBe("Edited Paragraph 20");
  const kept = [...Array(after.childCount).keys()].filter(
    (i) => after.child(i) === before.child(i),
  );
  expect(kept).toEqual([...Array(50).keys()].filter((i) => i !== 20));
  const views = (editor.view as unknown as { docView: { children: { node: unknown }[] } }).docView
    .children;
  expect(views.every((view, i) => view.node === after.child(i))).toBe(true);
});
