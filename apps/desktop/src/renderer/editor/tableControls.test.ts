// @vitest-environment jsdom
import { Editor, Extension } from "@tiptap/core";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { TableMap } from "@tiptap/pm/tables";
import type { DecorationSet } from "@tiptap/pm/view";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { makeTableControlsPlugin } from "./tableControls";
import {
  getDohcProseMirrorSchema,
  markdownToYDoc,
  parseRichdocMarkdown,
} from "@dohc/ydoc-projection";
import { createBodySequenceHistory } from "@dohc/ydoc-projection/body-sequence-editor";
import { BodySequence } from "@dohc/ydoc-projection/body-sequence-tiptap";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  declareBodySequence,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { liveEditorExtensions } from "./liveEditor.testSupport";

let elementFromPointResult: Element | null = null;
Object.defineProperty(document, "execCommand", {
  configurable: true,
  // ProseMirror's Safari shadow-selection workaround calls this browser API;
  // jsdom does not implement it, and the return value is irrelevant here.
  value: () => false,
});

// jsdom has no elementFromPoint; prosemirror-tables' columnresizing plugin
// calls it (via posAtCoords) on every mousemove the hover-tracking tests
// dispatch. Tests can point it at a synthetic target during drag gestures.
beforeAll(() => {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => elementFromPointResult,
  });
});

const testTableControls = Extension.create({
  name: "testTableControls",
  addProseMirrorPlugins() {
    return [makeTableControlsPlugin()];
  },
});

const LABELED_TABLE_NOTE = [
  "Intro",
  "",
  "| A1 | A2 | A3 |",
  "| --- | --- | --- |",
  "| B1 | B2 | B3 |",
  "| C1 | C2 | C3 |",
].join("\n");

function liveEditor(seed: Uint8Array): { editor: Editor; doc: Y.Doc } {
  const doc = new Y.Doc();
  declareBodySequence(doc);
  Y.applyUpdate(doc, seed);
  const history = createBodySequenceHistory(doc);
  const editor = new Editor({
    extensions: [
      ...liveEditorExtensions({ resizable: true }),
      testTableControls,
      BodySequence.configure({
        sequence: doc.getText(BODY_SEQUENCE_FIELD),
        containers: doc.getMap(BODY_CONTAINERS_FIELD),
        history,
      }),
    ],
  });
  editor.on("destroy", () => {
    history.destroy();
    doc.destroy();
  });
  return { editor, doc };
}

async function createSyncedEditors(
  note = LABELED_TABLE_NOTE,
): Promise<{ local: Editor; peer: Editor }> {
  const seed = Y.encodeStateAsUpdate(markdownToYDoc(note));
  const { editor: local, doc: localDoc } = liveEditor(seed);
  const { editor: peer, doc: peerDoc } = liveEditor(seed);
  localDoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== peerDoc) Y.applyUpdate(peerDoc, update, localDoc);
  });
  peerDoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== localDoc) Y.applyUpdate(localDoc, update, peerDoc);
  });
  await vi.waitFor(() => {
    expect(local.view.dom.querySelector("table")).not.toBeNull();
    expect(peer.view.dom.querySelector("table")).not.toBeNull();
  });
  return { local, peer };
}

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function dispatchPointer(
  element: Element,
  type: string,
  { clientX = 0, clientY = 0, pointerId = 1 } = {},
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX,
    clientY,
  });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  element.dispatchEvent(event);
}

function drag(source: Element, target: Element): void {
  elementFromPointResult = source;
  dispatchPointer(source, "pointerdown");
  elementFromPointResult = target;
  dispatchPointer(source, "pointermove", { clientX: 10, clientY: 10 });
  dispatchPointer(source, "pointerup", { clientX: 10, clientY: 10 });
  elementFromPointResult = null;
}

// `editor.getJSON()`'s type is inferred from the registered extensions
// (a deep NodeType/TextType union) and is awkward to destructure generically
// in a test; a small structural type is simpler than fighting that union.
type JsonNode = {
  type: string;
  attrs?: { height?: number | null };
  content?: JsonNode[];
  text?: string;
};

function tableNode(editor: Editor): JsonNode {
  const json = editor.getJSON() as unknown as { content?: JsonNode[] };
  const table = json.content?.find((node) => node.type === "table");
  if (!table) throw new Error("no table in doc");
  return table;
}

function tableTextGrid(editor: Editor): string[][] {
  return (tableNode(editor).content ?? []).map((row) =>
    (row.content ?? []).map((cell) =>
      (cell.content ?? [])
        .flatMap((paragraph) => paragraph.content ?? [])
        .map((text) => text.text ?? "")
        .join(""),
    ),
  );
}

it("maps controls past a typed digit and realigns the column when its only value changes", () => {
  const plugin = makeTableControlsPlugin({ rowResizeEnabled: true });
  const doc = getDohcProseMirrorSchema().nodeFromJSON(
    parseRichdocMarkdown("| Qty | Item |\n| --- | --- |\n| 12 | Pen |\n| | Book |"),
  );
  const table = doc.firstChild!;
  const cell = 1 + TableMap.get(table).positionAt(1, 0, table);
  const start = cell + 2;
  let state = EditorState.create({
    doc,
    plugins: [plugin],
    selection: TextSelection.create(doc, start + 2),
  });
  const decorations = () => (plugin.getState(state).decorations as DecorationSet).find();
  const numbers = () =>
    decorations()
      .filter((dec) => dec.spec.numberCell)
      .map((dec) => state.doc.nodeAt(dec.from)?.textContent);
  const resize = () => decorations().find((dec) => dec.spec.key === "dohc-table-row-resize-2")!;
  const handle = resize();
  state = state.apply(state.tr.insertText("3"));
  expect(numbers()).toEqual(["Qty", "123", ""]);
  expect(resize().spec).toBe(handle.spec);
  expect(resize().from).toBe(handle.from + 1);

  state = state.apply(state.tr.delete(start, start + 3));
  expect(numbers()).toEqual([]);
  state = state.apply(state.tr.insertText("4", start));
  expect(numbers()).toEqual(["Qty", "4", ""]);
  state = state.apply(state.tr.setNodeAttribute(cell, "align", "left"));
  expect(numbers()).toEqual([]);
});

describe("table controls grips", () => {
  let editor: Editor | undefined;

  afterEach(() => {
    elementFromPointResult = null;
    editor?.destroy();
    editor = undefined;
  });

  // Text before a table moves every position in it. The controls keep their
  // elements through that, so each one must find its position when it's used.
  describe("after the table's positions move", () => {
    let peer: Editor | undefined;

    afterEach(() => {
      peer?.destroy();
      peer = undefined;
    });

    function control(target: Editor, selector: string, index = 0): HTMLElement {
      target.view.dom
        .querySelector("table")
        ?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      const element = target.view.dom.querySelectorAll(selector)[index];
      if (!(element instanceof HTMLElement)) throw new Error(`${selector} ${index} missing`);
      return element;
    }

    function rowHeights(target: Editor): (number | null)[] {
      return (tableNode(target).content ?? []).map((row) => row.attrs?.height ?? null);
    }

    it("keeps numeric cells aligned while typing and follows changes on both peers", async () => {
      ({ local: editor, peer } = await createSyncedEditors(
        "| Qty | Item |\n| --- | --- |\n| 12 | Pen |\n| 14 | Book |",
      ));
      const alignment = (target: Editor) =>
        Array.from(
          target.view.dom.querySelectorAll<HTMLElement>("tr > :first-child"),
          (cell) => cell.style.textAlign,
        );
      const aligned = ["right", "right", "right"];
      const unaligned = ["", "", ""];
      const first = editor.view.dom.querySelector("td p")!;
      const pos = editor.view.posAtDOM(first, 0) + 2;
      editor.commands.setTextSelection(pos);
      editor.view.dispatch(editor.state.tr.insertText("3"));
      expect(alignment(editor)).toEqual(aligned);
      expect(alignment(peer)).toEqual(aligned);

      editor.view.dispatch(editor.state.tr.insertText("x"));
      expect(alignment(editor)).toEqual(unaligned);
      expect(alignment(peer)).toEqual(unaligned);
      expect(editor.commands.undo()).toBe(true);
      expect(alignment(editor)).toEqual(aligned);
      expect(alignment(peer)).toEqual(aligned);
      expect(tableTextGrid(editor)).toEqual(tableTextGrid(peer));
    });

    it("adds, resizes and moves the right row and column after a collaborator's edit arrives through sync", async () => {
      ({ local: editor, peer } = await createSyncedEditors());
      const typeOnPeer = () => peer!.view.dispatch(peer!.state.tr.insertText("Synced ", 1));

      typeOnPeer();
      click(control(editor, ".dohc-table-append--col"));
      expect(tableTextGrid(editor)).toEqual([
        ["A1", "A2", "A3", ""],
        ["B1", "B2", "B3", ""],
        ["C1", "C2", "C3", ""],
      ]);
      typeOnPeer();
      click(control(editor, ".dohc-table-append--row"));
      expect(tableTextGrid(editor)).toEqual([
        ["A1", "A2", "A3", ""],
        ["B1", "B2", "B3", ""],
        ["C1", "C2", "C3", ""],
        ["", "", "", ""],
      ]);

      typeOnPeer();
      control(editor, ".dohc-table-row-resize", 2).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
      expect(rowHeights(editor)).toEqual([null, null, 38, null]);

      typeOnPeer();
      const rowGrips = editor.view.dom.querySelectorAll(".dohc-table-grip--row");
      drag(rowGrips[0] as HTMLElement, rowGrips[2] as HTMLElement);
      expect(tableTextGrid(editor)).toEqual([
        ["B1", "B2", "B3", ""],
        ["C1", "C2", "C3", ""],
        ["A1", "A2", "A3", ""],
        ["", "", "", ""],
      ]);
      expect(rowHeights(editor)).toEqual([null, 38, null, null]);
      typeOnPeer();
      const columnGrips = editor.view.dom.querySelectorAll(".dohc-table-grip--col");
      drag(columnGrips[0] as HTMLElement, columnGrips[2] as HTMLElement);
      expect(tableTextGrid(editor)).toEqual([
        ["B2", "B3", "B1", ""],
        ["C2", "C3", "C1", ""],
        ["A2", "A3", "A1", ""],
        ["", "", "", ""],
      ]);
      expect(rowHeights(editor)).toEqual([null, 38, null, null]);
      expect(tableTextGrid(peer)).toEqual(tableTextGrid(editor));
    });
  });
});
