import { Plugin } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import type * as Y from "yjs";

type Observed = EditorView & {
  domObserver: { pendingRecords(): readonly unknown[]; flush(): void };
};

/**
 * Has the editor take the caret where the browser last put it before it shows a change from
 * elsewhere. The browser moves the caret at once and tells the editor a moment later, and an
 * editor that redraws in between puts its older caret back, so the next key acts there. Only the
 * caret is read: while the page holds changes the editor has not read, or the person is
 * composing, nothing is.
 */
export function caretBeforeRemoteChanges(doc: Y.Doc): Plugin {
  return new Plugin({
    view(editorView) {
      const view = editorView as Observed;
      const readCaret = (transaction: Y.Transaction) => {
        if (transaction.local || view.composing) return;
        if (view.domObserver.pendingRecords().length === 0) view.domObserver.flush();
      };
      doc.on("beforeTransaction", readCaret);
      return { destroy: () => doc.off("beforeTransaction", readCaret) };
    },
  });
}
