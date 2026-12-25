import type { SharedAppWait } from "../ipc/bridgeContract";
import type { SharedAppWaits } from "../notices/sharedAppWaits";

/** The shared apps that wait, by app and by person, kept in memory as createSharedAppWaits keeps them. */
export function waitingApps() {
  const waiting = new Map<string, { says: string; at: SharedAppWait }>();
  const asked = new Map<string, { appRoot: string; order: number }>();
  let asks = 0;
  const waits: Pick<SharedAppWaits, "mark" | "ask" | "settle"> = {
    mark: () => asks,
    async ask(_workspaceId, { appRoot, waits: { words } }, at) {
      const { account, grantId, live, reference } = at;
      const key = reference === undefined ? appRoot : `${appRoot} for ${grantId}`;
      waiting.set(key, { says: words, at: { account, grantId, live, reference } });
      asked.set(key, { appRoot, order: ++asks });
    },
    async settle(_workspaceId, since, settled) {
      for (const [key, { at }] of waiting) {
        const { appRoot, order } = asked.get(key)!;
        if (order <= since && (await settled(appRoot, at))) waiting.delete(key);
      }
    },
  };
  return { waiting, waits };
}
