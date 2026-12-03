// Explorer's Set icon… on a page opens the page, then asks its header to open
// the icon picker, so the icon is written the way the header writes it. The
// key names the workspace and path; the page with that key takes the request.
let pending: string | null = null;
const listeners = new Set<() => void>();

export function pageIconRequestKey(workspaceId: string, path: string): string {
  return `${workspaceId}\u0000${path}`;
}

export function requestPageIcon(key: string): void {
  pending = key;
  for (const listener of listeners) listener();
}

export function pendingPageIconRequest(): string | null {
  return pending;
}

export function takePageIconRequest(key: string | undefined): boolean {
  if (key === undefined || pending !== key) return false;
  pending = null;
  for (const listener of listeners) listener();
  return true;
}

export function subscribePageIconRequests(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
