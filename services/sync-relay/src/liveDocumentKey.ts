import {
  parseLiveDocumentKey,
  type LiveDocumentKey,
} from "@dohc/live-session-contract/live-update-admission";

/** Bindings and activation sources carry extra fields that the exact key parser rejects. */
export function liveDocumentFrom({
  workspaceId,
  mainVersionId,
  objectId,
  lineageClaimId,
}: LiveDocumentKey): LiveDocumentKey {
  return { workspaceId, mainVersionId, objectId, lineageClaimId };
}

export function parseLiveDocumentFrom(source: LiveDocumentKey): LiveDocumentKey {
  return parseLiveDocumentKey(liveDocumentFrom(source));
}

export function liveDocumentParts(document: LiveDocumentKey): [string, string, string, string] {
  return [document.workspaceId, document.mainVersionId, document.objectId, document.lineageClaimId];
}

export function liveDocumentId(document: LiveDocumentKey): string {
  return JSON.stringify(liveDocumentParts(document));
}
