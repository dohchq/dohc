import { activityAffectsFiles } from "../../ipc/bridgeConstants";
import { type ReadOnlyTransitionCause } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { rearmDesktopAdmission } from "./rearmDesktopAdmission";
import type { SharedDocumentOpenState } from "../../ipc/sharedDocumentOpenState";
import { captureHeldLiveMessage } from "../../ipc/errorWords";
import { UNKNOWN_SAVE_STATE, type SaveState } from "@dohc/workspace-contracts/save-state";
import { useEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import type { ArtifactAssetDescriptor } from "@dohc/workspace-engine-client";
import { documentVersionKey } from "../documentVersionKey";
import type { EngineRemovalInProgress, EngineYDocBinding } from "./engineYDocProvider";
import {
  engineDocRequestKey,
  retainEngineDocLease,
  type EngineDocInput,
  type EngineDocLease,
  type EngineDocLeaseSnapshot,
  type DocumentGoneCause,
} from "./engineDocLease";

export type { EngineRemovalInProgress };

const NO_DRAFT_IDS: readonly number[] = [];

type OpenOutcomeKind = NonNullable<EngineDocLeaseSnapshot["outcome"]>["kind"];
// Why the engine takes no edits to this document now: the open's refusal, or
// what stopped the bound session. readOnlyReasons.ts says it in words.
export type EngineReadOnlyReason =
  | Exclude<OpenOutcomeKind, "bound" | "unavailable">
  | "deleted"
  | "permanent-failure"
  | "read-only-transition";

// The engine Y.Doc editor hook for live files. Given a workspace, path, and
// format kind, it opens a live engine Y.Doc session in main over IPC and binds
// a mirror Y.Doc to the format editor. Solo editing runs through the engine; a
// co-editor's edit arrives as a forwarded remote delta on the same channel.
//
// available:false and opening:false => the doc is not engine-backed (shared
// view, secret path, or already live) — the caller stays on the plain
// local autosave editor showing the real on-disk content. While opening:true
// the answer is not known yet and the caller must stay read-only. Named refusal
// outcomes also block the writable fallback when main cannot prove it is safe.
// Each editor owns undo: rich
// documents use their collaboration history, while drawings use Excalidraw's
// native history and publish the resulting higher element revision.
//
// Duplicate views of one document share one session: leases are keyed by the
// workspace, path, and active-version token, so two panes showing the same
// file bind the same mirror Y.Doc, share its save state, and recover together.
//
// Renderer async-state invariant (product invariant): every open response is
// guarded by its request key and the session's disposed flag. A slow open for
// workspace/path A can never bind or repaint after the user has switched to B
// — the stale response is dropped and its session closed.

export type UseEngineDoc = {
  // The file head `doc`'s state was installed with: undefined until known,
  // and while a new source waits for its head.
  headSha256?: string | null;
  // This session's newest save: the head it wrote, and pairedInstalls when
  // its receipt arrived.
  lastSave: EngineYDocBinding["lastSave"];
  // Counts the file's states main installed into this open other than its
  // own saves, including document replacements.
  pairedInstalls: number;
  // True once the engine session is open and the mirror doc is bound. false
  // permits the local autosave editor only after opening settles without a
  // named refusal outcome.
  available: boolean;
  // No open has answered for the current request yet. This is not the same
  // as "not engine-backed". A caller that showed its writable plain editor
  // for the wait would autosave straight to disk. On a workspace whose capture
  // chain is busy (startup reconciliation, a version switch) that wait is
  // seconds, and every keystroke in it would take a path the about-to-bind
  // session never sees: the session then seeds from a head without them.
  // True on the first render of an open and on
  // the first render after the request changes under a bound document (a
  // version switch), because both are the same unanswered question.
  // The caller must offer no writable surface while this is true.
  opening: boolean;
  // The engine takes edits now: through the bound document, or through the
  // plain editor when it declined the file. Always !opening and no reason.
  // Views add their own reasons, such as a read-only share.
  engineMayEdit: boolean;
  // Why not, once the open settled; null while opening. The caller must not
  // fall back to a writable plain editor while this is set: its autosave
  // could race a session the engine may still hold, or write the file back
  // into a version that lacks it.
  readOnlyReason: EngineReadOnlyReason | null;
  // The mirror Y.Doc the editor binds to; null until bound / when unavailable.
  doc: Y.Doc | null;
  // Exact engine identity for this bound document. Presence must not use the
  // path because a rename does not create a new document.
  objectId: string | null;
  versionId: string | null;
  // The document's real save state. "saving" the moment an edit is made,
  // "saved" only when main reports a settle that covered that edit actually
  // committed and wrote the .md, "error" when a settle failed. No timer sets
  // "saved": a timer would read "Saved" over a zero-byte file.
  saveState: SaveState;
  saveSlow?: boolean;
  // A known terminal save failure. The save-state chip uses this instead of
  // its generic error text so it can name the constraint and measured bytes.
  saveError: string | null;
  authorCapacity: boolean;
  // Main could no longer resolve the live file at the path the renderer read.
  // The caller replaces the stale document instead of recreating the file.
  documentUnavailable: boolean;
  liveHostUnavailable: boolean;
  sharedWaiting?: SharedDocumentOpenState | null;
  // The open did not land and a session for this document may still be the
  // engine's. The caller states the reason and offers a retry (bump
  // retryKey), which is also what discharges what the failure left behind.
  engineMayHoldDocument: boolean;
  openRefusal?: string;
  openRefusalDetail?: string;
  keptEditsPath: string | null;
  // Main confirmed that this document left its path while the live session
  // was bound: the file was deleted, or another file now holds the path
  // (`goneCause`). The current document is retained for recovery only.
  deletedWhileEditing: boolean;
  goneCause: DocumentGoneCause | null;
  // The recovery row created for this deletion, if it still exists.
  deletedDraftId: number | null;
  // Image recovery for a drawing retained after deletion or a read-only
  // transition, or after a permanent local-update refusal. While loading, the
  // immediate draft has null file references.
  recoveryAssets: { state: "loading"; count: number } | { state: "missing"; count: number } | null;
  // A local update exceeded the permanent transport limit, or main refused a
  // delivery outright. The rejected document is retained for recovery only.
  permanentFailureWhileEditing: boolean;
  // That failure was not a no: the edit got no answer, rather than being over a limit.
  saveUnanswered: boolean;
  // The recovery row that refusal created.
  permanentFailureDraftId: number | null;
  // The file changed outside dohc while this session held it: "saved" when
  // the document had no unsaved edits then, "unsaved" when it had.
  changedOutside: "saved" | "unsaved" | null;
  // Asked right before a reload: edits main has not confirmed yet.
  unsavedEditsPending: () => boolean;
  // The live session became read-only after it opened. Unconfirmed local
  // edits are retained for recovery; a clean access stop creates no draft.
  readOnlyWhileEditing: boolean;
  // The recovery row that read-only transition created, if it still exists.
  readOnlyDraftId: number | null;
  readOnlyCause: ReadOnlyTransitionCause | null;
  // Try again for a history replacement that could not set the earlier edits
  // aside. The editor stays frozen until it succeeds.
  retryReplacement: (() => void) | null;
  // The recovery rows holding edits a finished history replacement set aside.
  replacedDraftIds: readonly number[];
  // An open lost to a delete or move interval. This is not a terminal outcome:
  // the operation can still fail, so the caller stays read-only and retries.
  removalInProgress: EngineRemovalInProgress | null;
  artifactAssets: readonly ArtifactAssetDescriptor[];
  readArtifactAsset(descriptor: ArtifactAssetDescriptor): Promise<{
    descriptor: ArtifactAssetDescriptor;
    bytes: Uint8Array;
  }>;
  // Store an image for a Sketch. The caller adds it to the document after.
  addImage: EngineYDocBinding["addImage"];
  // Push every accepted renderer edit to main and wait for acknowledgement.
  // Explorer mutations await this before main settles the old-path session.
  flushPendingLocalUpdates: EngineYDocBinding["flushPendingLocalUpdates"];
};

const imageStoreUnavailable: EngineYDocBinding["addImage"] = () =>
  Promise.resolve({ status: "unavailable" });

export function useEngineDoc(input: EngineDocInput): UseEngineDoc {
  const [deliveryRetry, setDeliveryRetry] = useState(0);
  const retryKey = (input.retryKey ?? 0) + deliveryRetry;
  const requestInput = { ...input, retryKey };
  const requestKey = engineDocRequestKey(requestInput);
  const waiting = useRef(false);
  const activityRevision = useRef(0);
  const openingRevision = useRef(0);
  useEffect(
    () =>
      bridge().onWorkspaceActivity?.((event) => {
        if (event.workspaceId !== undefined && event.workspaceId !== input.workspaceId) return;
        // Sync reaching its server again can end a wait too. It names no file,
        // and may share its batch with a save to another one.
        const affectsPath =
          activityAffectsFiles(event) && (!event.paths?.length || event.paths.includes(input.path));
        if (!affectsPath && !event.chatChanged) return;
        activityRevision.current++;
        if (waiting.current) setDeliveryRetry((value) => value + 1);
      }),
    [input.workspaceId, input.path],
  );
  const versionKey = documentVersionKey(input.workspaceId, input.path, input.reopenKey);
  const committedRequestRef = useRef<{
    versionKey: string;
    retryKey: number;
    lease: EngineDocLease | null;
  } | null>(null);
  const [leaseState, setLeaseState] = useState<{
    requestKey: string;
    snapshot: EngineDocLeaseSnapshot;
  } | null>(null);

  const [readOnlyHistory, setReadOnlyHistory] = useState<{
    versionKey: string;
    retryKey: number;
    bound: boolean;
    cause: UseEngineDoc["readOnlyCause"];
  } | null>(null);

  useEffect(() => {
    const previousRequest = committedRequestRef.current;
    if (!input.enabled) {
      setReadOnlyHistory((previous) =>
        previous?.versionKey === versionKey &&
        previous.retryKey === retryKey &&
        previous.bound &&
        input.accessEnded
          ? { ...previous, cause: "access-ended" }
          : previous,
      );
      previousRequest?.lease?.disposeIfReleased();
      committedRequestRef.current = { versionKey, retryKey, lease: null };
      setLeaseState(null);
      return;
    }

    const isRetry =
      previousRequest?.versionKey === versionKey && previousRequest.retryKey !== retryKey;
    openingRevision.current = activityRevision.current;
    const lease = retainEngineDocLease(requestInput, requestKey, isRetry);
    committedRequestRef.current = { versionKey, retryKey, lease };
    const update = () => {
      const snapshot = lease.getSnapshot();
      setLeaseState({ requestKey, snapshot });
      const bound = snapshot.outcome?.kind === "bound";
      const transition = snapshot.readOnlyTransition;
      const cause =
        snapshot.outcome?.kind === "bound" && transition?.token === snapshot.outcome.token
          ? transition.cause
          : null;
      setReadOnlyHistory((previous) =>
        previous?.versionKey === versionKey &&
        previous.retryKey === retryKey &&
        previous.bound === bound &&
        previous.cause === cause
          ? previous
          : { versionKey, retryKey, bound, cause },
      );
    };
    const unsubscribe = lease.subscribe(update);
    update();
    return () => {
      unsubscribe();
      lease.release();
    };
    // Re-open only when the workspace, path, gate, kind, retry, or active
    // version changes. Other renders keep the same shared lease.
  }, [
    input.workspaceId,
    input.path,
    input.enabled,
    input.kind,
    input.reopenKey,
    retryKey,
    input.accessEnded,
  ]);

  // Derive this during render. A result for an earlier request never grants
  // one editable frame while a version, path, gate, or retry request changes.
  const settled = leaseState?.requestKey === requestKey ? leaseState.snapshot : null;
  const outcome = settled?.outcome ?? null;
  // A failed open, or one that waits for its owner's desktop to start the
  // page's live history, opens again once the relay says the host is ready.
  const admissionWaiting =
    input.enabled &&
    outcome?.kind === "shared-waiting" &&
    (outcome.waiting.state === "failed" || outcome.waiting.awaitsHost === true);
  useEffect(() => {
    if (!admissionWaiting) return;
    let active: { cancel: AbortController; sessionId: string } | undefined;
    const stop = () => {
      if (!active) return;
      active.cancel.abort();
      void bridge()
        .closeEngineYDocSession({ sessionId: active.sessionId })
        .catch(() => {});
      active = undefined;
    };
    const start = () => {
      if (document.visibilityState === "hidden") {
        stop();
        return;
      }
      if (active) return;
      const run = { cancel: new AbortController(), sessionId: crypto.randomUUID() };
      active = run;
      void rearmDesktopAdmission({
        signal: run.cancel.signal,
        wait: () =>
          bridge().waitForEngineYDocAdmission({
            workspaceId: input.workspaceId,
            path: input.path,
            sessionId: run.sessionId,
          }),
        ready: () => setDeliveryRetry((value) => value + 1),
      });
    };
    document.addEventListener("visibilitychange", start);
    start();
    return () => {
      document.removeEventListener("visibilitychange", start);
      stop();
    };
  }, [admissionWaiting, input.workspaceId, input.path, requestKey]);
  // A change in the workspace can deliver what a waiting open needs, such as a
  // new record. It cannot make the host take a document: a failed open waits
  // for the relay's readiness answer, and a refused one for Try again.
  waiting.current =
    outcome?.kind === "live-host-unavailable" ||
    (outcome?.kind === "shared-waiting" &&
      outcome.waiting.state !== "failed" &&
      outcome.waiting.state !== "host-refused");
  useEffect(() => {
    if (waiting.current && activityRevision.current > openingRevision.current)
      setDeliveryRetry((value) => value + 1);
  }, [outcome]);
  const available = outcome?.kind === "bound";
  const doc = outcome?.kind === "bound" ? outcome.doc : null;
  const objectId = outcome?.kind === "bound" ? outcome.objectId : null;
  const versionId = outcome?.kind === "bound" ? outcome.versionId : null;
  const opening = input.enabled && outcome === null;
  const documentUnavailable = outcome?.kind === "document-unavailable";
  const engineMayHoldDocument =
    outcome?.kind === "engine-may-hold-document" ||
    outcome?.kind === "capture-held" ||
    outcome?.kind === "engine-refused-open";
  const artifactAssets = outcome?.kind === "bound" ? outcome.artifactAssets : [];
  const readArtifactAsset =
    outcome?.kind === "bound"
      ? outcome.readArtifactAsset
      : (descriptor: ArtifactAssetDescriptor) =>
          Promise.reject(
            new Error(
              `Artifact asset ${descriptor.id} cannot load without a live document session.`,
            ),
          );
  const addImage = outcome?.kind === "bound" ? outcome.addImage : imageStoreUnavailable;
  const flushPendingLocalUpdates =
    outcome?.kind === "bound" ? outcome.flushPendingLocalUpdates : () => Promise.resolve();
  const removalInProgress = outcome?.kind === "removal-in-progress" ? outcome.removal : null;
  const deletedWhileEditing =
    outcome?.kind === "bound" && settled?.deletion?.token === outcome.token;
  const deletedDraftId = deletedWhileEditing ? (settled?.deletion?.draftId ?? null) : null;
  const goneCause = deletedWhileEditing ? (settled?.deletion?.cause ?? "deleted") : null;
  const readOnlyWhileEditing =
    outcome?.kind === "bound" && settled?.readOnlyTransition?.token === outcome.token;
  const readOnlyDraftId = readOnlyWhileEditing
    ? (settled?.readOnlyTransition?.draftId ?? null)
    : null;
  const history =
    readOnlyHistory?.versionKey === versionKey && readOnlyHistory.retryKey === retryKey
      ? readOnlyHistory
      : null;
  const readOnlyCause = !input.enabled
    ? input.accessEnded && history?.bound
      ? "access-ended"
      : (history?.cause ?? null)
    : readOnlyWhileEditing
      ? settled!.readOnlyTransition!.cause
      : null;
  const retryReplacement = readOnlyWhileEditing
    ? (settled!.readOnlyTransition!.retry ?? null)
    : null;
  const permanentFailureWhileEditing =
    outcome?.kind === "bound" && settled?.permanentFailure?.token === outcome.token;
  const permanentFailureDraftId = permanentFailureWhileEditing
    ? (settled?.permanentFailure?.draftId ?? null)
    : null;
  // A bound session names what stopped it in the order FileInspector's
  // recovery notice does.
  const readOnlyReason: EngineReadOnlyReason | null =
    outcome === null || outcome.kind === "unavailable"
      ? null
      : outcome.kind !== "bound"
        ? outcome.kind
        : deletedWhileEditing
          ? "deleted"
          : permanentFailureWhileEditing
            ? "permanent-failure"
            : readOnlyWhileEditing
              ? "read-only-transition"
              : null;
  const changedOutside =
    outcome?.kind === "bound" && settled?.changedOutside?.token === outcome.token
      ? settled.changedOutside.unsaved
        ? "unsaved"
        : "saved"
      : null;
  const recoveryAssets =
    settled?.sceneRecoveryAssets != null &&
    outcome?.kind === "bound" &&
    settled.sceneRecoveryAssets.token === outcome.token
      ? {
          state: settled.sceneRecoveryAssets.state,
          count: settled.sceneRecoveryAssets.count,
        }
      : null;

  return {
    available,
    headSha256: outcome?.kind === "bound" ? outcome.headSha256 : undefined,
    lastSave: outcome?.kind === "bound" ? outcome.lastSave : null,
    pairedInstalls: outcome?.kind === "bound" ? outcome.pairedInstalls : 0,
    opening,
    engineMayEdit: !opening && readOnlyReason === null,
    readOnlyReason,
    doc,
    objectId,
    versionId,
    saveState: settled?.saveState ?? UNKNOWN_SAVE_STATE,
    saveSlow: settled?.saveSlow ?? false,
    saveError: settled?.saveError ?? null,
    authorCapacity: settled?.authorCapacity ?? false,
    documentUnavailable,
    liveHostUnavailable:
      outcome?.kind === "live-host-unavailable" || outcome?.kind === "shared-waiting",
    sharedWaiting: outcome?.kind === "shared-waiting" ? outcome.waiting : null,
    engineMayHoldDocument,
    openRefusal:
      outcome?.kind === "capture-held"
        ? captureHeldLiveMessage(input.path)
        : outcome?.kind === "engine-refused-open"
          ? outcome.message
          : undefined,
    openRefusalDetail: outcome?.kind === "engine-refused-open" ? outcome.detail : undefined,
    keptEditsPath: outcome?.kind === "bound" ? outcome.keptEditsPath : null,
    deletedWhileEditing,
    goneCause,
    deletedDraftId,
    recoveryAssets,
    permanentFailureWhileEditing,
    saveUnanswered: permanentFailureWhileEditing && settled?.permanentFailure?.unanswered === true,
    permanentFailureDraftId,
    changedOutside,
    unsavedEditsPending: () => committedRequestRef.current?.lease?.unsavedEditsPending() ?? false,
    readOnlyWhileEditing,
    readOnlyDraftId,
    readOnlyCause,
    retryReplacement,
    replacedDraftIds: settled?.replacedDraftIds ?? NO_DRAFT_IDS,
    removalInProgress,
    artifactAssets,
    readArtifactAsset,
    addImage,
    flushPendingLocalUpdates,
  };
}
