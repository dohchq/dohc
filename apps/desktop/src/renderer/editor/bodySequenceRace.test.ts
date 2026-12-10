// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import {
  DohcMarkdownTable,
  DohcTaskItem,
  MarkdownBulletList,
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownTaskList,
} from "@dohc/ydoc-projection/markdown-extensions";
import {
  createBodySequenceHistory,
  isBodySequenceChange,
} from "@dohc/ydoc-projection/body-sequence-editor";
import { BodySequence } from "@dohc/ydoc-projection/body-sequence-tiptap";
import {
  exchange,
  LINES,
  note,
  onStop,
  page,
  person,
  quiet,
  raceTests,
  stopEveryone,
  withEditor,
  type Page,
} from "@dohc/ydoc-projection/body-sequence-testing";
import { makeEmojiPlugin } from "./emojiTrigger";
import { desktopMarkdownExtensions } from "./extensions";
import { ListConversions } from "./listEditing";
import { makeTableControlsPlugin } from "./tableControls";

afterEach(stopEveryone);

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
});

const BOUNDARY = { ...quiet(), boundaries: 1, attributes: 2 };

const EmojiTrigger = Extension.create({
  name: "emojiTrigger",
  addProseMirrorPlugins: () => [makeEmojiPlugin(() => {})],
});

const TableControls = Extension.create({
  name: "tableControls",
  addProseMirrorPlugins: () => [makeTableControlsPlugin()],
});

function desktop(baseline: Uint8Array, clientID: number) {
  return desktopOn(page(baseline, clientID));
}

function desktopOn(base: Page, shared?: Y.UndoManager) {
  const element = window.document.createElement("div");
  window.document.body.append(element);
  const history = shared ?? createBodySequenceHistory(base.doc, { captureTimeout: 0 });
  const shown = { count: 0 };
  const editor = new Editor({
    element,
    extensions: [
      ...desktopMarkdownExtensions,
      StarterKit.configure({
        trailingNode: false,
        undoRedo: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
      }),
      ListConversions,
      MarkdownBulletList,
      MarkdownListItem,
      MarkdownOrderedList,
      MarkdownTaskList,
      DohcTaskItem,
      TableKit.configure({ table: false }),
      DohcMarkdownTable,
      EmojiTrigger,
      TableControls,
      BodySequence.configure({ sequence: base.sequence, containers: base.containers, history }),
    ],
    onTransaction({ transaction }) {
      if (isBodySequenceChange(transaction)) shown.count += 1;
    },
  });
  onStop(() => {
    editor.destroy();
    if (!shared) history.destroy();
    element.remove();
  });
  const seat = withEditor({ ...base, view: editor.view, history, shown });
  return {
    ...seat,
    editor,
    type(letters: string) {
      for (const letter of letters) {
        const { from, to } = editor.view.state.selection;
        const handled = editor.view.someProp("handleTextInput", (handle) =>
          handle(editor.view, from, to, letter, () => editor.view.state.tr.insertText(letter)),
        );
        if (!handled) editor.view.dispatch(editor.view.state.tr.insertText(letter));
      }
    },
  };
}

describe("a plain editor and a Tiptap editor racing", () => {
  raceTests((baseline, at) => (at === 1 ? desktop(baseline, 20) : person(baseline, 10 * (at + 1))));
});

describe("a Tiptap editor and a plain editor racing", () => {
  raceTests((baseline, at) => (at === 1 ? person(baseline, 20) : desktop(baseline, 10 * (at + 1))));
});

describe("what one Tiptap change does to the items of the sequence", () => {
  it("deletes one boundary for Backspace at the start of a line, and inserts one for Enter", () => {
    const a = desktop(note(...LINES), 10);
    const lower = a.boundaryIds()[1]!;
    const joined = a.effects(() => a.join(1));
    expect(joined).toEqual({
      made: quiet(),
      gone: BOUNDARY,
      other: 0,
      goneLetters: "",
      madeLetters: "",
      goneBoundaries: [lower],
      madeBoundaries: [],
      shown: 0,
    });
    const split = a.effects(() => a.split(0, 7));
    expect(split).toMatchObject({
      made: BOUNDARY,
      gone: quiet(),
      other: 0,
      goneLetters: "",
      madeLetters: "",
    });
    expect(a.lines()).toEqual(LINES);
    a.expectMirror();
  });
});

describe("the desktop editor's own plugins, which add to a change", () => {
  const ADDRESS = "https://example.com";
  const twoPanes = (line: string) => {
    const base = page(note(line), 10);
    const history = createBodySequenceHistory(base.doc, { captureTimeout: 0 });
    onStop(() => history.destroy());
    return { base, first: desktopOn(base, history), second: desktopOn(base, history) };
  };

  it("write no link when a pane shows an address a peer typed, also a pane nobody can edit", () => {
    const { base, first, second } = twoPanes("see ");
    second.editor.setEditable(false);
    const peer = person(note("see "), 20);
    peer.typeAt(0, 4, `${ADDRESS} and`);
    exchange(peer, base);
    expect(base.sent).toEqual([]);
    for (const pane of [first, second]) {
      pane.expectMirror();
      expect(pane.lines()).toEqual([`see ${ADDRESS} and`]);
    }
    expect(first.lettersMarked("link")).toBe("");
  });

  it("share undo between two panes on one note", () => {
    const { first, second } = twoPanes("ab");
    first.typeAt(0, 1, "A");
    second.typeAt(0, 2, "B");
    expect(first.editor.commands.undo()).toBe(true);
    for (const pane of [first, second]) expect(pane.lines()).toEqual(["aAb"]);
    expect(second.editor.commands.undo()).toBe(true);
    for (const pane of [first, second]) expect(pane.lines()).toEqual(["ab"]);
    expect(first.editor.commands.redo()).toBe(true);
    expect(second.editor.commands.redo()).toBe(true);
    for (const pane of [first, second]) {
      pane.expectMirror();
      expect(pane.lines()).toEqual(["aABb"]);
    }
  });
});
