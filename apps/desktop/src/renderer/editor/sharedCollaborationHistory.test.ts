// @vitest-environment jsdom
import { expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import * as Y from "yjs";
import {
  DohcMarkdownTable,
  DohcTaskItem,
  MarkdownBulletList,
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownTaskList,
} from "@dohc/ydoc-projection/markdown-extensions";
import { markdownToYDoc, serializeRichdocBody, yDocToMarkdown } from "@dohc/ydoc-projection";
import { createBodySequenceHistory } from "@dohc/ydoc-projection/body-sequence-editor";
import { BodySequence } from "@dohc/ydoc-projection/body-sequence-tiptap";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  declareBodySequence,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { bindEngineYDoc, type EngineYDocTransport } from "../collab/engineYDocProvider";
import { desktopMarkdownExtensions } from "./extensions";
import { ListConversions } from "./listEditing";
import { sharedBodySequenceHistory } from "./sharedCollaborationHistory";
import { HistoryInput } from "./historyInput";
import { EDIT_HISTORY_EVENTS } from "../../ipc/channels";

function noteHistory(doc: Y.Doc) {
  return BodySequence.configure({
    sequence: doc.getText(BODY_SEQUENCE_FIELD),
    containers: doc.getMap(BODY_CONTAINERS_FIELD),
    history: sharedBodySequenceHistory(doc, createBodySequenceHistory),
  });
}

// Edit > Undo and Redo arrive from the preload as EDIT_HISTORY_EVENTS; the
// Windows text menu's as beforeinput. Chromium offers no redo of a change it
// never made, so the page's history must answer both itself.
it.each([
  [
    "Edit menu",
    (command: "undo" | "redo") =>
      new Event(EDIT_HISTORY_EVENTS[command], { bubbles: true, cancelable: true }),
  ],
  [
    "text menu",
    (command: "undo" | "redo") =>
      new InputEvent("beforeinput", {
        inputType: command === "undo" ? "historyUndo" : "historyRedo",
        bubbles: true,
        cancelable: true,
      }),
  ],
] as const)("answers the %s's Undo and Redo from the document's history", (_menu, make) => {
  const doc = markdownToYDoc("");
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ undoRedo: false, trailingNode: false }),
      noteHistory(doc),
      HistoryInput,
    ],
  });
  const send = (event: Event) => {
    editor.view.dom.dispatchEvent(event);
    return event;
  };
  try {
    editor.commands.insertContent("Hello");
    expect(editor.getText()).toBe("Hello");

    expect(send(make("undo")).defaultPrevented).toBe(true);
    expect(editor.getText()).toBe("");
    expect(yDocToMarkdown(doc)).not.toContain("Hello");

    expect(send(make("redo")).defaultPrevented).toBe(true);
    expect(editor.getText()).toBe("Hello");

    const typing = new InputEvent("beforeinput", { inputType: "insertText", cancelable: true });
    expect(send(typing).defaultPrevented).toBe(false);
  } finally {
    editor.destroy();
    doc.destroy();
  }
});

it("takes Edit > Undo in a read-only page and changes nothing", () => {
  const doc = markdownToYDoc("");
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ undoRedo: false, trailingNode: false }),
      noteHistory(doc),
      HistoryInput,
    ],
  });
  try {
    editor.commands.insertContent("Hello");
    editor.setEditable(false);
    const undo = new Event(EDIT_HISTORY_EVENTS.undo, { bubbles: true, cancelable: true });
    editor.view.dom.dispatchEvent(undo);
    expect(undo.defaultPrevented).toBe(true);
    expect(editor.getText()).toBe("Hello");
  } finally {
    editor.destroy();
    doc.destroy();
  }
});

async function desktop(baseline: Uint8Array) {
  const shipped: Uint8Array[] = [];
  let remote: ((update: Uint8Array, generation: number) => void) | null = null;
  const transport: EngineYDocTransport = {
    initializeDoc: declareBodySequence,
    open: async () => ({ available: true, initialUpdate: baseline, lineageGeneration: 1 }),
    stageLocalUpdate: (() => {
      let sequence = 0;
      return () => ++sequence;
    })(),
    applyLocalUpdate(update) {
      shipped.push(update);
    },
    onRemoteUpdate(listener) {
      remote = listener;
      return () => (remote = null);
    },
    onLineageReplacement: () => () => {},
    acknowledgeLineageReplacement: async () => [],
    close: async () => {},
  };
  const binding = await bindEngineYDoc(transport);
  const doc = binding.doc!;
  const element = document.createElement("div");
  document.body.append(element);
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
      noteHistory(doc),
      HistoryInput,
    ],
  });
  return {
    doc,
    editor,
    async take() {
      await binding.flushPendingLocalUpdates();
      return Y.mergeUpdates(shipped.splice(0));
    },
    receive: (update: Uint8Array) => remote!(update, 1),
    async stop() {
      editor.destroy();
      element.remove();
      await binding.destroy();
    },
  };
}

it("undo brings a deleted heading back at its old level for everyone, after its level changed in the same undo step", async () => {
  const note = "first\n\n## title\n\nlast\n";
  const seed = markdownToYDoc(note);
  const baseline = Y.encodeStateAsUpdate(seed);
  seed.destroy();
  const a = await desktop(baseline);
  const b = await desktop(baseline);
  const reopened = new Y.Doc();
  const shown = (person: typeof a) => `${serializeRichdocBody(person.editor.getJSON())}\n`;
  try {
    const { view } = a.editor;
    let at = -1;
    view.state.doc.forEach((node, position) => {
      if (node.type.name === "heading") at = position;
    });
    view.dispatch(view.state.tr.setNodeMarkup(at, undefined, { level: 3 }));
    view.dispatch(view.state.tr.delete(at, at + view.state.doc.nodeAt(at)!.nodeSize));
    b.receive(await a.take());
    expect(yDocToMarkdown(b.doc)).toBe("first\n\nlast\n");

    expect(a.editor.commands.undo()).toBe(true);
    b.receive(await a.take());
    Y.applyUpdate(reopened, Y.encodeStateAsUpdate(a.doc));
    expect({
      "first person's editor": shown(a),
      "second person's editor": shown(b),
      "first person's document": yDocToMarkdown(a.doc),
      "second person's document": yDocToMarkdown(b.doc),
      "first person's document, opened again": yDocToMarkdown(reopened),
    }).toEqual({
      "first person's editor": note,
      "second person's editor": note,
      "first person's document": note,
      "second person's document": note,
      "first person's document, opened again": note,
    });
  } finally {
    reopened.destroy();
    await a.stop();
    await b.stop();
  }
});
