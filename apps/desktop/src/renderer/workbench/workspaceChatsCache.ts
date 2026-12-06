import { useSyncExternalStore } from "react";
import type {
  ChatChannelRecord,
  DohcDesktopBridge,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";

// Session-scoped cache of active Groups and Agents from workspaces opened in this window.
// Fenced by active account session and workspace access fingerprint; never stores unread counts.

export interface CachedWorkspaceChat {
  readonly id: string;
  readonly kind: "channel" | "agent";
  readonly name: string;
  readonly agentId?: string;
}

export interface WorkspaceChatsEntry {
  readonly accessFingerprint: string;
  readonly chats: readonly CachedWorkspaceChat[];
}

export interface WorkspaceChatsSnapshot {
  readonly accountKey: string | null | undefined;
  readonly entries: ReadonlyMap<string, WorkspaceChatsEntry>;
}

/** Deterministic fingerprint of a workspace's access and membership shape. */
export function workspaceAccessFingerprint(ws: WorkspaceSummary): string {
  const sv = ws.shareView;
  if (!sv) return `own:${ws.kind}:${ws.mode}`;
  const groups = (sv.groupLevels?.groups ?? [])
    .map((g) => `${g.channelWireId}=${g.level}`)
    .sort()
    .join(",");
  return JSON.stringify([
    sv.shareId ?? null,
    sv.recipientUserId ?? null,
    sv.membership === true,
    sv.role ?? null,
    sv.access ?? null,
    sv.ended === true,
    sv.updatingAccess === true,
    sv.damaged === true,
    sv.groupLevels?.groupDefault ?? null,
    groups,
  ]);
}

/** True when a workspace can show Chats (own workspaces and live memberships). */
export function isWorkspaceChatsEligible(
  ws: WorkspaceSummary,
  accountKey: string | null | undefined,
): boolean {
  const sv = ws.shareView;
  if (!sv) return true;
  return (
    sv.membership === true && !sv.ended && !sv.updatingAccess && !sv.damaged && accountKey !== null
  );
}

export const cachedWorkspaceChatsFrom = (
  groups: readonly ChatChannelRecord[],
  agents: readonly ChatChannelRecord[],
): readonly CachedWorkspaceChat[] => [
  ...groups.map((c) => ({ id: c.id, kind: "channel" as const, name: c.name })),
  ...agents.map((c) => ({
    id: c.id,
    kind: "agent" as const,
    name: c.name,
    ...(c.agentId ? { agentId: c.agentId } : {}),
  })),
];

export function createWorkspaceChatsCache(
  api?: Partial<Pick<DohcDesktopBridge, "onCloudSessionChanged">>,
) {
  let accountKey: string | null | undefined;
  let sessionChanging = false;
  let entries = new Map<string, WorkspaceChatsEntry>();
  let snapshot: WorkspaceChatsSnapshot = { accountKey, entries };
  const listeners = new Set<() => void>();
  let following = false;

  const publish = () => {
    snapshot = { accountKey, entries: new Map(entries) };
    for (const listener of [...listeners]) listener();
  };
  const clearTo = (nextKey: string | null | undefined) => {
    const changed = accountKey !== nextKey || entries.size > 0;
    accountKey = nextKey;
    entries = new Map();
    if (changed) publish();
  };
  const follow = () => {
    if (following || typeof api?.onCloudSessionChanged !== "function") return;
    following = true;
    api.onCloudSessionChanged(({ sessionKey, phase }) => {
      if (phase === "changing") {
        sessionChanging = true;
        clearTo(sessionKey);
      } else {
        sessionChanging = false;
        if (accountKey !== sessionKey) clearTo(sessionKey);
      }
    });
  };

  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      follow();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    syncSession(nextKey: string | null): void {
      follow();
      if (sessionChanging) return;
      if (accountKey === undefined) {
        accountKey = nextKey;
        publish();
      } else if (accountKey !== nextKey) {
        clearTo(nextKey);
      }
    },
    reconcile(workspaces: readonly WorkspaceSummary[]): void {
      follow();
      if (entries.size === 0) return;
      const byId = new Map(workspaces.map((ws) => [ws.workspaceId, ws]));
      let dirty = false;
      for (const [id, entry] of entries) {
        const ws = byId.get(id);
        if (
          !ws ||
          !isWorkspaceChatsEligible(ws, accountKey) ||
          workspaceAccessFingerprint(ws) !== entry.accessFingerprint
        ) {
          entries.delete(id);
          dirty = true;
        }
      }
      if (dirty) publish();
    },
    record(
      ws: WorkspaceSummary,
      writeKey: string | null,
      chats: readonly CachedWorkspaceChat[],
    ): void {
      follow();
      if (sessionChanging) return;
      if (accountKey === undefined) accountKey = writeKey;
      else if (accountKey !== writeKey) clearTo(writeKey);
      if (!isWorkspaceChatsEligible(ws, accountKey)) {
        if (entries.delete(ws.workspaceId)) publish();
        return;
      }
      const fp = workspaceAccessFingerprint(ws);
      const prev = entries.get(ws.workspaceId);
      if (
        prev?.accessFingerprint === fp &&
        prev.chats.length === chats.length &&
        prev.chats.every(
          (c, i) =>
            c.id === chats[i]?.id &&
            c.kind === chats[i]?.kind &&
            c.name === chats[i]?.name &&
            c.agentId === chats[i]?.agentId,
        )
      )
        return;
      entries.set(ws.workspaceId, { accessFingerprint: fp, chats });
      publish();
    },
  };
}

export type WorkspaceChatsCache = ReturnType<typeof createWorkspaceChatsCache>;
const caches = new WeakMap<object, WorkspaceChatsCache>();

/** The window's session cache. Each bridge gets its own, so a test's fresh bridge starts empty. */
export function workspaceChatsCache(): WorkspaceChatsCache {
  const api = bridge();
  let cache = caches.get(api);
  if (!cache) {
    cache = createWorkspaceChatsCache(api);
    caches.set(api, cache);
  }
  return cache;
}

export function useWorkspaceChatsCache() {
  const cache = workspaceChatsCache();
  return { snapshot: useSyncExternalStore(cache.subscribe, cache.snapshot), cache };
}
