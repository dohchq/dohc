// Whether this window has focus, as main last said. Focus that moves into an
// app's webview leaves the window focused, though this document loses it.
// Until main says, the window counts as unfocused.
let focused = false;
const listeners = new Set<() => void>();
// When focus came and went, oldest first.
const turns: { at: number; focused: boolean }[] = [];

export function initWindowFocus(): void {
  window.dohcDesktop?.onWindowFocused((event) => {
    focused = event.focused;
    // Main can say the same thing twice.
    if (turns.at(-1)?.focused !== focused) turns.push({ at: Date.now(), focused });
    if (turns.length > 100) turns.shift();
    document.documentElement.toggleAttribute("data-window-inactive", !focused);
    for (const listener of listeners) listener();
  });
}

export function windowFocused(): boolean {
  return focused;
}

/** Whether this window had focus at `at`, a recent time in ms. */
export function windowWasFocused(at: number): boolean {
  return turns.findLast((turn) => turn.at <= at)?.focused ?? false;
}

// Calls `listener` each time main says the window gained or lost focus.
export function watchWindowFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
