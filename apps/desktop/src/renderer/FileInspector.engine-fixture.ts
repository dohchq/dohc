import type { UseEngineDoc } from "./collab/useEngineDoc";

// Start with the complete idle state. FileInspector checks some fields,
// including removalInProgress, against null explicitly.
export function idleEngineDoc(): UseEngineDoc {
  return {
    available: false,
    lastSave: null,
    pairedInstalls: 0,
    opening: false,
    engineMayEdit: true,
    readOnlyReason: null,
    doc: null,
    objectId: null,
    versionId: null,
    saveState: { kind: "saved-here" },
    saveError: null,
    authorCapacity: false,
    documentUnavailable: false,
    liveHostUnavailable: false,
    engineMayHoldDocument: false,
    keptEditsPath: null,
    deletedWhileEditing: false,
    goneCause: null,
    deletedDraftId: null,
    recoveryAssets: null,
    permanentFailureWhileEditing: false,
    saveUnanswered: false,
    permanentFailureDraftId: null,
    changedOutside: null,
    unsavedEditsPending: () => false,
    readOnlyWhileEditing: false,
    readOnlyDraftId: null,
    readOnlyCause: null,
    retryReplacement: null,
    replacedDraftIds: [],
    removalInProgress: null,
    artifactAssets: [],
    addImage: async () => ({ status: "unavailable" }),
    readArtifactAsset: async () => {
      throw new Error("no artifact asset");
    },
    flushPendingLocalUpdates: async () => undefined,
  };
}
