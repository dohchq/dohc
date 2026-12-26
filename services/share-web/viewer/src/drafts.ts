// Unsent text, kept per composer for the life of the tab, so moving between files, Groups and tabs never loses it.
// Session storage holds it across a reload; a tab that blocks storage keeps it in memory for the page's life.
const PREFIX = "dohc.draft.";
const memory = new Map<string, string>();

export function readDraft(key: string): string {
  if (memory.has(key)) return memory.get(key)!;
  try {
    const stored = sessionStorage.getItem(PREFIX + key);
    if (stored !== null) return stored;
  } catch {
    /* No stored draft is available. */
  }
  return "";
}

/** An empty text clears the draft. */
export function writeDraft(key: string, text: string): void {
  try {
    if (text) sessionStorage.setItem(PREFIX + key, text);
    else sessionStorage.removeItem(PREFIX + key);
    memory.delete(key);
  } catch {
    // A failed write can leave an older draft in storage, including after a clear.
    memory.set(key, text);
  }
}
