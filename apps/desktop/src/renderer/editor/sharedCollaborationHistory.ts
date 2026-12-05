import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import * as Y from "yjs";

// Edit > Undo and Redo in the application menu reach the editor as
// beforeinput events, not keys. BodySequence binds only the keys, so
// without this Chromium would undo its own record of DOM edits instead of
// the document's history.
export const CollaborationHistoryInput = Extension.create({
  name: "dohcCollaborationHistoryInput",
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey("dohc-collaboration-history-input"),
        props: {
          handleDOMEvents: {
            beforeinput: (_view, event) => {
              if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo")
                return false;
              event.preventDefault();
              if (event.inputType === "historyUndo") editor.commands.undo();
              else editor.commands.redo();
              return true;
            },
          },
        },
      }),
    ];
  },
});

const bodySequenceHistories = new WeakMap<Y.Doc, Y.UndoManager>();

/**
 * One history for each format-2 note, shared by every pane on it. Editors never destroy a
 * history they are given; Yjs destroys it with its document.
 */
export function sharedBodySequenceHistory(
  doc: Y.Doc,
  create: (doc: Y.Doc) => Y.UndoManager,
): Y.UndoManager {
  let history = bodySequenceHistories.get(doc);
  if (!history) {
    history = create(doc);
    bodySequenceHistories.set(doc, history);
  }
  return history;
}
