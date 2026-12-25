import type { SharedAppWait } from "../ipc/bridgeContract";
import type { SharedAppWaits } from "../notices/sharedAppWaits";

/** The shared apps that wait, by app and by person, kept in memory as the notice store keeps them. */
export function waitingApps() {
  const waiting = new Map<string, { says: string; at: SharedAppWait }>();
  const asked = new Map<string, { appRoot: string; atMs: number }>();
  const waits: Pick<SharedAppWaits, "ask" | "settle"> = {
    async ask(_workspaceId, { appRoot, waits: { words } }, at) {
      const { account, grantId, live, reference } = at;
      const key = reference === undefined ? appRoot : `${appRoot} for ${grantId}`;
      waiting.set(key, { says: words, at: { account, grantId, live, reference } });
      asked.set(key, { appRoot, atMs: Date.now() });
    },
    async settle(_workspaceId, sinceMs, settled) {
      for (const [key, { at }] of waiting) {
        const { appRoot, atMs } = asked.get(key)!;
        if (atMs <= sinceMs && (await settled(appRoot, at))) waiting.delete(key);
      }
    },
  };
  return { waiting, waits };
}
