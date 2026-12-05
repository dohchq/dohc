// @vitest-environment jsdom
import { expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { createBodySequenceHistory } from "@dohc/ydoc-projection/body-sequence-editor";
import { BodySequence } from "@dohc/ydoc-projection/body-sequence-tiptap";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { RedoKeys } from "./redoKeys";

const cyrillicRedo = { key: "я", code: "KeyQ", keyCode: 81, shiftKey: true };

for (const { history, extensions, cyrillic } of [
  {
    history: "the shared document's",
    extensions: (doc: Y.Doc) => [
      StarterKit.configure({ undoRedo: false, trailingNode: false }),
      BodySequence.configure({
        sequence: doc.getText(BODY_SEQUENCE_FIELD),
        containers: doc.getMap(BODY_CONTAINERS_FIELD),
        history: createBodySequenceHistory(doc),
      }),
    ],
    cyrillic: false,
  },
  {
    history: "the local editor's",
    extensions: () => [StarterKit.configure({ trailingNode: false })],
    cyrillic: true,
  },
])
  it(`takes Redo with nothing left to redo in ${history} history without undoing or reaching the browser`, () => {
    const doc = markdownToYDoc("");
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: [...extensions(doc), RedoKeys],
    });
    const key = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        ...init,
      });
      editor.view.dom.dispatchEvent(event);
      return event;
    };
    try {
      editor.commands.insertContent("Hello");
      key({ key: "z", keyCode: 90 });
      expect(editor.getText()).toBe("");
      key(cyrillicRedo);
      expect(editor.getText()).toBe(cyrillic ? "Hello" : "");
      key({ key: "z", keyCode: 90, shiftKey: true });
      expect(editor.getText()).toBe("Hello");

      // Caps Lock reports a lowercase key under Shift.
      for (const redo of [
        { key: "z", keyCode: 90, shiftKey: true },
        { key: "Z", keyCode: 90, shiftKey: true },
        { key: "y", keyCode: 89 },
      ]) {
        expect(key(redo).defaultPrevented).toBe(true);
        expect(editor.getText()).toBe("Hello");
      }
      expect(key(cyrillicRedo).defaultPrevented).toBe(cyrillic);
      expect(editor.getText()).toBe("Hello");
    } finally {
      editor.destroy();
      doc.destroy();
    }
  });
