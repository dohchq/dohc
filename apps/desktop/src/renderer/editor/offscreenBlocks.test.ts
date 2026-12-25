// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { makeOffscreenBlocksPlugin } from "./offscreenBlocks";
import { doc, paragraph } from "./testDocs";

const views: EditorView[] = [];
function mount(document: PMNode) {
  const host = window.document.createElement("div");
  window.document.body.appendChild(host);
  const view = new EditorView(host, {
    state: EditorState.create({ doc: document, plugins: [makeOffscreenBlocksPlugin()] }),
    dispatchTransaction(tr) {
      view.updateState(view.state.apply(tr));
    },
  });
  views.push(view);
  return view;
}
afterEach(() => {
  for (const view of views.splice(0)) {
    const parent = view.dom.parentElement;
    view.destroy();
    parent?.remove();
  }
});

const select = (view: EditorView, anchor: number, head = anchor) =>
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor, head)));
const press = (view: EditorView, init: KeyboardEventInit) =>
  view.someProp("handleKeyDown", (handle) => handle(view, new KeyboardEvent("keydown", init)));

describe("the keys to a note's start and end", () => {
  it("set the selection, which the browser cannot do in a block it has not laid out", () => {
    const view = mount(doc(paragraph("one"), paragraph("two"), paragraph("three")));
    select(view, 6);
    expect(press(view, { key: "End", ctrlKey: true })).toBe(true);
    expect(view.state.selection.empty).toBe(true);
    expect(view.state.selection.head).toBe(view.state.doc.content.size - 1);

    expect(press(view, { key: "Home", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(view.state.selection.anchor).toBe(view.state.doc.content.size - 1);
    expect(view.state.selection.head).toBe(1);

    expect(press(view, { key: "Home", ctrlKey: true })).toBe(true);
    expect(view.state.selection.empty).toBe(true);
    expect(view.state.selection.head).toBe(1);
    // A plain End stays the browser's: it moves within a line that is laid out.
    expect(press(view, { key: "End" })).toBeFalsy();
  });
});
