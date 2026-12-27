import { retainedCollectionFieldWritePaths } from "./collections/recordFieldWrites";
import { retainedOrphanedDraftPaths } from "./orphanedDrafts";

// Read again after the restore barrier. An editor can set a draft aside
// while the dialog is open or as its last write settles.
export function restoreReviewPaths(workspaceId: string) {
  return [
    ...new Set([
      ...retainedCollectionFieldWritePaths(workspaceId),
      ...retainedOrphanedDraftPaths(workspaceId),
    ]),
  ];
}
