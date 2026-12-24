// What someone types between asking for a new note and its editor taking
// focus. Creating and loading the note takes a moment, and without this the
// first words went to the canvas, where a letter can be a shortcut.
//
// One hold at a time, owned by the note that asked for it: a newer note's
// hold replaces it, and only the owner takes it. It ends when the editor takes
// the text, on a press anywhere, on a key in a field the person moved to, such
// as Search, or after HOLD_MS, whichever comes first.
const HOLD_MS = 5_000;
const FIELD = "input, textarea, select, [contenteditable]:not([contenteditable=false])";

// `replaced`: a newer note asked for typing, so this note no longer takes focus.
export type TypeAheadHold = { text: string; replaced: boolean; end: () => void };
let held: TypeAheadHold | null = null;
// The newest note, even after a press ended its typing.
let newest: TypeAheadHold | null = null;

export function holdTypeAhead(): TypeAheadHold {
  if (newest) newest.replaced = true;
  held?.end();
  const hold = { text: "", replaced: false, end };
  newest = hold;
  const timer = setTimeout(end, HOLD_MS);
  function onKey(event: KeyboardEvent) {
    if (event.target instanceof Element && event.target.closest(FIELD)) return end();
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "Backspace") hold.text = hold.text.slice(0, -1);
    else if (event.key === "Enter") hold.text += "\n";
    else if ([...event.key].length === 1) hold.text += event.key;
    else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function end() {
    clearTimeout(timer);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", end, true);
    if (held === hold) held = null;
  }
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerdown", end, true);
  held = hold;
  return hold;
}

/** Whether typing is held for a note that is still opening. */
export const isTypingAhead = () => held !== null;

/** Ends the current hold as a press anywhere does, and drops its text. */
export function endTypeAhead(): void {
  held?.end();
}

/** Ends this hold and returns what was typed during it, if it is still held. */
export function takeTypeAhead(hold: TypeAheadHold | undefined): string {
  if (!hold || held !== hold) return "";
  hold.end();
  return hold.text;
}
