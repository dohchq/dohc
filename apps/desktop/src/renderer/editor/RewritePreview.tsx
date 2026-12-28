import { useEffect, useState } from "react";
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { useEditorState } from "@tiptap/react";
import { markTypedPunctuation } from "@dohc/ydoc-projection/literal-punctuation";
import type * as Y from "yjs";
import { shortcutText } from "../../shortcuts/shortcutRegistry";
import { GhostButton, PrimaryButton, SecondaryButton } from "../ui/controls";
import { isComposingKey } from "../ui/keys";
import { dragCarriesFiles } from "./imagePaste";

// A selection holds the immutable document in which its offsets were captured.
// Even an identical passage elsewhere must never become the target of this draft.
function current(editor: Editor, selection: TextSelection) {
  return (
    !editor.isDestroyed &&
    editor.isEditable &&
    editor.state.doc === selection.$from.doc &&
    editor.state.selection.eq(selection)
  );
}

export function RewritePreview({
  editor,
  selection,
  history,
  onClose,
}: {
  editor: Editor;
  selection: TextSelection;
  history: Y.UndoManager;
  onClose: () => void;
}) {
  const { from, to } = selection;
  const [before] = useState(() => selection.$from.doc.textBetween(from, to));
  const [after, setAfter] = useState("");
  const [applied, setApplied] = useState<{
    caret: TextSelection;
    step: Y.UndoManager["undoStack"][number];
  } | null>(null);
  const valid = useEditorState({
    editor,
    selector: () => current(editor, applied?.caret ?? selection),
  });
  useEffect(() => {
    if (applied && !valid) onClose();
  }, [applied, valid, onClose]);

  const close = () => {
    onClose();
    if (!editor.isDestroyed) editor.view.focus();
  };

  if (applied) {
    const undo = () => {
      if (current(editor, applied.caret) && history.undoStack.at(-1) === applied.step) {
        editor.commands.undo();
      }
      close();
    };
    return (
      <div className="sticky bottom-0 z-30 flex flex-wrap items-center justify-end gap-2 border-t border-line bg-panel px-3 py-2 text-[13px]">
        <span role="status">Rewrite applied</span>
        <SecondaryButton
          onClick={undo}
          title={shortcutText("editor-undo", window.dohcDesktop?.platform)}
        >
          Undo
        </SecondaryButton>
        <GhostButton size="toolbar" onClick={close}>
          Dismiss
        </GhostButton>
      </div>
    );
  }

  const multiline = /[\r\n]/.test(after);
  const changed = !multiline && after.trim() !== "" && after !== before;
  const apply = () => {
    if (!changed || !current(editor, selection) || editor.view.composing) return;
    const { view } = editor;
    const end = from + after.length;
    const tr = view.state.tr.replaceWith(from, to, view.state.schema.text(after));
    markTypedPunctuation(tr, from, end);
    const caret = TextSelection.create(tr.doc, end);
    tr.setSelection(caret).setMeta("preventAutolink", true);
    const previous = history.undoStack.at(-1);
    history.stopCapturing();
    view.dispatch(tr);
    history.stopCapturing();
    // A live note can refuse a write. Never offer Undo for an earlier edit.
    const step = history.undoStack.at(-1);
    if (step && step !== previous && view.state.doc.eq(tr.doc)) {
      setApplied({ caret, step });
      view.focus();
    }
  };

  return (
    <section
      aria-label="Try rewrite"
      className="sticky bottom-0 z-30 max-h-[85cqh] overflow-auto border-t border-line bg-panel px-3 py-2 text-[13px] text-ink"
      onDropCapture={(event) => {
        // A file dropped here must not reach the page's image drop zone.
        if (dragCarriesFiles(event.dataTransfer)) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (isComposingKey(event)) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        } else if (
          event.target instanceof HTMLTextAreaElement &&
          event.key === "Enter" &&
          (event.metaKey || event.ctrlKey)
        ) {
          event.preventDefault();
          event.stopPropagation();
          apply();
        }
      }}
    >
      <div className="mx-auto grid max-w-(--dohc-editor-measure) gap-2">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-2">
          <div className="min-w-0">
            <div className="mb-1 text-xs font-medium text-muted">Before</div>
            <div
              className="max-h-20 overflow-auto py-1.5 whitespace-pre-wrap select-text wrap-anywhere"
              dir="auto"
            >
              {before}
            </div>
          </div>
          <label className="min-w-0">
            <span className="mb-1 block text-xs font-medium text-muted">After</span>
            <textarea
              autoFocus
              autoComplete="off"
              spellCheck={false}
              dir="auto"
              rows={3}
              data-framed-input=""
              className="block w-full resize-none rounded-md border border-line bg-bg px-2 py-1.5 text-ink"
              value={after}
              placeholder="Write or paste a replacement"
              onChange={(event) => setAfter(event.currentTarget.value)}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span role="status" className="mr-auto text-xs text-muted">
            {!valid
              ? "Page or selection changed. Copy your draft, cancel and reselect."
              : multiline
                ? "Use one paragraph without line breaks."
                : "Preview only"}
          </span>
          <GhostButton size="toolbar" onClick={close}>
            Cancel
          </GhostButton>
          <PrimaryButton
            disabled={!valid || !changed}
            onClick={apply}
            title={
              window.dohcDesktop?.platform === "darwin" ? "Apply (⌘Enter)" : "Apply (Ctrl+Enter)"
            }
          >
            Apply
          </PrimaryButton>
        </div>
      </div>
    </section>
  );
}
