// What someone types between asking for a new note and its editor taking
// focus. Creating and loading the note takes a moment, and without this the
// first words went to the canvas, where a letter can be a shortcut.
//
// One hold at a time. It ends when the editor takes the text, on a press
// anywhere, on a key in a field the person moved to, such as Search, or after
// HOLD_MS, whichever comes first.
const HOLD_MS = 5_000;
const FIELD = "input, textarea, select, [contenteditable]:not([contenteditable=false])";

let held: { text: string; end: () => void } | null = null;

export function holdTypeAhead(): void {
  held?.end();
  const hold = { text: "", end };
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
}

/** Ends the hold and returns what was typed during it. */
export function takeTypeAhead(): string {
  const hold = held;
  hold?.end();
  return hold?.text ?? "";
}
