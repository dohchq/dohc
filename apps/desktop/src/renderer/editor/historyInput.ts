import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { EDIT_HISTORY_EVENTS } from "../../ipc/channels";

// Undo and Redo that arrive as events, not keys, run the page's own history.
// Edit > Undo and Redo come from the preload as EDIT_HISTORY_EVENTS; the
// Windows and Linux text menu's come as beforeinput, where Chromium would
// otherwise undo its own record of DOM edits. The page takes each, even with
// nothing to undo, so Chromium never edits behind the document's back.
export const HistoryInput = Extension.create({
  name: "dohcHistoryInput",
  addProseMirrorPlugins() {
    const editor = this.editor;
    const run = (command: "undo" | "redo", event: Event) => {
      // A field inside the page, such as a code block's language, keeps its own.
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
        return false;
      event.preventDefault();
      if (command === "undo") editor.commands.undo();
      else editor.commands.redo();
      return true;
    };
    return [
      new Plugin({
        key: new PluginKey("dohc-history-input"),
        props: {
          handleDOMEvents: {
            [EDIT_HISTORY_EVENTS.undo]: (_view: unknown, event: Event) => run("undo", event),
            [EDIT_HISTORY_EVENTS.redo]: (_view: unknown, event: Event) => run("redo", event),
            beforeinput: (_view, event) =>
              event.inputType === "historyUndo"
                ? run("undo", event)
                : event.inputType === "historyRedo"
                  ? run("redo", event)
                  : false,
          },
        },
      }),
    ];
  },
});
