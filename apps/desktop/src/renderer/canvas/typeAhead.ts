import { captureOrphanedDraft, dismissOrphanedDraft } from "../orphanedDrafts";
import {
  notifyPendingEditorDraftSettled,
  registerPendingEditorDraft,
} from "../pendingEditorDrafts";

// What someone types between asking for a new note and its editor taking
// focus. Creating and loading the note takes a moment, and without this the
// first words went to the canvas, where a letter can be a shortcut.
//
// One hold at a time, owned by the note that asked for it: a newer note's
// hold replaces it, and only the owner takes it. It ends when the editor takes
// the text, on a press anywhere, on a key in a field, dialog or control the
// person moved to, such as Search, or HOLD_MS after the last key, whichever
// comes first. Text no editor took is then set aside in Recovery, and an
// editor that opens later takes it from there.
const HOLD_MS = 5_000;
const ELSEWHERE =
  "input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=dialog], [role=alertdialog]";

type NewNote = { workspaceId: string; versionId: string | undefined; path: string };
export type TypeAheadHold = {
  text: string;
  note: NewNote;
  /** The copy of `text` in Recovery. */
  draft: (NewNote & { id: number }) | undefined;
  /** A newer note asked for typing, so this note no longer takes focus. */
  replaced: boolean;
  /** The note could not be made or placed, so no editor is coming. */
  refused: boolean;
  /** Try again asked for this one. */
  again: boolean;
  /** The person moved focus while typing was held. */
  moved: boolean;
  end: () => void;
};
let held: TypeAheadHold | null = null;
// The newest note, even after a press ended its typing.
let newest: TypeAheadHold | null = null;

/** Holds typing for `note`. Try again passes the `earlier` hold, whose text goes on here. */
export function holdTypeAhead(note: NewNote, earlier?: TypeAheadHold): TypeAheadHold {
  if (newest) newest.replaced = true;
  held?.end();
  const hold: TypeAheadHold = {
    text: earlier?.text ?? "",
    note,
    draft: earlier?.draft,
    replaced: false,
    refused: false,
    again: earlier !== undefined,
    moved: false,
    end,
  };
  if (earlier) Object.assign(earlier, { text: "", draft: undefined });
  newest = hold;
  let timer = setTimeout(end, HOLD_MS);
  function onKey(event: KeyboardEvent) {
    const on = event.target;
    if (on instanceof Element && on !== document.body && (hold.moved || on.closest(ELSEWHERE)))
      return end();
    if (event.key === "Tab" || event.key === "F6") hold.moved = true;
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "Backspace") hold.text = hold.text.slice(0, -1);
    else if (event.key === "Enter") hold.text += "\n";
    else if ([...event.key].length === 1) hold.text += event.key;
    else return;
    clearTimeout(timer);
    timer = setTimeout(end, HOLD_MS);
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function end() {
    if (held !== hold) return;
    held = null;
    clearTimeout(timer);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", end, true);
    setAside(hold);
    unregister();
    notifyPendingEditorDraftSettled();
  }
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerdown", end, true);
  held = hold;
  // A version change or an exit sets the text aside first.
  const unregister = registerPendingEditorDraft(
    () => held === hold && hold.text.trim() !== "",
    async () => end(),
    end,
  );
  releaseFocus(hold);
  return hold;
}

function setAside(hold: TypeAheadHold): void {
  if (!hold.text.trim()) return;
  const { note, draft } = hold;
  const id = captureOrphanedDraft(
    note.workspaceId,
    note.path,
    hold.text,
    undefined,
    note.versionId,
  );
  hold.draft = { ...note, id };
  dismiss(draft);
}

function dismiss(draft: TypeAheadHold["draft"]): void {
  if (draft) void dismissOrphanedDraft(draft.workspaceId, draft.path, draft.id);
}

// Space or Enter would press a control that has focus, such as the button that
// asked for the note.
function releaseFocus(hold: TypeAheadHold): void {
  const on = document.activeElement;
  if (held === hold && !hold.moved && on instanceof HTMLElement && !on.closest(ELSEWHERE))
    on.blur();
}

/** The note's name was taken, so it has another. */
export function renameTypeAhead(hold: TypeAheadHold, path: string): void {
  hold.note = { ...hold.note, path };
  if (hold.draft) setAside(hold);
}

/** The note was refused. Most of its words come after that, so typing stays held. */
export function refuseTypeAhead(hold: TypeAheadHold): void {
  hold.refused = true;
  // The Library returns focus to the button that opened it.
  releaseFocus(hold);
}

/** Whether typing is held for a note that is still opening. */
export const isTypingAhead = () => held !== null;

/** Ends the current hold as a press anywhere does. */
export function endTypeAhead(): void {
  held?.end();
}

/** Ends this hold and offers what was typed to its note's editor. Whether `insert` took it. */
export function takeTypeAhead(
  hold: TypeAheadHold | undefined,
  insert: (text: string) => boolean,
): boolean {
  if (!hold) return false;
  // A note doesn't start with a space, which Markdown would have to escape.
  const typed = hold.text.replace(/^ +/, "");
  const taken = typed !== "" && insert(typed);
  if (taken) {
    dismiss(hold.draft);
    hold.text = "";
    hold.draft = undefined;
  }
  hold.end();
  return taken;
}
