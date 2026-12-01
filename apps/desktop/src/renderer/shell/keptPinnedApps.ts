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
  },
): KeptPinnedApps {
  const { versionId, shown, pinned, keptTabs, notApps } = input;
  const sameVersion = kept.versionId === versionId;
  const recent = (sameVersion ? kept.leastRecentFirst : []).filter(
    (root) => root !== shown && pinned.includes(root) && !notApps.has(root),
  );
  if (shown !== null) recent.push(shown);
  const room = Math.min(KEPT_PINNED_APPS, APP_VIEWS_PER_WINDOW - 1 - keptTabs);
  const count = Math.max(shown === null ? 0 : 1, room);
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
