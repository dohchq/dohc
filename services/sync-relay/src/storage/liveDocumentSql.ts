import type { LiveDocumentKey } from "@dohc/live-session-contract/live-update-admission";

export const WHERE_DOCUMENT =
  "workspace_id=? AND main_version_id=? AND object_id=? AND lineage_claim_id=?";

export function documentParams(document: LiveDocumentKey): [string, string, string, string] {
  return [document.workspaceId, document.mainVersionId, document.objectId, document.lineageClaimId];
}
