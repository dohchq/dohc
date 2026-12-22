// The canvas each account last opened in this browser, by home. Only IDs are kept, and signing out clears them.
const PREFIX = "dohc.last-canvas.";
type Last = Record<string, string>;

function read(accountId: string): Last {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PREFIX + accountId) ?? "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Last) : {};
  } catch {
    return {};
  }
}

export function lastCanvas(accountId: string, workspaceId: string): string | null {
  const id = read(accountId)[workspaceId];
  return typeof id === "string" ? id : null;
}

export function rememberCanvas(accountId: string, workspaceId: string, canvasId: string): void {
  try {
    localStorage.setItem(
      PREFIX + accountId,
      JSON.stringify({ ...read(accountId), [workspaceId]: canvasId }),
    );
  } catch {
    /* Without storage, the next visit opens the first canvas. */
  }
}

export function forgetCanvases(accountId: string): void {
  try {
    localStorage.removeItem(PREFIX + accountId);
  } catch {
    /* Nothing was kept. */
  }
}
