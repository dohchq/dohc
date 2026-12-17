import type {
  ChatChannelRecord,
  WorkspaceSummary,
} from "../../../../desktop/src/ipc/bridgeContract";
import { joinedByAccount } from "../../../../desktop/src/workspaces/shareWriteGate";

type CachedChat = {
  readonly id: string;
  readonly kind: "channel" | "agent";
  readonly name: string;
  readonly agentId?: string;
};

const entries = new Map<
  string,
  { readonly accountKey: string | null; readonly fp: string; readonly chats: readonly CachedChat[] }
>();

/** Parses `chatShareSessionKey` (`${serverUrl}#${relayUrl}#${userId}`). */
function parseSessionAccount(
  accountKey: string | null | undefined,
): { relayUrl: string; userId: string } | null {
  if (typeof accountKey !== "string") return null;
  const parts = accountKey.split("#");
  return parts.length === 3 && parts[1] && parts[2]
    ? { relayUrl: parts[1], userId: parts[2] }
    : null;
}

/** Fingerprint of a workspace's identity, access, and membership state. */
export function workspaceAccessFingerprint(ws: WorkspaceSummary): string {
  const sv = ws.shareView;
  if (!sv) return `own:${ws.workspaceId}:${ws.kind}:${ws.mode}`;
  return JSON.stringify([
    ws.workspaceId,
    sv.shareId,
    sv.recipientUserId,
    sv.relayUrl,
    sv.membership,
    sv.role,
    sv.access,
    sv.ended,
    sv.updatingAccess,
    sv.damaged,
    sv.groupLevels?.groupDefault,
    (sv.groupLevels?.groups ?? []).map((g) => `${g.channelWireId}=${g.level}`).sort(),
  ]);
}

export function isWorkspaceChatsEligible(
  ws: WorkspaceSummary,
  accountKey: string | null | undefined,
): boolean {
  const sv = ws.shareView;
  if (!sv) return true;
  const account = parseSessionAccount(accountKey);
  return (
    sv.membership === true &&
    !sv.ended &&
    !sv.updatingAccess &&
    !sv.damaged &&
    account !== null &&
    joinedByAccount(sv, account)
  );
}

export function recordWorkspaceChats(
  ws: WorkspaceSummary,
  accountKey: string | null,
  groups: readonly ChatChannelRecord[],
  agents: readonly ChatChannelRecord[],
): void {
  if (!isWorkspaceChatsEligible(ws, accountKey)) {
    entries.delete(ws.workspaceId);
    return;
  }
  entries.set(ws.workspaceId, {
    accountKey,
    fp: workspaceAccessFingerprint(ws),
    chats: [
      ...groups.map((c) => ({ id: c.id, kind: "channel" as const, name: c.name })),
      ...agents.map((c) => ({
        id: c.id,
        kind: "agent" as const,
        name: c.name,
        agentId: c.agentId,
      })),
    ],
  });
}

export function getWorkspaceChats(
  ws: WorkspaceSummary,
  accountKey: string | null | undefined,
): readonly CachedChat[] | null {
  if (accountKey === undefined || !isWorkspaceChatsEligible(ws, accountKey)) return null;
  const entry = entries.get(ws.workspaceId);
  return entry && entry.accountKey === accountKey && entry.fp === workspaceAccessFingerprint(ws)
    ? entry.chats
    : null;
}

export function pruneWorkspaceChatsCache(workspaces: readonly WorkspaceSummary[]): void {
  const ids = new Set(workspaces.map((ws) => ws.workspaceId));
  for (const id of entries.keys()) if (!ids.has(id)) entries.delete(id);
}

export const clearWorkspaceChatsCache = (): void => entries.clear();
