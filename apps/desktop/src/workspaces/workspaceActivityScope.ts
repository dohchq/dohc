import { isRecord } from "@dohc/workspace-core/records";
import type { WorkspaceActivityScope } from "../ipc/workspaceActivityBroadcast";
import {
  mountStoreShareIdCandidate,
  mountStoreWorkspaceIdFor,
  usableShareMountRecord,
} from "./shareMounts";
import { storedShareMounts, type ShareViewFilesWorkspaceRecord } from "./shareViewFilesTarget";

export function resolveActivityScope(
  scope: WorkspaceActivityScope | undefined,
  listWorkspaces: () => readonly Pick<
    ShareViewFilesWorkspaceRecord,
    "workspaceId" | "shareMounts"
  >[],
): WorkspaceActivityScope | undefined {
  if (!scope) return undefined;
  const shareId = mountStoreShareIdCandidate(scope.workspaceId);
  for (const workspace of listWorkspaces()) {
    const hasHostId = typeof workspace.workspaceId === "string";
    if (hasHostId && shareId === undefined) continue;
    const mounts = storedShareMounts(workspace);
    // Only the first matching row needs validation. A duplicate makes every
    // row for that ID unusable. Keep the original error for a damaged host ID.
    const mount = hasHostId
      ? mounts.find((row) => isRecord(row) && row.shareId === shareId)
      : mounts.find((row) => usableShareMountRecord(mounts, row));
    if (
      mount &&
      usableShareMountRecord(mounts, mount) &&
      mountStoreWorkspaceIdFor(workspace.workspaceId, mount.shareId) === scope.workspaceId
    ) {
      return {
        workspaceId: workspace.workspaceId,
        ...(scope.summaryChanged ? { summaryChanged: true } : {}),
        ...(scope.chatChanged ? { chatChanged: true } : {}),
        ...(scope.pathSetChanged !== undefined ? { pathSetChanged: scope.pathSetChanged } : {}),
        ...(scope.paths
          ? { paths: scope.paths.map((path) => `shared-with-me/${mount.label}/${path}`) }
          : {}),
      };
    }
  }
  return scope;
}
