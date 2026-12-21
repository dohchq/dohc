import { z } from "zod";
import type { SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import { relayRequest } from "./relayRequest";
import type { RegistryEntry } from "./registryStore";
import { shareViewIsPresent } from "./shareViewMarker";

// The homes this account owns on its server that this computer hasn't opened,
// so a second computer can pick one instead of copying a workspace code.
// Joined workspaces are left out: they open only as shared views, never as a
// private home.

const AccountWorkspaces = z.object({
  workspaces: z.array(
    z.object({
      workspaceId: z.string().min(1),
      name: z.string().nullable(),
      role: z.string(),
      canOpen: z.boolean(),
    }),
  ),
});

export interface CloudSyncedHome {
  workspaceId: string;
  name: string | null;
  relayUrl: string;
  pendingRoot?: string;
}

export function pendingJoinFor(entry: RegistryEntry, sessionKey: string) {
  if (
    entry.joinBootstrapPending !== true ||
    shareViewIsPresent(entry.shareView) ||
    entry.pausedRemote ||
    entry.joinRecovery?.sessionKey !== sessionKey
  )
    return undefined;
  return entry.joinRecovery;
}

export async function listCloudSyncedHomes(input: {
  relay: SyncRelayConnection;
  localWorkspaceIds: ReadonlySet<string>;
  pendingRoots?: ReadonlyMap<string, string>;
}): Promise<CloudSyncedHome[]> {
  const response = await relayRequest({
    relay: input.relay,
    path: "/sync/account/workspaces",
    label: "Synced homes",
  });
  const { workspaces } = AccountWorkspaces.parse(await response.json());
  return workspaces
    .filter(
      (workspace) =>
        workspace.role === "owner" &&
        workspace.canOpen &&
        (!input.localWorkspaceIds.has(workspace.workspaceId) ||
          input.pendingRoots?.has(workspace.workspaceId)),
    )
    .map((workspace) => ({
      workspaceId: workspace.workspaceId,
      name: workspace.name,
      relayUrl: input.relay.baseUrl,
      ...(input.pendingRoots?.has(workspace.workspaceId)
        ? { pendingRoot: input.pendingRoots.get(workspace.workspaceId) }
        : {}),
    }));
}
