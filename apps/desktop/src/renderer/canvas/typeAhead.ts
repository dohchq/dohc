// What someone types between asking for a new note and its editor taking
// focus. Creating and loading the note takes a moment, and without this the
// first words went to the canvas, where a letter can be a shortcut.
//
// One hold at a time, owned by the note that asked for it: a newer note's
// hold replaces it, and only the owner takes it. It ends when the editor takes
// the text, on a press anywhere, on a key in a field the person moved to, such
// as Search, or HOLD_MS after the last key, whichever comes first.
const HOLD_MS = 5_000;
const FIELD = "input, textarea, select, [contenteditable]:not([contenteditable=false])";

export type TypeAheadHold = {
  text: string;
  /** A newer note asked for typing, so this note no longer takes focus. */
  replaced: boolean;
  /** Where the caret goes in a note that opens with nothing typed since. */
  caret: "start" | "end";
  end: () => void;
  /** What a refused note does with its words when the hold ends. */
  keep?: ((text: string) => void) | undefined;
  /** Settles once a refused note's words are in its file. */
  kept?: Promise<void>;
};
let held: TypeAheadHold | null = null;
// The newest note, even after a press ended its typing.
let newest: TypeAheadHold | null = null;

// Space or Enter would press a control that has focus, such as the button that asked for the note.
function releaseFocus() {
  const on = document.activeElement;
  if (on instanceof HTMLElement && !on.closest(FIELD)) on.blur();
}

export function holdTypeAhead(text = ""): TypeAheadHold {
  if (newest) newest.replaced = true;
  held?.end();
  releaseFocus();
  const hold: TypeAheadHold = { text, replaced: false, caret: "start", end };
  newest = hold;
  let timer = setTimeout(end, HOLD_MS);
  function onKey(event: KeyboardEvent) {
    if (event.target instanceof Element && event.target.closest(FIELD)) return end();
    // Nothing has focus once a note is refused, so a control that does is one the person moved to.
    if (hold.keep && event.target !== document.body) return end();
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
    clearTimeout(timer);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", end, true);
    if (held === hold) held = null;
    const keep = hold.keep;
    hold.keep = undefined;
    if (hold.text) keep?.(hold.text);
  }
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerdown", end, true);
  held = hold;
  return hold;
}

/**
 * Keeps the words of a note that was refused. Most of them come after the
 * refusal, so typing stays held, and `keep` gets all of it when the hold ends.
 */
export function keepTypeAhead(hold: TypeAheadHold, keep: (text: string) => void): void {
  hold.keep = keep;
  if (held !== hold) return hold.end();
  // The Library returns focus to the button that opened it.
  releaseFocus();
}

/** Whether typing is held for a note that is still opening. */
export const isTypingAhead = () => held !== null;

/** Ends the current hold as a press anywhere does. Only a refused note keeps its text. */
export function endTypeAhead(): void {
  held?.end();
}

/** Ends this hold and returns what was typed during it, if it is still held. */
export function takeTypeAhead(hold: TypeAheadHold | undefined): string {
  if (!hold || held !== hold) return "";
  hold.end();
  return hold.text;
}
