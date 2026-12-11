import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { EDIT_HISTORY_EVENTS } from "../../ipc/channels";

// Undo and Redo that arrive as events, not keys, run the page's own history.
// Edit > Undo and Redo come from the preload as EDIT_HISTORY_EVENTS; the
// Windows and Linux text menu's come as beforeinput, where Chromium would
// otherwise undo its own record of DOM edits. The page takes each, even with
// nothing to undo, so Chromium never edits behind the document's back. A
// read-only page takes them too and changes nothing.
export const HistoryInput = Extension.create({
  name: "dohcHistoryInput",
  addProseMirrorPlugins() {
    const editor = this.editor;
    const run = (command: "undo" | "redo", view: EditorView, event: Event) => {
      // A field inside the page, such as a code block's language, keeps its own.
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
        return false;
      event.preventDefault();
      if (!view.editable) return true;
      if (command === "undo") editor.commands.undo();
      else editor.commands.redo();
      return true;
    };
    return [
      new Plugin({
        key: new PluginKey("dohc-history-input"),
        props: {
          handleDOMEvents: {
            [EDIT_HISTORY_EVENTS.undo]: (view: EditorView, event: Event) =>
              run("undo", view, event),
            [EDIT_HISTORY_EVENTS.redo]: (view: EditorView, event: Event) =>
              run("redo", view, event),
            beforeinput: (view, event) =>
              event.inputType === "historyUndo"
                ? run("undo", view, event)
                : event.inputType === "historyRedo"
                  ? run("redo", view, event)
                  : false,
          },
        },
      }),
    ];
  },
});
