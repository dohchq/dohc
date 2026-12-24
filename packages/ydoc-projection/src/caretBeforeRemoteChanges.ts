import { Plugin, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import type * as Y from "yjs";

type PageCaret = Pick<Selection, "anchorNode" | "anchorOffset" | "focusNode" | "focusOffset">;

type Observed = EditorView & {
  domObserver: {
    currentSelection: { eq(caret: PageCaret): boolean };
    pendingRecords(): readonly MutationRecord[];
    flush(): void;
  };
};

const ENTER_READ_MS = 100;
const UNREAD_EDIT_READ_MS = 20;
/** How long after it takes focus ProseMirror puts its own caret back. A timer set for as long before it runs first. */
const FOCUS_RESTORE_MS = 20;
/** A tap focuses the editor within this. The slowest one logged on an iPhone simulator took 106 ms. */
const TAP_FOCUS_MS = 1_000;

/**
 * Has the editor take the caret where the browser last put it before it shows a change from
 * elsewhere. The browser moves the caret at once and tells the editor a moment later, and an
 * editor that redraws in between puts its older caret back, so the next key acts there. Only the
 * caret of the focused editor is read. While the page holds an edit the editor has not read,
 * the person is composing, or Android Chrome is still turning an Enter into a caret move, the
 * editor reads the page later on its own.
 *
 * It does the same when a tap focuses the editor. On a slow iPhone the editor can hear of the tap's
 * caret only after it has put its older one back, which on a fresh page is at the top.
 */
export function caretBeforeRemoteChanges(doc: Y.Doc): Plugin {
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const enterMovesCaret = /Android \d/u.test(agent) && /Chrome\/\d/u.test(agent);
  let enterPressedAt = Number.NEGATIVE_INFINITY;
  let tappedAt = Number.NEGATIVE_INFINITY;
  let readCaret = () => {};
  return new Plugin({
    props: {
      handleDOMEvents: {
        keydown(_view, event) {
          if (enterMovesCaret && event.keyCode === 13) enterPressedAt = Date.now();
          return false;
        },
        mousedown(view) {
          if (view.editable && !view.hasFocus()) tappedAt = Date.now();
          return false;
        },
        focus() {
          if (Date.now() - tappedAt < TAP_FOCUS_MS) setTimeout(() => readCaret(), FOCUS_RESTORE_MS);
          tappedAt = Number.NEGATIVE_INFINITY;
          return false;
        },
      },
    },
    view(editorView) {
      const view = editorView as Observed;
      readCaret = () => {
        if (view.isDestroyed || view.composing || !view.hasFocus()) return;
        if (Date.now() - enterPressedAt < ENTER_READ_MS) return;
        const unread = view.domObserver
          .pendingRecords()
          .some((record) => record.type !== "attributes" || record.target !== view.dom);
        if (unread) {
          setTimeout(() => {
            if (!view.isDestroyed) view.domObserver.flush();
          }, UNREAD_EDIT_READ_MS);
          return;
        }
        const caret = view.dom.ownerDocument.getSelection();
        if (!caret?.anchorNode || !caret.focusNode) return;
        if (!view.dom.contains(caret.anchorNode) || !view.dom.contains(caret.focusNode)) return;
        if (view.domObserver.currentSelection.eq(caret)) return;
        const { doc: content } = view.state;
        const moved = TextSelection.between(
          content.resolve(view.posAtDOM(caret.anchorNode, caret.anchorOffset)),
          content.resolve(view.posAtDOM(caret.focusNode, caret.focusOffset)),
        );
        if (!moved.eq(view.state.selection)) view.dispatch(view.state.tr.setSelection(moved));
      };
      const arriving = (transaction: Y.Transaction) => {
        if (!transaction.local) readCaret();
      };
      doc.on("beforeTransaction", arriving);
      return { destroy: () => doc.off("beforeTransaction", arriving) };
    },
  });
}
