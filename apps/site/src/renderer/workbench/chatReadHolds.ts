import { useSyncExternalStore } from "react";
import { bridge } from "../../../../desktop/src/renderer/bridge";

type ChatReadHold = { workspaceId: string; channelId: string; readBeforeLanding: number | null };

function createChatReadHolds() {
  let reads = 0;
  let holds: readonly ChatReadHold[] = [];
  const listeners = new Set<(settled?: string) => void>();
  const publish = (next: readonly ChatReadHold[], settled?: string) => {
    holds = next;
    for (const listener of listeners) listener(settled);
  };
  const subscribe = (listener: (settled?: string) => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  return {
    nextRead: () => ++reads,
    snapshot: () => holds,
    subscribe,
    onSettled: (workspaceId: string, listener: () => void) =>
      subscribe((settled) => settled === workspaceId && listener()),
    hold(workspaceId: string, channelId: string) {
      const pressed: ChatReadHold = { workspaceId, channelId, readBeforeLanding: null };
      publish([...holds, pressed]);
      return {
        landed: () =>
          publish(
            holds.map((hold) => (hold === pressed ? { ...hold, readBeforeLanding: reads } : hold)),
            workspaceId,
          ),
        failed: () =>
          publish(
            holds.filter((hold) => hold !== pressed),
            workspaceId,
          ),
      };
    },
  };
}

const stores = new WeakMap<object, ReturnType<typeof createChatReadHolds>>();

export function chatReadHolds() {
  const api = bridge();
  const store = stores.get(api) ?? createChatReadHolds();
  stores.set(api, store);
  return store;
}

export const nextChatRead = () => chatReadHolds().nextRead();
export function useChatReadHolds(): readonly ChatReadHold[] {
  const store = chatReadHolds();
  return useSyncExternalStore(store.subscribe, store.snapshot);
}

export function chatReadHeld(
  holds: readonly ChatReadHold[],
  workspaceId: string,
  channelId: string,
  readAt: number,
): boolean {
  return holds.some(
    (hold) =>
      hold.workspaceId === workspaceId &&
      hold.channelId === channelId &&
      (hold.readBeforeLanding === null || readAt <= hold.readBeforeLanding),
  );
}
