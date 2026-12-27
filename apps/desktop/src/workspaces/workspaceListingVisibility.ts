import type { WorkspaceListingVisibility } from "../ipc/bridgeContract";
import type { RegistryEntry } from "./registryStore";
import { readWorkspaceVisibilityPolicy } from "./workspaceEnginePolicyFile";
import { shareViewIsPresent } from "./shareViewMarker";

// Listings apply visibility.toml independently of capture and search admission.
export async function readWorkspaceListingVisibility(
  workspace: Pick<RegistryEntry, "rootPath" | "shareView">,
): Promise<WorkspaceListingVisibility> {
  // Received-share selectors govern their canonical listing, not the recipient's policy.
  if (shareViewIsPresent(workspace.shareView)) return { status: "ready", rules: [] };
  try {
    const policy = await readWorkspaceVisibilityPolicy(workspace.rootPath);
    return policy.errors.length
      ? { status: "degraded", rules: [] }
      : {
          status: "ready",
          rules: policy.rules ?? [],
          ...(policy.ignoresCase !== undefined && { ignoresCase: policy.ignoresCase }),
        };
  } catch {
    return { status: "unavailable", rules: [] };
  }
}
