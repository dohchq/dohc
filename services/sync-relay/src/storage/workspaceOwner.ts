import { accountIsFenced } from "./accountDeletion";
import type { SyncRelayStorage } from "./types";

/**
 * Whether this account owns the workspace now. A fenced account owns nothing,
 * and account deletion marks a workspace deleted in the transaction that fences
 * its owner, so a deleted workspace has no owner either. Read inside the
 * caller's transaction, so a write that asks gets an answer that can't go stale.
 */
export function ownsWorkspace(
  storage: SyncRelayStorage,
  workspaceId: string,
  userId: string,
): boolean {
  return !accountIsFenced(storage, userId) && storage.workspaces.owner(workspaceId) === userId;
}
