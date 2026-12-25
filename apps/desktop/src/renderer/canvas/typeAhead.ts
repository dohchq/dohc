import {
  captureOrphanedDraft,
  dismissOrphanedDraft,
  orphanedDraftPath,
  orphanedDraftStoreSettled,
} from "../orphanedDrafts";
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
// the text, on a press anywhere, on Tab or F6, on a key in a field or dialog
// the person moved to, such as Search, or HOLD_MS after the last key, whichever
// comes first. Text no editor took is then set aside in Recovery. The editor of
// a note made blank takes it from there if it opens later, but not after a
// refusal: by then another note can be at the path.
const HOLD_MS = 5_000;
const ELSEWHERE =
  "input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=dialog], [role=alertdialog]";

type NewNote = { workspaceId: string; versionId: string | undefined; path: string };
export type TypeAheadHold = {
  text: string;
  note: NewNote;
  /** The copy of `text` in Recovery, made when typing ends. */
  draft: number | undefined;
  /** A newer note asked for typing, so this note no longer takes focus. */
  replaced: boolean;
  /** The note could not be made or placed, so no editor is coming. */
  refused: boolean;
  /** The note has no text yet. If it has some when it opens, it can be another note. */
  blank: boolean;
  end: () => void;
};
let held: TypeAheadHold | null = null;
// The newest note, even after a press ended its typing.
let newest: TypeAheadHold | null = null;

export function holdTypeAhead(note: NewNote, blank = true): TypeAheadHold {
  if (newest) newest.replaced = true;
  held?.end();
  const hold: TypeAheadHold = {
    text: "",
    note,
    draft: undefined,
    replaced: false,
    refused: false,
    blank,
    end,
  };
  newest = hold;
  let timer = setTimeout(end, HOLD_MS);
  function onKey(event: KeyboardEvent) {
    if (event.target instanceof Element && event.target.closest(ELSEWHERE)) return end();
    // The control these move to gets its own keys.
    if (event.key === "Tab" || event.key === "F6") return end();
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
    async () => {
      end();
      if (hold.draft !== undefined) await orphanedDraftStoreSettled(hold.draft);
    },
    end,
  );
  releaseFocus(hold);
  return hold;
}

function setAside(hold: TypeAheadHold): void {
  if (!hold.text.trim()) return;
  const { workspaceId, path, versionId } = hold.note;
  hold.draft = captureOrphanedDraft(workspaceId, path, hold.text, undefined, versionId);
}

/** Where Recovery has this text. Undefined before typing ends, and once the person dismisses it. */
function setAsideAt({ note, draft }: TypeAheadHold): string | undefined {
  return draft === undefined ? undefined : orphanedDraftPath(note.workspaceId, draft);
}

// Space or Enter would press a control that has focus, such as the button that
// asked for the note.
function releaseFocus(hold: TypeAheadHold): void {
  const on = document.activeElement;
  if (held === hold && on instanceof HTMLButtonElement && !on.closest(ELSEWHERE)) on.blur();
}

/** The note's name was taken, so it has another. */
export function renameTypeAhead(hold: TypeAheadHold, path: string): void {
  const { note, draft } = hold;
  const earlier = setAsideAt(hold);
  hold.note = { ...note, path };
  if (draft === undefined || earlier === undefined) return;
  setAside(hold);
  void dismissOrphanedDraft(note.workspaceId, earlier, draft);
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
  const { note, draft } = hold;
  const aside = setAsideAt(hold);
  // Text set aside stays there once dismissed, or if the note was made with text,
  // which can't be told from another note at the path.
  const stays = draft !== undefined && (aside === undefined || !hold.blank);
  // A note doesn't start with a space, which Markdown would have to escape.
  const typed = stays ? "" : hold.text.replace(/^ +/, "");
  const taken = typed !== "" && insert(typed);
  if (taken) {
    hold.text = "";
    hold.draft = undefined;
    if (draft !== undefined && aside !== undefined)
      void dismissOrphanedDraft(note.workspaceId, aside, draft);
  }
  hold.end();
  return taken;
}
