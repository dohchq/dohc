import { APP_VIEWS_PER_WINDOW } from "../../ipc/bridgeContract";

export const KEPT_PINNED_APPS = 3;

export interface KeptPinnedApps {
  versionId: string;
  // Render order: first shown first. A page whose element moves makes Electron reload its app.
  order: readonly string[];
  leastRecentFirst: readonly string[];
}

export function nextKeptPinnedApps(
  kept: KeptPinnedApps,
  input: {
    versionId: string;
    shown: string | null;
    pinned: readonly string[];
    keptTabs: number;
    notApps: ReadonlySet<string>;
    hold?: string | null;
  },
): KeptPinnedApps {
  const { versionId, shown, pinned, keptTabs, notApps } = input;
  const sameVersion = kept.versionId === versionId;
  const heldCandidate =
    sameVersion &&
    input.hold &&
    input.hold !== shown &&
    pinned.includes(input.hold) &&
    kept.leastRecentFirst.includes(input.hold)
      ? input.hold
      : null;
  const shownViews = shown !== null && !notApps.has(shown) ? 1 : 0;
  const held =
    heldCandidate !== null &&
    (notApps.has(heldCandidate) || keptTabs + shownViews + 1 <= APP_VIEWS_PER_WINDOW)
      ? heldCandidate
      : null;
  const recent = (sameVersion ? kept.leastRecentFirst : []).filter(
    (root) => root !== shown && root !== held && pinned.includes(root) && !notApps.has(root),
  );
  if (held !== null) recent.push(held);
  if (shown !== null) recent.push(shown);
  const room = Math.min(KEPT_PINNED_APPS, APP_VIEWS_PER_WINDOW - 1 - keptTabs);
  const minCount = (shown === null ? 0 : 1) + (held === null ? 0 : 1);
  const count = Math.max(minCount, room);
  const keep = recent.slice(Math.max(0, recent.length - count));
  const order = sameVersion ? kept.order : [];
  return {
    versionId,
    order: [
      ...order.filter((root) => keep.includes(root)),
      ...keep.filter((root) => !order.includes(root)),
    ],
    leastRecentFirst: keep,
  };
}
