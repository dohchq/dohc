/** Only local, actionable instructions may be shown verbatim in a sync notice. */
export class ProtectedRemovalBlocked extends Error {
  constructor(path: string, reason: "storage" | "locked") {
    super(
      reason === "storage"
        ? `This drive can’t safely remove ${path}. Move this file outside the workspace or move the workspace to a local NTFS drive. Sync will retry automatically.`
        : `Unlock protected files or move ${path} outside this workspace to finish syncing.`,
    );
  }
}
