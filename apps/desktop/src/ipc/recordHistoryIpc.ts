import type { RegistryEntry } from "../workspaces/registryStore";
/** Device-local identities stay on this computer; the owner's rows need no person label. */
export function recordHistoryPersonIsNamed(userId: string, ownerId: string | null = null): boolean {
  return !userId.startsWith("local:") && userId !== ownerId;
}

/**
 * Whether History in this workspace names the person. Pausing sync keeps the
 * owner's account. Without one, as before the first sync, an account the owner
 * has since signed out of can't be told from someone else's, so nobody is named.
 */
export function workspaceHistoryPersonIsNamed(
  userId: string,
  workspace: Pick<RegistryEntry, "remote" | "pausedRemote" | "shareView"> | null,
  localUserId: string,
): boolean {
  const remote = workspace?.remote ?? workspace?.pausedRemote;
  if (!remote && !workspace?.shareView) return false;
  return recordHistoryPersonIsNamed(userId, remote?.ownerUserId ?? localUserId);
}
