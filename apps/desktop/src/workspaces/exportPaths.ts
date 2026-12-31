import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import type { WorkspaceListingVisibility } from "../ipc/contracts/files";

// Shared by playable copies, their pictures, and single-file native drags.
export function assertExportPaths(
  visibility: WorkspaceListingVisibility,
  paths: readonly string[],
  picture = false,
) {
  if (visibility.status !== "ready")
    throw new Error("Check this home’s visibility rules before exporting.");
  const classify = prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
  for (const path of paths) {
    const policy = classify(path);
    if (
      isSharedWithMePath(path) ||
      classifyEngineFilePathForRead(path, process.platform).kind !== "tracked" ||
      policy.visibility !== "visible" ||
      policy.export !== "included"
    )
      throw new Error(
        picture
          ? "Choose a visible picture this home allows you to export."
          : "A file can no longer be exported. Review the selection and try again.",
      );
  }
}
