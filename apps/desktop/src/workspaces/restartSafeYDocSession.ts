// The live Page session that outlives engine restarts. One per open Page: it
// keeps the document the editor holds, journals each local edit on its own
// operation chain, and when the engine's generation dies it reopens one,
// replays what the engine had not recorded and settles. The capture opens it
// on the capture chain and keeps everything around it: save state, detached
// debts, set-aside drafts and restore.
//
// Besides `RestartSafeYDocSessionDeps`, a session registers its typing
// checkpoint in the process-wide registry in `outageTypingRecovery.ts`, keyed
// by workspace, which main flushes at quit.

import {
  DaemonRefusalError,
  detachedYdocEdit,
  isYdocObjectChangedRefusal,
  isYdocUpdateAdmissionRefusal,
  YDOC_PENDING_MAX_BYTES,
  YDOC_PENDING_MAX_RECORDS,
  YdocAdapterError,
  YdocPendingEdits,
  YdocReleasedWithSettleFailureError,
  YdocUpdateNotRecordedError,
  type ArtifactAssetDescriptor,
  type ChangeAttributionWire,
  type EngineTransport,
  type EngineYdocProviderSession,
  type EngineYdocProviderSessionOptions,
  type PutSceneAssetResult,
  type SceneAssetFile,
  type SettleTiming,
  type YdocContentKind,
  type YdocDeliveredHead,
  type YdocEditOutcome,
  type YdocPendingEdit,
} from "@dohc/workspace-engine-client";
import {
  EngineClientError,
  EngineRequestDeadlineError,
  isEngineSessionReconnectError,
  TRANSPORT_REBIND_MAX_BACKOFF_MS,
  type AttachedEngineWorkspace,
  type EngineDaemonClient,
  type EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { exportPortableScene } from "@dohc/excalidraw-scene";
import { yDocToArtifactMarkdown, yDocToMarkdown } from "@dohc/ydoc-projection";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as Y from "yjs";
import { hasRefusalInCauseChain, isTransientEngineCause } from "./engineCauses";
import {
  registerTypingCheckpoint,
  typingRecoveryStateVectorSha256,
  type OutageTypingCheckpoint,
} from "./outageTypingRecovery";
import { createTypingCheckpointWriter } from "./typingCheckpointWriter";
import { errorMessage } from "./workspaceError";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "./workspaceTextLimits";

export const YDOC_UNCERTAIN_FAILURE_BACKOFF_MS = TRANSPORT_REBIND_MAX_BACKOFF_MS;

export interface WorkspaceEngineYDocCloseOptions {
  settle?: boolean;
  summary?: string;
  // `settle: false` is a preference, not a promise: a release the daemon
  // refuses as unsettled escalates to a settling close so pending edits survive
  // a transient failure. Set this to false when materializing the file would be
  // wrong whatever happens — the absent-head refusal is the case, because the
  // daemon refuses that release precisely because content arrived, and settling
  // it writes the file the refusal is about to call missing.
  settleOnRefusal?: boolean;
  // Set only by the app-quit teardown. `will-quit` races the whole shutdown
  // chain against one 3s timer, so a close there must not wait for a daemon to
  // come back: the budget cannot cover a relaunch anyway, and the wait starves
  // the store closes and the daemon stop chained behind it. Every other close
  // keeps the full transport ladder, because outside quit a daemon that
  // relaunches in a second is a session worth recovering.
  shuttingDown?: boolean;
}

// The desktop adds restart recovery and adapts external-edit outcomes around
// the Rust client session. Keep that small delta local.
export type WorkspaceEngineYDocProviderSession = Omit<
  EngineYdocProviderSession,
  | "head"
  | "lineage"
  // Read once, here: the open settles an unsettled lineage itself.
  | "unsettled"
  | "applyLocalUpdate"
  | "close"
  // Deliberately not handed out. An evict takes a daemon session away without
  // settling it, which is right for an orphan nobody holds and wrong for a
  // document a caller is editing. Only this layer's own teardown may reach it
  //  — see `RestartSafeYDocSession`.
  | "evict"
  // This layer resyncs a refused generation itself, inside its operation chain.
  | "resync"
  | "putSceneAsset"
> & {
  // Stores an image for this Sketch. The caller adds it to the Sketch after.
  putSceneAsset(file: SceneAssetFile): Promise<PutSceneAssetResult>;
  // The images the Sketch names now, including those another device added.
  refreshArtifactAssets(): Promise<readonly ArtifactAssetDescriptor[]>;
  readArtifactAsset(descriptor: ArtifactAssetDescriptor): Promise<{
    descriptor: ArtifactAssetDescriptor;
    bytes: Uint8Array;
  }>;
  // `onArmed` fires when this update has reached the provider — journaled onto
  // the session's journal chain and counted by the settle it arms. The call is
  // queued, so that moment is later than the caller handing the update over,
  // and a save-state bookkeeper that counts at hand-over instead vouches for
  // edits still sitting in the queue.
  // `options.actorOriginId` is the author the engine records this update
  // under (an agent's id from the CLI/MCP write seam), and
  // `options.attribution` is the declared provenance recorded beside it
  // (actor kind, `onBehalfOf`, chain depth). Both ride the primary journal
  // call and every retry of the original record. `options.idempotencyKey` replaces
  // the session-generated wire key for this one update (an automation run's
  // claim id, attempt, and write ordinal), so a retried request of the same
  // write dedupes engine-side. A keyed update's failure goes to the error
  // hook here; a caller that must hear it uses applyDecidedLocalUpdate.
  applyLocalUpdate(
    update: Uint8Array,
    onArmed?: () => void,
    options?: {
      actorOriginId?: string;
      attribution?: ChangeAttributionWire;
      idempotencyKey?: string;
      // How long after this update the document is saved to its file, in
      // place of the usual pause.
      settleTiming?: SettleTiming;
    },
  ): void;
  // A local update decided when its turn on this session's chain comes:
  // `decide` reads the canonical doc as it stands then and returns the
  // update, or null for none. A check it makes and the write it chooses see
  // the same state, which a caller comparing against `initialUpdate` cannot
  // promise. Resolves whether an update was journaled; rejects when the
  // session closed before its turn or `decide` threw. With
  // `options.idempotencyKey`, the promise also rejects when
  // the engine did not record it: with the engine's refusal when the key
  // already recorded other content, and otherwise with an error that says
  // whether the update may have been recorded. A rejected update does not
  // stay in the document unless the engine recorded it.
  applyDecidedLocalUpdate(
    decide: (doc: Y.Doc) => Uint8Array | null,
    onArmed?: () => void,
    options?: {
      actorOriginId?: string;
      attribution?: ChangeAttributionWire;
      idempotencyKey?: string;
    },
  ): Promise<boolean>;
  close(options?: WorkspaceEngineYDocCloseOptions): Promise<void>;
};

// The session this layer holds, which keeps the evict the public one drops.
// `setTextAside` puts the document's text in Notices, or rejects. `reason` says
// its file was deleted outside dohc.
// `releaseIf` is asked as the daemon release starts; false refuses the close.
// `evict` with `kept` first sets aside whatever no save recorded, whoever wrote
// it, edits still queued included, and calls it once Notices has that. When
// Notices can't keep it, the session goes on as it was.
// `died` says the engine this session was opened on is gone, and its lease too.
export type RestartSafeYDocSession = WorkspaceEngineYDocProviderSession & {
  evict(kept?: () => void): Promise<void>;
  died(): boolean;
  setTextAside(reason?: "deleted"): Promise<void>;
  close(options?: WorkspaceEngineYDocCloseOptions & { releaseIf?: () => boolean }): Promise<void>;
};

// The session callbacks a capture's caller supplies. All optional: without
// them a session keeps no draft and no typing checkpoint.
export interface RestartSafeYDocSessionHooks {
  // Sets a document's text aside in Notices and answers a handle to that
  // write. The capture's `discardUnsentState` removes the draft by that handle
  // once a save wrote the text, unless a later write wrote the same draft again.
  // `reason` says why the text is set aside, when that is not that a save was
  // interrupted.
  preserveUnsentState?: (input: {
    path: string;
    objectId: string;
    contentKind: YdocContentKind;
    doc: Y.Doc;
    reason?: "deleted";
  }) => Promise<string>;
  waitForTypingRecovery?: () => Promise<void>;
  writeTypingCheckpoint?: (checkpoint: OutageTypingCheckpoint) => Promise<void>;
  writeTypingCheckpointSync?: (checkpoint: OutageTypingCheckpoint) => void;
  onTypingCheckpointRecovered?: (path: string) => void;
  retireTypingCheckpoint?: (checkpoint: OutageTypingCheckpoint) => Promise<void>;
}

// Opens one daemon generation of a document. Injectable only to simulate
// daemon generations in focused restart tests.
export type YDocProviderOpener = (
  options: EngineYdocProviderSessionOptions,
) => Promise<EngineYdocProviderSession>;

// What a session needs from the capture that opens it. `quitSignal` and
// `settleFence` each guard a durability rule, so neither is optional.
export type RestartSafeYDocSessionDeps = RestartSafeYDocSessionHooks & {
  workspace: AttachedEngineWorkspace;
  // `onClientChanged` revives a session whose generation died with its
  // daemon once a relaunched daemon is published.
  sessions: Pick<EngineWorkspaceSessions, "run" | "hasAvailableClient" | "onClientChanged">;
  openProvider: YDocProviderOpener;
  // A provider acquired before initialization failed never gets a live entry.
  // Keep its eviction reachable from the capture if the daemon refuses it.
  evictFailedOpen: (path: string, cause: unknown, evict: () => Promise<void>) => Promise<void>;
  // How long an edit waits before its settle. Omitted uses the provider's
  // default.
  settleDebounceMs?: number;
  createId: () => string;
  // Hears failures the session recovers from. It runs inside recovery catch
  // handlers, so it must not throw.
  onError: (context: string, error: unknown) => void;
  // The capture stopped and closed the workspace's engine session.
  stopped: () => boolean;
  // Aborts the moment quit begins. Typing the engine has not recorded goes to
  // the typing checkpoint then, and a close waiting on a gone engine
  // checkpoints instead of waiting. Never a signal that waits for the saves
  // accepted before quit: a large Page's save can outlast the quit budget.
  quitSignal: AbortSignal;
  // Throws while a delete or move holds `path`. Every settle asks first, so a
  // settle never writes a Page back over a path being moved or deleted.
  settleFence: (path: string) => void;
  // The workspace health notice: a session whose engine generation died, and
  // one that came back or closed.
  healthNotice: {
    sessionDied(token: object, path: string): void;
    sessionCleared(token: object): void;
  };
  // The engine recorded and journaled a local edit of `path`.
  durableLocalEdit: (path: string) => void;
};

export type RestartSafeYDocSessionInput = {
  allowLossySourceSha256?: string;
  versionId: string;
  path: string;
  contentKind?: YdocContentKind;
  onDead: () => void;
  onAlive: () => void;
  onTypingUnresolved?: () => void;
  onObjectChanged: () => void;
  onRemoteUpdate: (
    update: Uint8Array,
    head?: YdocDeliveredHead,
    localAcknowledgement?: boolean,
  ) => void;
  onLineageReplaced: (
    update: Uint8Array,
    recoveredPaths: string[],
    head?: YdocDeliveredHead,
  ) => void;
  onEditRefused?: (requestId: string, message: string, paused?: boolean) => void;
  // An edit of this owner's shared note is in its queue for the server.
  onOwnerEditQueued?: () => void;
  onSettled: (
    result: {
      sha256: string;
      content: string | null;
      materialized: boolean;
    },
    token: number,
    generation: number,
  ) => boolean | void | Promise<boolean | void>;
  onSettleStart: (token: number, generation: number) => void;
  onSettleError: (error: unknown, token: number, generation: number) => void | Promise<void>;
  // A draft whose every edit is in the file, or in a newer draft.
  onDraftObsolete?: (handle: string) => void;
};

export class YDocSessionClosedError extends Error {
  constructor(path: string, cause?: unknown) {
    super(`Y.Doc session for ${path} is closed.`, cause === undefined ? {} : { cause });
    this.name = "YDocSessionClosedError";
  }
}

function isUpdateBackoffCause(error: unknown): boolean {
  return hasRefusalInCauseChain(error, (candidate) => {
    if (candidate instanceof EngineRequestDeadlineError) return true;
    if (candidate instanceof EngineClientError && candidate.code === "connect-timeout") return true;
    const wire =
      candidate instanceof DaemonRefusalError
        ? { code: candidate.wireCode, retry: candidate.retry }
        : (candidate as { wireError?: { code?: string; retry?: string } } | null)?.wireError;
    return (
      wire?.retry === "afterBackoff" ||
      wire?.code === "DEADLINE_EXCEEDED" ||
      wire?.code === "OVERLOADED"
    );
  });
}

// A provider's live doc can contain unrecorded edits. Only its fresh open
// snapshot proves admission, including deletions that a state vector omits.
function durableUpdateCovers(durable: Uint8Array, update: Uint8Array): boolean {
  if (
    Y.decodeUpdate(Y.diffUpdate(update, Y.encodeStateVectorFromUpdate(durable))).structs.length > 0
  )
    return false;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, durable);
    const before = Y.snapshot(doc);
    Y.applyUpdate(doc, update);
    return Y.equalSnapshots(before, Y.snapshot(doc));
  } finally {
    doc.destroy();
  }
}

function isLineageChangedCause(error: unknown): boolean {
  return hasRefusalInCauseChain(
    error,
    (candidate) => candidate instanceof YdocAdapterError && candidate.code === "lineage-changed",
  );
}

/**
 * Wraps a callback so it runs at most once, and tolerates it being absent.
 *
 * Used for the save-state edit count: several recovery paths can each be the
 * first to arm a settle carrying one update, so they all get the same wrapped
 * callback and the first one there wins.
 */
function announceOnce(announce: (() => void) | undefined): () => void {
  let announced = false;
  return () => {
    if (announced) return;
    announced = true;
    announce?.();
  };
}

function isExactYDocClaimPromotion(doc: Y.Doc, claimId: string): boolean {
  // Promotion claims the SHA-256 of this lineage's full-state base.
  // Shared client clocks prove ancestry only: two peers can clone a base and
  // then fork. The exact base hash proves that this unclaimed document is the
  // lineage that received the claim.
  return sha256Hex(Y.encodeStateAsUpdate(doc)) === claimId;
}

// Whether a claimed lineage holds every item of the history this session
// recorded. A re-seeded lineage or another object's history starts from other
// client ids, so it cannot cover what this session recorded.
function claimCoversRecordedHistory(claimed: Y.Doc, recorded: Uint8Array | null): boolean {
  if (recorded === null) return false;
  const claimedClocks = Y.decodeStateVector(Y.encodeStateVector(claimed));
  for (const [client, clock] of Y.decodeStateVector(recorded)) {
    if ((claimedClocks.get(client) ?? 0) < clock) return false;
  }
  return true;
}

// `head`, `lineage` and `unsettled` are the first generation's answers to
// "does the entered version have a snapshot for this path", "did the daemon
// resume durable CRDT state", and "does that state hold updates the file may
// not". Reported out because the absent-head contract (see
// `WorkspaceEngineCapture.openYDocSession`) is decided by the caller, not
// here: later generations reopen an already-admitted document.
export async function openRestartSafeRustYDocSession(
  deps: RestartSafeYDocSessionDeps,
  input: RestartSafeYDocSessionInput,
): Promise<{
  session: RestartSafeYDocSession;
  head: "present" | "absent";
  lineage: "existing" | "absent";
  unsettled: boolean;
}> {
  const { sessions, openProvider, workspace, createId, onError } = deps;
  const { workspaceId, rootPath } = workspace;
  let canonicalDoc: Y.Doc | null = null;
  let canonicalLineageClaimId: string | null = null;
  // The object this session opened, and the part of its history the engine
  // has recorded. A claim made while the session's generation was gone must
  // name this object and cover this history before main keeps the document
  // under it.
  let sessionObjectId: string | undefined;
  // Keep the last recorded clocks while adoption applies a replacement's
  // remote delta to recordedDoc and checks that it covers our prior history.
  let recordedStateVector: Uint8Array | null = null;
  // This document contains only admitted work. Pending originals must never
  // enter a neutral recovery base, which would erase their authorship.
  let recordedDoc = new Y.Doc();
  type PendingRecord = {
    readonly update: Uint8Array;
    readonly edit: YdocPendingEdit;
    readonly options: NonNullable<Parameters<EngineYdocProviderSession["applyLocalUpdate"]>[1]>;
    readonly editorVisible: boolean;
    // Tells the save state a settle carrying this edit is armed. Once-guarded,
    // so whichever replay arms one first announces it.
    armed?: () => void;
    acknowledged: boolean;
    journalFinished?: boolean;
    durableNotified?: boolean;
    ownerOutbox?: boolean;
    sent: boolean;
    uncertainFailures: number;
    lastUncertainFailureAt: number | null;
    unanswered: { error: unknown } | null;
    refusal: { error: unknown; editorVisible: boolean } | null;
  };
  // The one list of this document's unacknowledged edits. Every generation
  // sends from it and settles into it; a record keeps what its edit means
  // to the editor and the caller.
  const records = new WeakMap<YdocPendingEdit, PendingRecord>();
  const pendingEdits = new YdocPendingEdits((edits, outcome) => {
    try {
      settleRecords(
        edits.flatMap((edit) => records.get(edit) ?? []),
        outcome,
      );
    } catch (error) {
      onError(`Y.Doc local update of ${input.path}`, error);
    }
  });
  const newRecord = (
    edit: YdocPendingEdit,
    options: PendingRecord["options"],
    editorVisible: boolean,
  ): PendingRecord => {
    const record: PendingRecord = {
      update: edit.update,
      edit,
      options,
      editorVisible,
      acknowledged: false,
      sent: false,
      uncertainFailures: 0,
      lastUncertainFailureAt: null,
      unanswered: null,
      refusal: null,
    };
    records.set(edit, record);
    return record;
  };
  const pendingRecords = (): PendingRecord[] =>
    [...pendingEdits].flatMap((edit) => records.get(edit) ?? []);
  const queuedOriginals = new Set<{ update: Uint8Array; options: PendingRecord["options"] }>();
  let queuedUpdateBytes = 0;
  const pendingUpdateBytes = (): number =>
    [...pendingEdits].reduce((bytes, edit) => bytes + edit.update.byteLength, 0);
  // Count renderer edits waiting their turn as well as edits already admitted.
  const wouldExceedPendingLimit = (update: Uint8Array): boolean =>
    pendingEdits.size + queuedOriginals.size >= YDOC_PENDING_MAX_RECORDS ||
    pendingUpdateBytes() + queuedUpdateBytes + update.byteLength > YDOC_PENDING_MAX_BYTES;
  // Edits whose lineage was replaced leave without an answer.
  const lineageReplaced = (): YdocAdapterError =>
    new YdocAdapterError(
      "lineage-changed",
      "The document lineage changed before the write was acknowledged.",
    );
  const removePendingRecord = (record: PendingRecord): void => {
    pendingEdits.discard([record.edit], lineageReplaced());
  };
  const clearPendingRecords = (): void => {
    pendingEdits.discard("all", lineageReplaced());
  };
  const notifyDurable = (record: PendingRecord): void => {
    if (
      !record.acknowledged ||
      !record.journalFinished ||
      record.durableNotified ||
      record.ownerOutbox
    )
      return;
    record.durableNotified = true;
    deps.durableLocalEdit(input.path);
  };
  const acknowledge = (record: PendingRecord, doc: Y.Doc): void => {
    if (record.acknowledged) return;
    record.acknowledged = true;
    pendingEdits.settle(record.edit, {
      kind: "acknowledged",
      lane: record.ownerOutbox ? "owner-outbox" : "journal",
    });
    Y.applyUpdate(doc, record.update);
    Y.applyUpdate(recordedDoc, record.update);
    retireCheckpointIfDurable();
    notifyDurable(record);
    if (!record.editorVisible) {
      try {
        input.onRemoteUpdate(record.update, undefined, true);
      } catch (error) {
        onError(`Y.Doc record update observer of ${input.path}`, error);
      }
    }
  };
  let checkpointBase: {
    claim: string | null;
    vector: Uint8Array;
    base: Uint8Array;
    disk: string | null;
  } | null = null;
  let diskHeadSha256: string | null = null;
  let checkpointContentKind: YdocContentKind = input.contentKind ?? "richdoc";
  let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
  const checkpointId = randomUUID();
  let lastCheckpoint: OutageTypingCheckpoint | null = null;
  const checkpointSnapshot = (): OutageTypingCheckpoint | null => {
    if (!checkpointBase || !canonicalDoc || !sessionObjectId || !deps.writeTypingCheckpoint)
      return null;
    const snapshot = new Y.Doc();
    try {
      Y.applyUpdate(snapshot, Y.encodeStateAsUpdate(canonicalDoc));
      // After a rebind the note's copy gets an edit only once it is recorded.
      for (const pending of pendingRecords()) Y.applyUpdate(snapshot, pending.update);
      for (const original of queuedOriginals) Y.applyUpdate(snapshot, original.update);
      const text =
        checkpointContentKind === "plaintext"
          ? snapshot.getText("plainText").toString()
          : checkpointContentKind === "scene"
            ? exportPortableScene(snapshot)
            : yDocToMarkdown(snapshot);
      return {
        version: 2,
        checkpointId,
        workspaceId,
        versionId: input.versionId,
        objectId: sessionObjectId,
        path: input.path,
        expectedClaimId: checkpointBase.claim,
        expectedStateVectorSha256: typingRecoveryStateVectorSha256(checkpointBase.vector),
        expectedDiskSha256: checkpointBase.disk,
        text,
        admittedBaseBase64: Buffer.from(checkpointBase.base).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(snapshot)).toString("base64"),
        updates: [...pendingRecords(), ...queuedOriginals].map((r) => ({
          requestId: r.options.idempotencyKey!,
          updateBase64: Buffer.from(r.update).toString("base64"),
          ...(r.options.actorOriginId !== undefined
            ? { actorOriginId: r.options.actorOriginId }
            : {}),
          ...(r.options.attribution !== undefined
            ? { attribution: structuredClone(r.options.attribution) }
            : {}),
        })),
      };
    } finally {
      snapshot.destroy();
    }
  };
  const checkpointTypingIsDurable = (): boolean =>
    canonicalDoc !== null &&
    pendingEdits.size === 0 &&
    queuedOriginals.size === 0 &&
    Buffer.from(Y.encodeStateAsUpdate(canonicalDoc)).equals(
      Buffer.from(Y.encodeStateAsUpdate(recordedDoc)),
    );
  const retireLastCheckpoint = async (): Promise<void> => {
    const retired = lastCheckpoint;
    if (retired) await deps.retireTypingCheckpoint?.(retired);
    if (lastCheckpoint === retired) lastCheckpoint = null;
  };
  const checkpointWriter = createTypingCheckpointWriter<OutageTypingCheckpoint>({
    write: (snapshot) => deps.writeTypingCheckpoint!(snapshot),
    writeSync: deps.writeTypingCheckpointSync,
    retire: retireLastCheckpoint,
    stored: (snapshot) => {
      lastCheckpoint = snapshot;
    },
  });
  const flushCheckpoint = (): Promise<void> => {
    if (checkpointTimer !== null) {
      clearTimeout(checkpointTimer);
      checkpointTimer = null;
    }
    const snapshot = checkpointSnapshot();
    const flushing =
      snapshot || (lastCheckpoint && checkpointTypingIsDurable())
        ? checkpointWriter.flush(checkpointTypingIsDurable() ? null : snapshot)
        : checkpointWriter.wait();
    return flushing.then(() => {
      if (closed) unregisterCheckpoint();
    });
  };
  const checkpointUnresolved = (): void => {
    if (!deps.writeTypingCheckpoint) return;
    if (!checkpointBase && recordedStateVector) {
      checkpointBase = {
        claim: canonicalLineageClaimId,
        vector: new Uint8Array(recordedStateVector),
        base: Y.encodeStateAsUpdate(recordedDoc),
        disk: diskHeadSha256,
      };
      input.onTypingUnresolved?.();
    }
    void flushCheckpoint().catch((error) => onError("Typing checkpoint", error));
  };
  const checkpointEdited = (): void => {
    if (!checkpointBase || checkpointTimer !== null) return;
    checkpointTimer = setTimeout(() => {
      checkpointTimer = null;
      void flushCheckpoint().catch((error) => onError("Typing checkpoint", error));
    }, 100);
    checkpointTimer.unref();
  };
  const flushCheckpointSync = (): void => {
    if (checkpointTimer !== null) {
      clearTimeout(checkpointTimer);
      checkpointTimer = null;
    }
    if (checkpointTypingIsDurable()) return;
    const snapshot = checkpointSnapshot();
    if (snapshot) checkpointWriter.flushSync(snapshot);
  };
  const retireCheckpointIfDurable = (): void => {
    if (!checkpointBase || !checkpointTypingIsDurable()) return;
    deps.onTypingCheckpointRecovered?.(input.path);
    if (!dead && current !== null) checkpointBase = null;
    if (checkpointTimer !== null) {
      clearTimeout(checkpointTimer);
      checkpointTimer = null;
    }
    void checkpointWriter.flush(null).catch((error) => onError("Remove saved typing", error));
  };
  let localGeneration = 0;
  const announceReplacement = (
    update: Uint8Array,
    recoveredPaths: string[],
    head?: YdocDeliveredHead,
  ): void => {
    localGeneration += 1;
    input.onLineageReplaced(update, recoveredPaths, head);
  };
  const refuseRecord = (record: PendingRecord, error: unknown): boolean => {
    // The list refuses the edits that build on this one with it.
    if (
      record.refusal === null &&
      pendingEdits.settle(record.edit, { kind: "refused", error }).length === 0
    )
      noteRefusal([record], error);
    return record.refusal!.editorVisible;
  };
  // Whether the edits a generation refused included editor content, until
  // the replacement it announces next reads it.
  let refusedEditorVisible: boolean | null = null;
  const settleRecords = (settled: readonly PendingRecord[], outcome: YdocEditOutcome): void => {
    if (outcome.kind === "refused") {
      if (settled.length === 0) return;
      noteRefusal(settled, outcome.error);
      refusedEditorVisible = (refusedEditorVisible ?? false) || settled[0]!.refusal!.editorVisible;
      queueMicrotask(() => {
        refusedEditorVisible = null;
      });
      return;
    }
    for (const record of settled) {
      record.ownerOutbox = outcome.lane === "owner-outbox";
      if (canonicalDoc !== null) acknowledge(record, canonicalDoc);
    }
    if (settled.length > 0) recordedStateVector = Y.encodeStateVector(recordedDoc);
    if (outcome.lane === "owner-outbox") input.onOwnerEditQueued?.();
  };
  // The first record is the refused edit, the rest build on it.
  const noteRefusal = (refused: readonly PendingRecord[], error: unknown): void => {
    const record = refused[0]!;
    const unanswered = record.unanswered !== null && record.unanswered.error === error;
    for (const pending of refused)
      pending.refusal = { error, editorVisible: pending.editorVisible };
    const refusedEditorRecords = refused.filter((pending) => pending.editorVisible);
    checkpointEdited();
    // Caller-confirmed writes report their own refusal. Only lost editor
    // content, including dependent typing, needs a notice and recovery copy.
    if (refusedEditorRecords.length === 0) return;
    record.refusal!.editorVisible = true;
    const reason = error instanceof Error ? error.message : "";
    // This file's queue for the server takes no more: the server refused an
    // earlier edit, or too many wait to reach it.
    const paused = reason.includes("owner-outbox-frozen");
    const explanation = reason.includes("ydoc-file-excluded")
      ? "This computer’s file rules exclude this file."
      : reason.includes("ydoc-file-rules-unavailable")
        ? "dohc could not read this computer’s file rules."
        : reason.includes("pending-edits-limit")
          ? "Too many edits are waiting to save."
          : reason.includes("update-too-large")
            ? "The edit is too large."
            : reason.includes("content-kind-mismatch")
              ? "The edit does not match this file's format."
              : reason.includes("share-read-only")
                ? "This file is read-only."
                : paused
                  ? "Live editing is paused for this file."
                  : unanswered
                    ? "No answer after three attempts."
                    : "dohc refused this edit.";
    const what = refusedEditorRecords.length > 1 ? "edits" : "an edit";
    const message = `dohc could not save ${what} to "${input.path}". ${explanation} Open Notices and choose Copy edits beside this file. Paste the text somewhere safe.`;
    onError(`Y.Doc local update of ${input.path}`, new Error(message, { cause: error }));
    input.onEditRefused?.(refusedEditorRecords[0]!.options.idempotencyKey ?? "", message, paused);
  };
  const recordUpdateFailure = (record: PendingRecord, error: unknown): boolean => {
    if (isTransientEngineCause(error) || isUpdateBackoffCause(error)) {
      record.uncertainFailures = 0;
      record.lastUncertainFailureAt = null;
      return false;
    }
    if (hasRefusalInCauseChain(error, isYdocUpdateAdmissionRefusal)) return true;
    if (
      isLineageChangedCause(error) ||
      hasRefusalInCauseChain(error, isEngineSessionReconnectError)
    )
      return false;
    // Keep the count with the original, so replacing its provider cannot
    // let one unanswered write block all later independent work forever.
    const now = performance.now();
    if (
      record.lastUncertainFailureAt === null ||
      now - record.lastUncertainFailureAt >= YDOC_UNCERTAIN_FAILURE_BACKOFF_MS
    ) {
      record.uncertainFailures += 1;
      record.lastUncertainFailureAt = now;
    }
    if (record.uncertainFailures < 3) return false;
    record.unanswered = { error };
    return true;
  };
  // Set when a reopen found another object at this path. Terminal: the
  // session stops reopening, since every reopen would meet the same
  // refusal.
  let objectChanged = false;
  let current: EngineYdocProviderSession | null = null;
  // The generation that is leaving live editing, until the note replaces its document.
  let leaving: EngineYdocProviderSession | null = null;
  let releaseObligation: EngineYdocProviderSession | null = null;
  // A generation's lease goes with the engine client it was opened on.
  const clients = new WeakMap<EngineYdocProviderSession, EngineDaemonClient>();
  const gone = (generation: EngineYdocProviderSession): boolean =>
    !sessions.hasAvailableClient(clients.get(generation));
  const evictGeneration = async (held: EngineYdocProviderSession): Promise<void> => {
    try {
      await held.evict();
    } catch (error) {
      // A killed engine can't answer, and has no lease left to release.
      if (!gone(held)) throw error;
    }
  };
  let closed = false;
  let dead = false;
  const deadSessionToken = {};
  let operationChain: Promise<void> = Promise.resolve();
  const openingRemoteUpdates = new WeakMap<
    EngineYdocProviderSession,
    { updates: { update: Uint8Array; head?: YdocDeliveredHead }[]; installed: boolean }
  >();
  // The head a generation's state was opened or last installed with, or `{}`
  // when that head is unknown, so the renderer forgets the head it held.
  const installedHead = (session: EngineYdocProviderSession): YdocDeliveredHead =>
    session.headSha256 === undefined ? {} : { sha256: session.headSha256 };

  const append = <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = operationChain.then(operation);
    operationChain = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  };

  // Releases that have started and not failed. The window keeps nothing once
  // main accepts an edit, so none is accepted while one runs.
  let releases = 0;
  // Runs a release at its turn. Edits accepted while it waited go before it,
  // and a release that fails lets edits in again.
  const appendRelease = async (release: () => Promise<void>): Promise<void> => {
    await append(async () => {
      releases += 1;
    });
    try {
      await append(release);
    } catch (error) {
      releases -= 1;
      throw error;
    }
  };

  const markDead = (unreleased: EngineYdocProviderSession | null): void => {
    releaseObligation ??= unreleased;
    current = null;
    checkpointUnresolved();
    input.onDead();
    if (dead) return;
    dead = true;
    deps.healthNotice.sessionDied(deadSessionToken, input.path);
  };

  // A dead session that later rebuilds a generation is live again — leaving
  // it marked dead would defer capture of the path forever and keep an honest
  // workspace notice up about a session that recovered. The dead generation's
  // lease went with it (a live one would have made this open refuse), so the
  // release obligation it left behind is discharged too.
  const markAlive = (): void => {
    releaseObligation = null;
    const revived = dead;
    if (revived) {
      dead = false;
      deps.healthNotice.sessionCleared(deadSessionToken);
    }
    retireCheckpointIfDurable();
    if (revived) input.onAlive();
  };

  // If releasing without settling fails, retry once with settlement.
  const releaseGeneration = async (generation: EngineYdocProviderSession): Promise<void> => {
    try {
      await generation.close({ settle: false });
    } catch {
      await generation.close({ settle: true });
    }
  };

  // `seedAbsentLineage: false` for every generation after the first. A hard
  // daemon kill can lose the object's durable lineage, and a reopen would
  // then seed a fresh doc from the .md — a new client id whose state does not
  // overlap the canonical doc, so merging it would append a second copy of
  // the file. The canonical doc is the renderer's truth; the replacement
  // starts empty. Recovery restores the admitted base without author credit,
  // then replays each pending original under its own author and request ID.
  // Settle tokens are minted PER GENERATION and every generation starts at 1,
  // so a token alone does not identify a settle across a daemon restart. The
  // generation is stamped here, where it is known, and travels with every
  // settle callback.
  let generations = 0;
  // Whether the file is behind this document. Every update counts when it
  // enters the document, local or remote, since either arms a settle, and
  // a settle covers the updates counted when it started. The debt is the
  // gap. It outlives a generation, whose armed settle and retry ladder die
  // with it, and adoption reads it to settle the replacement. It is
  // counted from updates rather than from settle failures: a generation
  // can drop inside its settle delay and report the failure only after
  // adoption has already looked.
  //
  // A settle refused because the file changed outside dohc, or because a
  // conflict is open, forgives the debt and stops adoption from settling
  // at all, owed or replayed, until a settle succeeds: a reopened
  // generation expects whatever head the engine now holds, so it would
  // write the document over that change.
  let updatesCounted = 0;
  let updatesSettled = 0;
  let settleForgiven = false;
  const settleCovers = new Map<
    string,
    { updates: number; entered: number; state: Y.Snapshot | null }
  >();
  // What entered the document, and how much of it a committed settle put in
  // History. Unlike the debt above, no refusal forgives it. A settle waits for
  // every edit its own generation was given, so it proves those, and nothing
  // while that generation is still being given what an earlier one held.
  let entered = 0;
  let recorded = 0;
  // The drafts in Notices. One goes only when a save that reached the file, or a
  // newer draft, holds every edit in it.
  let drafts: { handle: string; update: Uint8Array }[] = [];
  const discardDraftsIn = (state: Y.Snapshot): void => {
    drafts = drafts.filter(({ handle, update }) => {
      if (!Y.snapshotContainsUpdate(state, update)) return true;
      input.onDraftObsolete?.(handle);
      return false;
    });
  };
  // Puts text in Notices through the app's draft store, and answers a
  // handle to the write. A refusal tells the person, since the text is then only in
  // the open document.
  const preserveText = async (
    doc: Y.Doc,
    contentKind: YdocContentKind | undefined,
    reason?: "deleted",
  ): Promise<string> => {
    try {
      if (!sessionObjectId || contentKind === undefined || !deps.preserveUnsentState) {
        throw new Error("Y.Doc recovery has no object identity.");
      }
      return await deps.preserveUnsentState({
        path: input.path,
        objectId: sessionObjectId,
        contentKind,
        doc,
        ...(reason ? { reason } : {}),
      });
    } catch (error) {
      const name = input.path.split("/").at(-1) ?? input.path;
      const message = `Unsent changes to ${name} are not saved. ${errorMessage(error)} Copy them from the open document before you quit dohc.`;
      onError(`draft preservation of ${input.path}`, error);
      input.onEditRefused?.("draft-preservation", message);
      throw error;
    }
  };
  const settleOwed = (): boolean => !settleForgiven && updatesSettled < updatesCounted;
  let initialized = false;
  let reconnectAfterOpen: (() => void) | undefined;
  // A peer update can start the provider's timer before the opening disk
  // read finishes. Keep its deadline, but never save a failed open.
  let settleAfterOpen: (() => void) | undefined;
  const scheduleInitialSettle = (settle: () => void, ms: number) => {
    const timer = setTimeout(() => {
      if (initialized) settle();
      else settleAfterOpen = settle;
    }, ms);
    return () => {
      clearTimeout(timer);
      if (settleAfterOpen === settle) settleAfterOpen = undefined;
    };
  };
  const openGeneration = async (
    seedAbsentLineage: boolean,
    openOptions?: { retryTransportErrors?: boolean },
  ): Promise<EngineYdocProviderSession> => {
    // A stopped capture has closed the workspace's engine session, and
    // nothing would close one opened now.
    if (deps.stopped()) throw closedError();
    return await sessions.run(
      workspace,
      async (binding) => {
        const generation = ++generations;
        if (typeof binding.client.onEvent !== "function") {
          throw new Error("Rust engine client does not expose Y.Doc event delivery.");
        }
        let opened: EngineYdocProviderSession | null = null;
        const opening = {
          updates: [] as { update: Uint8Array; head?: YdocDeliveredHead }[],
          installed: false,
        };
        const requestReconnect = (error: unknown): void => {
          if (opened === null || closed || !isEngineSessionReconnectError(error)) {
            return;
          }
          // A rebind can settle a replacement. Wait for the disk read and
          // initial delivery to succeed before this session can do either.
          if (!initialized) {
            reconnectAfterOpen = () => requestReconnect(error);
            return;
          }
          checkpointUnresolved();
          const failed = opened;
          void append(async () => {
            if (current === failed) await rebind(failed);
          }).catch((rebindError: unknown) => {
            onError(`Y.Doc rebind of ${input.path}`, rebindError);
          });
        };
        const providerOpened = await openProvider({
          ...(generation === 1 && input.allowLossySourceSha256
            ? { allowLossySourceSha256: input.allowLossySourceSha256 }
            : {}),
          transport: binding.client as EngineTransport,
          workspace: binding.workspace,
          versionId: input.versionId,
          path: input.path,
          seedAbsentLineage,
          ...(!initialized ? { scheduleSettle: scheduleInitialSettle } : {}),
          ...(deps.settleDebounceMs !== undefined
            ? { settleDebounceMs: deps.settleDebounceMs }
            : {}),
          // A reopen must find the object this session opened. If the path
          // now names another object, refuse rather than replay this
          // document into it. Naming it also tells the engine this open
          // continues the document, so it refuses to create a file the
          // document had and that was deleted outside dohc.
          ...(sessionObjectId ? { expectedObjectId: sessionObjectId } : {}),
          ...(input.contentKind ? { contentKind: input.contentKind } : {}),
          // A note the WYSIWYG editor opens can seed past the in-band cap.
          // A larger one keeps its read preview and edits its file directly.
          largeSeed: { workspaceId, maxBytes: WYSIWYG_MARKDOWN_THRESHOLD_BYTES },
          onRemoteUpdate: (update, head) => {
            const installed = current === opened && canonicalDoc !== null;
            if (update.byteLength > 2 && (installed || !opening.installed)) entered += 1;
            if (current !== opened || canonicalDoc === null) {
              if (!opening.installed) opening.updates.push({ update, ...(head ? { head } : {}) });
              return;
            }
            Y.applyUpdate(canonicalDoc, update);
            Y.applyUpdate(recordedDoc, update);
            recordedStateVector = Y.encodeStateVector(recordedDoc);
            // A head alone changes nothing a settle must carry.
            if (update.byteLength > 2) updatesCounted += 1;
            input.onRemoteUpdate(update, head);
          },
          onLineageReplaced: (replacement, recoveredPaths, head) => {
            const editorVisible = refusedEditorVisible;
            refusedEditorVisible = null;
            if (current !== opened || canonicalDoc === null) return;
            const retired = canonicalDoc;
            canonicalDoc = replacement;
            entered += 1;
            // A note that left live editing keeps its claim, but the room's rows are gone
            // from it. The pause's copy took the edits still waiting here.
            const left = leaving === opened && opened?.ownerBound === false;
            if (left) leaving = null;
            if ((opened?.lineageClaimId ?? null) !== canonicalLineageClaimId || left) {
              clearPendingRecords();
              recordedDoc.destroy();
              recordedDoc = new Y.Doc();
              Y.applyUpdate(recordedDoc, Y.encodeStateAsUpdate(replacement));
              recordedStateVector = Y.encodeStateVector(recordedDoc);
            }
            canonicalLineageClaimId = opened?.lineageClaimId ?? null;
            if (editorVisible !== false) {
              announceReplacement(Y.encodeStateAsUpdate(replacement), recoveredPaths, head);
            }
            retired.destroy();
          },
          preserveUnsentState: deps.preserveUnsentState
            ? async (doc) => {
                await preserveText(doc, opened?.contentKind);
              }
            : undefined,
          onLocalEditError: requestReconnect,
          pendingEdits,
          // requestReconnect returns early for anything that is not a
          // reconnect error, so it is not an error sink: every settle
          // failure also goes to onSettleError, which reports it.
          onSessionError: requestReconnect,
          onSettleStart: (token) => {
            const proves = current === opened;
            settleCovers.set(`${generation}:${token}`, {
              updates: updatesCounted,
              entered: proves ? entered : 0,
              state: proves && drafts.length > 0 ? Y.snapshot(canonicalDoc!) : null,
            });
            input.onSettleStart(token, generation);
          },
          onSettleError: (error, token) => {
            settleCovers.delete(`${generation}:${token}`);
            // A transient refusal or a lost session leaves the debt for the
            // retry or the replacement. Any other refusal, such as the file
            // changing outside dohc, forgives it.
            if (
              !isTransientEngineCause(error) &&
              !hasRefusalInCauseChain(error, isEngineSessionReconnectError)
            ) {
              updatesSettled = updatesCounted;
              settleForgiven = true;
            }
            return input.onSettleError(error, token, generation);
          },
          onSettled: async (result, token) => {
            const key = `${generation}:${token}`;
            const covered = settleCovers.get(key);
            settleCovers.delete(key);
            if (covered !== undefined) {
              updatesSettled = Math.max(updatesSettled, covered.updates);
              recorded = Math.max(recorded, covered.entered);
            }
            settleForgiven = false;
            if (result.materialized) diskHeadSha256 = result.sha256;
            const inFile = await input.onSettled(result, token, generation);
            if (inFile !== false && covered?.state) discardDraftsIn(covered.state);
            return inFile;
          },
        });
        opened = providerOpened;
        clients.set(opened, binding.client);
        // The engine says when the document holds more than its file.
        if (opened.unsettled) entered += 1;
        openingRemoteUpdates.set(opened, opening);
        return opened;
      },
      {
        retryTransportErrors: openOptions?.retryTransportErrors ?? true,
        // A new folder's import refuses a file it has not captured yet. The
        // open waits for the import's wake instead of the whole import.
        retryInitialCapture: true,
      },
    );
  };

  // Reconcile a freshly opened generation against the canonical doc and
  // install it: daemon-side edits land in the canonical doc first, then every
  // renderer edit the replacement is missing is replayed into it. The exposed
  // Y.Doc never changes identity across daemon generations.
  const adoptGeneration = async (
    doc: Y.Doc,
    replacement: EngineYdocProviderSession,
    // Announced when the REPLAY is armed on the replacement — the moment the
    // settle that will carry it exists. Anything later is too late: that
    // settle can start while the replay's journal RPC is still in flight, and
    // an edit counted after the RPC returns is missing from the seq that
    // settle reports. The settle then succeeds carrying the edit while
    // vouching for a seq below it, and with nothing left to arm another
    // settle the document sits on "Saving…" for good.
    onReplayArmed?: () => void,
  ): Promise<void> => {
    let replayArmed = false;
    let handedOff = false;
    try {
      let replacementClaimId = replacement.lineageClaimId ?? null;
      const claimChanged = replacementClaimId !== canonicalLineageClaimId;
      // Enabling sync drops this session's generation, and the sync pass
      // can claim the lineage before the next edit reopens it. The engine
      // then reports that it made the claim from this lineage's own
      // unclaimed history, and the canonical doc extends that history. A
      // hash of the full state cannot prove it: the doc holds edits the
      // lost generation never recorded, and it garbage-collects deleted
      // content the engine keeps.
      const promotedSameLineage =
        canonicalLineageClaimId === null &&
        replacementClaimId !== null &&
        (isExactYDocClaimPromotion(doc, replacementClaimId) ||
          (replacement.lineageOriginatedHere === true &&
            replacement.objectId === sessionObjectId &&
            claimCoversRecordedHistory(replacement.doc, recordedStateVector)));
      if (claimChanged && !promotedSameLineage) {
        if (
          replacement.lineage === "absent" &&
          !claimCoversRecordedHistory(replacement.doc, recordedStateVector)
        ) {
          throw new YdocAdapterError(
            "acknowledged-state-missing",
            "dohc could not restore all saved edits. Keep this editor open and restart dohc.",
          );
        }
        openingRemoteUpdates.delete(replacement);
        clearPendingRecords();
        canonicalDoc = replacement.doc;
        canonicalLineageClaimId = replacementClaimId;
        recordedStateVector = Y.encodeStateVector(replacement.doc);
        recordedDoc.destroy();
        recordedDoc = new Y.Doc();
        Y.applyUpdate(recordedDoc, Y.encodeStateAsUpdate(replacement.doc));
        current = replacement;
        announceReplacement(Y.encodeStateAsUpdate(replacement.doc), [], installedHead(replacement));
        doc.destroy();
        markAlive();
        return;
      }
      const opening = openingRemoteUpdates.get(replacement);
      const updatesIncludedInRemoteDelta = opening?.updates.length ?? 0;

      const remoteDelta = Y.encodeStateAsUpdate(replacement.doc, Y.encodeStateVector(doc));
      // The generation's head, read with its state, goes even when the
      // state adds nothing.
      Y.applyUpdate(doc, remoteDelta);
      Y.applyUpdate(recordedDoc, remoteDelta);
      input.onRemoteUpdate(remoteDelta, installedHead(replacement));
      if (!claimCoversRecordedHistory(replacement.doc, recordedStateVector)) {
        // The daemon only admits a neutral seed into an absent lineage.
        // Refuse an incomplete existing lineage rather than crediting old
        // work to a new author or projecting an incomplete document.
        if (replacement.lineage !== "absent" || !replacement.reestablishAcknowledgedState) {
          throw new YdocAdapterError(
            "acknowledged-state-missing",
            "dohc could not restore all saved edits. Keep this editor open and restart dohc.",
          );
        }
        await replacement.reestablishAcknowledgedState(
          Y.encodeStateAsUpdate(recordedDoc, Y.encodeStateVector(replacement.doc)),
        );
        replacementClaimId = replacement.lineageClaimId ?? replacementClaimId;
      }
      // Replay only unacknowledged originals. State-vector diffs include the
      // full delete set and cannot preserve each operation's author.
      for (const record of pendingRecords()) {
        if (record.edit.outcome !== undefined) continue;
        if (record.unanswered !== null) {
          if (durableUpdateCovers(replacement.initialUpdate, record.update)) {
            acknowledge(record, doc);
          } else {
            const editorVisible = refuseRecord(record, record.unanswered.error);
            const restored = new Y.Doc();
            Y.applyUpdate(restored, Y.encodeStateAsUpdate(recordedDoc));
            for (const pending of pendingRecords()) Y.applyUpdate(restored, pending.update);
            canonicalDoc = restored;
            if (editorVisible) announceReplacement(Y.encodeStateAsUpdate(restored), []);
            doc.destroy();
            doc = restored;
          }
          continue;
        }
        replayArmed = !settleForgiven;
        try {
          record.sent = true;
          const replay =
            replacement.replayLocalUpdate?.bind(replacement) ??
            replacement.applyLocalUpdate.bind(replacement);
          const journaled = replay(record.update, {
            ...record.options,
            armSettle: replayArmed,
            pendingEdit: record.edit,
          });
          // Each edit is announced as its own replay arms the settle that
          // carries it, in typing order: the save count is the last edit
          // announced, and never names one the replacement does not hold.
          record.armed?.();
          await journaled;
        } catch (error) {
          if (!recordUpdateFailure(record, error)) throw error;
          if (record.unanswered === null) {
            const editorVisible = refuseRecord(record, error);
            const restored = new Y.Doc();
            Y.applyUpdate(restored, Y.encodeStateAsUpdate(recordedDoc));
            for (const pending of pendingRecords()) Y.applyUpdate(restored, pending.update);
            canonicalDoc = restored;
            if (editorVisible) announceReplacement(Y.encodeStateAsUpdate(restored), []);
            doc.destroy();
            doc = restored;
          }
          // Reopen from durable state before deciding an unanswered write
          // or replaying work after a definitive refusal.
          openingRemoteUpdates.delete(replacement);
          await replacement.evict();
          handedOff = true;
          current = null;
          canonicalLineageClaimId = replacementClaimId;
          recordedStateVector = Y.encodeStateVector(recordedDoc);
          let clean: EngineYdocProviderSession;
          try {
            clean = await openGeneration(false, { retryTransportErrors: false });
          } catch (openError) {
            markDead(null);
            throw openError;
          }
          await adoptGeneration(doc, clean, onReplayArmed);
          return;
        }
        acknowledge(record, doc);
        replacementClaimId = replacement.lineageClaimId ?? replacementClaimId;
      }
      onReplayArmed?.();
      current = replacement;
      if (opening) {
        opening.installed = true;
        openingRemoteUpdates.delete(replacement);
        for (const { update, head } of opening.updates.slice(updatesIncludedInRemoteDelta)) {
          Y.applyUpdate(doc, update);
          Y.applyUpdate(recordedDoc, update);
          input.onRemoteUpdate(update, head);
        }
      }
      canonicalLineageClaimId = replacementClaimId;
      recordedStateVector = Y.encodeStateVector(recordedDoc);
    } catch (error) {
      if (handedOff) throw error;
      openingRemoteUpdates.delete(replacement);
      try {
        await replacement.evict();
        markDead(null);
      } catch {
        markDead(replacement);
      }
      throw error;
    }
    markAlive();
    // A settle the failed generation owed survives the rebind: its retry
    // died with it, and when the replacement needed no replay (the engine
    // already holds the edit) nothing above armed a settle, which would
    // leave the artifact stale until an unrelated edit. Ask the
    // replacement to settle: unchanged content routes through the engine's
    // idempotent branch, which replays the pending write, and a still-held
    // lock re-enters the provider's own retry ladder. Failures are
    // reported through the settle channel like any other, so nothing extra
    // to do with the rejection here.
    if (!replayArmed && settleOwed()) {
      void replacement.settleNow().catch(() => undefined);
    }
  };

  const rebind = async (
    failed: EngineYdocProviderSession,
    options?: {
      releaseBeforeOpen?: boolean;
      retryTransportErrors?: boolean;
      // The recovery replay is an arm point like any other: when the failed
      // generation never armed anything (a SYNCHRONOUS refusal throws before
      // its settle exists), this replay is the first settle that will carry
      // the edit, and the only one that will.
      onReplayArmed?: () => void;
    },
  ): Promise<void> => {
    if (current !== failed || canonicalDoc === null || closed) return;
    const doc = canonicalDoc;
    checkpointUnresolved();
    if (options?.releaseBeforeOpen) {
      try {
        // Recovery must retain acknowledged originals in the durable lineage.
        // A prune-close would leave only the artifact and lose their CRDT IDs.
        await failed.evict();
      } catch (error) {
        markDead(failed);
        throw error;
      }
      if (current !== failed || closed) return;
      current = null;
    }
    let replacement: EngineYdocProviderSession;
    try {
      replacement = await openGeneration(false, {
        retryTransportErrors: options?.retryTransportErrors,
      });
    } catch (error) {
      if (retireForObjectChange(error)) return;
      markDead(failed);
      throw error;
    }
    await adoptGeneration(doc, replacement, options?.onReplayArmed);
    // A reconnect-class failure means the prior daemon/workspace binding is
    // gone. Opening the replacement first is the release boundary; sending a
    // close through the broken transport can only fail and must not turn a
    // recoverable daemon restart into a dead session.
  };

  // A session whose generation died leaves the canonical doc as the only
  // holder of the renderer's text. Rebuild a generation around it so a dead
  // session heals instead of discarding every keystroke.
  //
  // The open does not retry the transport ladder. This runs on the settle and
  // close paths, and `will-quit` races the entire shutdown chain — engine
  // stores, relay workspaces, the daemon stop — against one 3s timer with
  // these closes first in line. A revive that needs seconds to wait a daemon
  // back up cannot help at quit anyway, and must not starve the cleanup that
  // still can. A daemon that is already back answers on the first attempt.
  //
  // Opening is the only release boundary available here: a generation that
  // died with its daemon took its lease with it, and one that died still
  // holding a live lease refuses the open and stays dead for close() to
  // converge — the retained release obligation remains teardown's job.
  const reviveDeadSession = async (doc: Y.Doc, onReplayArmed?: () => void): Promise<void> => {
    if (closed || current !== null || objectChanged) return;
    let replacement: EngineYdocProviderSession;
    try {
      replacement = await openGeneration(false, { retryTransportErrors: false });
    } catch (error) {
      if (retireForObjectChange(error)) return;
      throw error;
    }
    await adoptGeneration(doc, replacement, onReplayArmed);
  };

  // The engine refused a write because it holds another history. The
  // refused generation's resync installs the winner through
  // onLineageReplaced; the refused update is never replayed into it.
  const replaceRefusedHistory = async (
    generation: EngineYdocProviderSession,
    record: PendingRecord,
  ): Promise<void> => {
    removePendingRecord(record);
    if (current !== generation || closed) return;
    try {
      await generation.resync?.();
    } catch (error) {
      onError(`Y.Doc resync of ${input.path}`, error);
    }
  };

  // A reopen names the object this session opened, and the engine refuses
  // it when the path now holds another object. That is not a lost
  // generation to retry: report it once and stay closed to reopening.
  const retireForObjectChange = (error: unknown): boolean => {
    if (!hasRefusalInCauseChain(error, isYdocObjectChangedRefusal)) return false;
    current = null;
    if (!objectChanged) {
      objectChanged = true;
      input.onObjectChanged();
    }
    return true;
  };

  // A keyed refusal restores the caller's document. A lost answer retains
  // the original record so a replacement can ask the ledger for its result.
  const applyKeyedUpdate = async (
    update: Uint8Array,
    applyOptions: Parameters<WorkspaceEngineYDocProviderSession["applyLocalUpdate"]>[2],
    armed: () => void,
    record: PendingRecord,
  ): Promise<void> => {
    const unanswered = (error: unknown): Error =>
      record.sent ? keyedWriteUncertain(error) : keyedWriteNotRecorded(error);
    const refused = async (error: unknown): Promise<unknown> => {
      if (!hasRefusalInCauseChain(error, (cause) => cause instanceof YdocUpdateNotRecordedError))
        return error;
      try {
        await flushCheckpoint();
      } catch (cause) {
        onError("Typing checkpoint", cause);
        return keyedWriteUncertain(error);
      }
      return keyedWriteNotRecorded(error);
    };
    for (let attempt = 0; ; attempt += 1) {
      if (canonicalDoc === null || closed) throw unanswered(closedError());
      const doc = canonicalDoc;
      try {
        if (current === null) {
          await reviveDeadSession(doc, armed);
        }
      } catch (error) {
        if (record.acknowledged) return;
        if (record.refusal !== null) throw await refused(record.refusal.error);
        if (!record.sent) removePendingRecord(record);
        throw unanswered(error);
      }
      if (record.acknowledged) return;
      if (record.refusal !== null) throw await refused(record.refusal.error);
      if (record.edit.outcome !== undefined) throw lineageReplaced();
      if (current === null) throw unanswered(closedError());
      const generation = current;
      // The first generation's doc is the canonical doc, and it takes the
      // update before the journal answers. Keep the state to return to.
      const restoreOnFailure = generation.doc === doc;
      try {
        record.sent = true;
        const journaled = generation.applyLocalUpdate(update, {
          ...applyOptions,
          pendingEdit: record.edit,
        });
        armed();
        await journaled;
        acknowledge(record, doc);
        recordedStateVector = Y.encodeStateVector(recordedDoc);
        if (canonicalLineageClaimId === null && generation.lineageClaimId != null) {
          canonicalLineageClaimId = generation.lineageClaimId;
        }
        return;
      } catch (error) {
        if (restoreOnFailure && canonicalDoc === doc) {
          const restored = new Y.Doc();
          Y.applyUpdate(restored, Y.encodeStateAsUpdate(recordedDoc));
          canonicalDoc = restored;
        }
        // The failed generation still holds this doc, and keeps it until
        // something replaces the generation. Replacing it does not
        // acknowledge this write: the caller receives the refusal.
        if (isLineageChangedCause(error)) {
          await replaceRefusedHistory(generation, record);
          throw error;
        }
        if (recordUpdateFailure(record, error) && record.unanswered === null) {
          const editorVisible = refuseRecord(record, error);
          if (canonicalDoc !== doc && generation.doc === canonicalDoc) throw await refused(error);
          if (editorVisible && canonicalDoc !== null)
            announceReplacement(Y.encodeStateAsUpdate(canonicalDoc), []);
        }
        const retired = canonicalDoc === doc ? null : doc;
        try {
          await rebind(generation, {
            releaseBeforeOpen: !isEngineSessionReconnectError(error),
          });
        } catch (rebindError) {
          // The session's own failure, reported as one. The write's result
          // is still the engine's answer when it gave one.
          onError(`Y.Doc rebind of ${input.path}`, rebindError);
          if (record.acknowledged) return;
          const refusal = (record as PendingRecord).refusal;
          if (refusal !== null) throw await refused(refusal.error);
          throw keyedWriteUncertain(error);
        }
        // Its generation was replaced, so nothing reads this doc now.
        retired?.destroy();
        const refusal = (record as PendingRecord).refusal;
        if (refusal !== null) throw await refused(refusal.error);
        if (record.acknowledged) return;
        if (record.edit.outcome !== undefined) throw lineageReplaced();
        if (attempt > 0) throw keyedWriteUncertain(error);
      }
    }
  };

  const keyedWriteNotRecorded = (cause: unknown): Error =>
    new Error(
      `The engine did not record this write to ${input.path}, and nothing of it was kept. Retry with the same request.`,
      { cause },
    );

  const keyedWriteUncertain = (cause: unknown): Error =>
    new Error(
      `The write to ${input.path} may have been recorded. Read the record, then retry with the same request.`,
      { cause },
    );

  const closedError = (cause?: unknown): Error => new YDocSessionClosedError(input.path, cause);

  const executeWithReconnect = async <T>(
    operation: (session: EngineYdocProviderSession) => Promise<T>,
    options?: { retryTransportErrors?: boolean },
  ): Promise<T> => {
    if (closed) throw closedError();
    // Settling and closing are the paths that PERSIST. A dead session still
    // holds the user's text in the canonical doc, so rebuild a generation for
    // it to land in rather than reporting closed and dropping it.
    if (current === null) {
      if (canonicalDoc === null) throw closedError();
      try {
        await reviveDeadSession(canonicalDoc);
      } catch (error) {
        throw closedError(error);
      }
      if (current === null) throw closedError();
    }
    const generation = current;
    try {
      return await operation(generation);
    } catch (error) {
      if (!isEngineSessionReconnectError(error)) throw error;
      await rebind(generation, {
        retryTransportErrors: options?.retryTransportErrors,
      });
      if (current === null) throw error;
      return await operation(current);
    }
  };

  // The first generation opens on the capture chain. Its retry
  // window is bounded by the TASK's budget, which the open runs
  // inside — no per-run deadline here, or the task would carry two.
  // Rebinds after a daemon death run on the session's own operation chain,
  // outside that budget, and keep the full ladder.
  await deps.waitForTypingRecovery?.();
  current = await openGeneration(true);
  let initialUpdate: Uint8Array;
  try {
    checkpointContentKind = current.contentKind;
    canonicalDoc = current.doc;
    Y.applyUpdate(recordedDoc, Y.encodeStateAsUpdate(canonicalDoc));
    canonicalLineageClaimId = current.lineageClaimId ?? null;
    sessionObjectId = current.objectId;
    recordedStateVector = Y.encodeStateVector(canonicalDoc);
    if (deps.writeTypingCheckpoint)
      diskHeadSha256 = await readFile(join(rootPath, input.path))
        .then(sha256Hex)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
    const initialOpening = openingRemoteUpdates.get(current);
    if (initialOpening) {
      initialOpening.installed = true;
      openingRemoteUpdates.delete(current);
      for (const { update, head } of initialOpening.updates) {
        input.onRemoteUpdate(update, head);
      }
    }
    // A daemon update can arrive after the provider has encoded its initial
    // state but before this generation is installed. The provider has already
    // applied it to `doc`; encode the installed canonical state so the
    // renderer cannot initialize from the stale pre-update snapshot.
    initialUpdate = Y.encodeStateAsUpdate(canonicalDoc);
  } catch (error) {
    closed = true;
    const held = current;
    current = null;
    canonicalDoc = null;
    recordedDoc.destroy();
    await deps.evictFailedOpen(input.path, error, () => evictGeneration(held));
    throw error;
  }
  const objectId = current.objectId;
  const sessionVersionId = current.versionId;
  const contentKind = current.contentKind;
  const sessionPath = current.path;
  const openedHead = current.head;
  const openedLineage = current.lineage;
  const openedUnsettled = current.unsettled;
  const newNoteSchemaVersion = current.newNoteSchemaVersion;

  // Journals one local update on this session's chain. `decide` runs when
  // the update's turn comes and reads the canonical doc as it stands then,
  // with every remote update this process has received, so a check it
  // makes and the update it returns cannot be split by one. It returns
  // null to journal nothing. Resolves whether an update was journaled; a
  // failure after deciding is this session's to recover, and is reported
  // here rather than to the caller.
  const journalLocalUpdate = (
    decide: (doc: Y.Doc) => Uint8Array | null,
    onArmed: (() => void) | undefined,
    applyOptions: Parameters<WorkspaceEngineYDocProviderSession["applyLocalUpdate"]>[2],
    confirmRecording = true,
  ): Promise<boolean> => {
    // One announcement per update, at the first provider call that arms a
    // settle carrying it. Three calls can be that first one — the live
    // generation's own, a dead session's revive replay, and a failed
    // generation's recovery replay — and which one gets there depends on
    // how the generation failed. Handing the same once-guarded function to
    // all three is what stops that from mattering: the count can neither
    // lead the armed settle (a "Saved" over content it never carried) nor
    // lag it (a settle that saves the edit while vouching for a seq below
    // it, leaving the document on "Saving…" with nothing left to arm
    // another settle).
    const armed = announceOnce(onArmed);
    const keyed = confirmRecording && applyOptions?.idempotencyKey !== undefined;
    const capturedOptions = {
      ...structuredClone(applyOptions ?? {}),
      idempotencyKey: applyOptions?.idempotencyKey ?? createId(),
    };
    let decided = false;
    let durableRecord: PendingRecord | undefined;
    return append(async () => {
      if (canonicalDoc === null || closed) throw closedError();
      const doc = canonicalDoc;
      const decidedUpdate = decide(doc);
      decided = true;
      if (decidedUpdate === null) return false;
      // Renderer input was copied before it entered this chain. Keep that
      // immutable original as the only main-side retained byte array.
      const update = confirmRecording ? new Uint8Array(decidedUpdate) : decidedUpdate;
      let record: PendingRecord;
      try {
        if (wouldExceedPendingLimit(update)) throw new Error("pending-edits-limit");
        // A keyed write its caller can retry may be dropped unrecorded.
        record = newRecord(
          pendingEdits.admit(update, capturedOptions, keyed),
          capturedOptions,
          !keyed,
        );
      } catch (error) {
        const refused = newRecord(
          detachedYdocEdit(update, capturedOptions.idempotencyKey),
          capturedOptions,
          !keyed,
        );
        durableRecord = refused;
        if (refuseRecord(refused, error)) {
          announceReplacement(Y.encodeStateAsUpdate(doc), []);
        }
        if (keyed) throw refused.refusal?.error;
        return false;
      }
      durableRecord = record;
      record.armed = armed;

      // Counted before any generation arms a settle for it, so a settle
      // that starts afterwards covers it and one that started before
      // does not.
      updatesCounted += 1;
      entered += 1;
      if (keyed) {
        await applyKeyedUpdate(update, capturedOptions, armed, record);
        return true;
      }
      // The renderer has already accepted this update, so the canonical doc
      // — the renderer's truth — records it before anything else may fail.
      // A daemon generation is rebuilt around that text, never instead of
      // it: dropping the update here is exactly how visible typing vanished
      // once a generation died.
      if (current === null) {
        Y.applyUpdate(doc, update);
        // Revival replays pending originals, including this update.
        // Announce it when replay arms settlement.
        await reviveDeadSession(doc, armed);
        return true;
      }
      const generation = current;
      try {
        // The provider journals and arms its settle synchronously inside
        // this call, so the update is covered from here. Announce it before
        // awaiting the journal round trip: the settle it just armed may
        // start before that round trip returns.
        const journaled = generation.applyLocalUpdate(update, {
          ...capturedOptions,
          pendingEdit: record.edit,
        });
        armed();
        await journaled;
        acknowledge(record, doc);
        recordedStateVector = Y.encodeStateVector(recordedDoc);
        // A successful record can promote a local-only lineage. Retain
        // the durable claim now; later deltas change the full-state hash.
        if (canonicalLineageClaimId === null && generation.lineageClaimId != null) {
          canonicalLineageClaimId = generation.lineageClaimId;
        }
      } catch (error) {
        if (recordUpdateFailure(record, error) && record.unanswered === null) {
          refuseRecord(record, error);
          // Production providers already restore admitted state and announce
          // its replacement. Injected providers may need a clean reopen.
          if (generation.doc === canonicalDoc && canonicalDoc !== doc) return false;
          const restored = new Y.Doc();
          Y.applyUpdate(restored, Y.encodeStateAsUpdate(recordedDoc));
          canonicalDoc = restored;
          announceReplacement(Y.encodeStateAsUpdate(restored), []);
          await rebind(generation, { releaseBeforeOpen: true });
          return false;
        }
        // The renderer keeps the refused typing in its retired editor and
        // sets it aside before it accepts the winner.
        if (isLineageChangedCause(error)) {
          await replaceRefusedHistory(generation, record);
          return false;
        }
        // A live refusal still owns its lease and must close first; a
        // transport restart opens first because the old daemon is gone.
        //
        // A SYNCHRONOUS refusal threw before the line above, so nothing was
        // armed and nothing announced. The recovery replay below is then
        // the first and only settle that will carry this edit, and the
        // once-guard makes announcing there a no-op when the failure was
        // asynchronous and the count already rose.
        Y.applyUpdate(doc, update);
        // A transient refusal is not a broken generation, and rebinding
        // for one is worse than doing nothing. The provider holds what the
        // engine refused and has already re-armed its own ladder to resend
        // it; closing that provider cancels the retry, and if the
        // replacement's replay meets the same busy store the session is
        // marked dead with no timer behind it — canonical text in memory
        // only, the.md stale until some unrelated edit.
        //
        // Absorbed, therefore, rather than recovered from: the retry
        // already exists one layer down. Every other class here really
        // does need a new generation — a dropped transport, a quarantined
        // session, a session the daemon no longer knows — so this stays
        // narrow and everything else still rebinds.
        //
        // Until the resend is recorded, the typing lives only in memory, so
        // it goes to the typing checkpoint, as in an outage. The engine's
        // acknowledgement retires it. Once the checkpoint has started,
        // later typing reaches it on its timer.
        if (isTransientEngineCause(error)) {
          if (!checkpointBase) checkpointUnresolved();
          armed();
          return true;
        }
        await rebind(generation, {
          releaseBeforeOpen: !isEngineSessionReconnectError(error),
          onReplayArmed: armed,
        });
      }
      return true;
    })
      .catch((error: unknown) => {
        // A keyed write's failure belongs to the caller that chose the key.
        if (!decided || keyed) throw error;
        onError(`Y.Doc local update of ${input.path}`, error);
        return true;
      })
      .then((changed) => {
        if (durableRecord) {
          durableRecord.journalFinished = true;
          notifyDurable(durableRecord);
        }
        return changed;
      });
  };

  let drafting: Promise<void> = Promise.resolve();
  const setTextAside = (reason?: "deleted"): Promise<void> => {
    const written = drafting.then(async () => {
      if (canonicalDoc === null) throw closedError();
      // A save already recorded all of it, or it is a new page's empty paragraph.
      if (entered <= recorded) return;
      if (contentKind === "richdoc" && yDocToArtifactMarkdown(canonicalDoc) === "") return;
      const state = Y.snapshot(canonicalDoc);
      const update = Y.encodeStateAsUpdate(canonicalDoc);
      const handle = await preserveText(canonicalDoc, contentKind, reason).catch(
        (error: NodeJS.ErrnoException) => {
          throw new Error(
            `“${input.path}” has edits that weren't saved to it, and dohc couldn't keep them (${error.code ?? error.message}). Nothing changed. Check this computer's free space and folder access, then try again.`,
            { cause: error },
          );
        },
      );
      discardDraftsIn(state);
      drafts.push({ handle, update });
    });
    drafting = written.catch(() => undefined);
    return written;
  };

  const restartSafeSession: RestartSafeYDocSession = {
    get nativeOwner() {
      const captured = current;
      if (!captured?.nativeOwner || closed) return undefined;
      const owner = captured.nativeOwner;
      const assertCurrent = () => {
        if (current !== captured || closed) throw closedError();
      };
      return {
        sessionId: owner.sessionId,
        onDurableLocalChange: (handler: () => void) => {
          assertCurrent();
          return owner.onDurableLocalChange(() => {
            if (current === captured && !closed) handler();
          });
        },
        onSettlementWanted: (handler: () => void) => {
          assertCurrent();
          return owner.onSettlementWanted(() => {
            if (current === captured && !closed) handler();
          });
        },
        flush: () =>
          append(async () => {
            assertCurrent();
            await owner.flush();
            assertCurrent();
          }),
        applyRemoteUpdate: (update: Uint8Array) =>
          append(async () => {
            assertCurrent();
            await owner.applyRemoteUpdate(update);
            assertCurrent();
          }),
        resyncIfNeeded: async () => {
          assertCurrent();
          await owner.resyncIfNeeded();
          assertCurrent();
        },
      };
    },
    get doc() {
      if (canonicalDoc === null) throw closedError();
      return canonicalDoc;
    },
    setTextAside,
    initialUpdate,
    ...(newNoteSchemaVersion ? { newNoteSchemaVersion } : {}),
    ...(objectId ? { objectId } : {}),
    ...(sessionVersionId ? { versionId: sessionVersionId } : {}),
    get lineageClaimId() {
      // The live generation learns a claim from its own record before this
      // operation's next line records it here.
      return current?.lineageClaimId ?? canonicalLineageClaimId;
    },
    get headSha256() {
      return current?.headSha256;
    },
    get keptEditsPath() {
      return current?.keptEditsPath;
    },
    get ownerBound() {
      return current?.ownerBound;
    },
    // Behind the edits already handed over, so the generation holds them.
    // Edits that arrive meanwhile, until the editors show the engine's state,
    // wait behind it and never reach the engine, so `late` gets them with
    // the state they build on.
    leaveLiveEditing(leave, late) {
      if (closed) return Promise.reject(closedError());
      return append(async () => {
        const generation = current;
        if (!generation?.leaveLiveEditing) {
          if (canonicalDoc === null) throw closedError();
          return leave(Y.encodeStateAsUpdate(canonicalDoc, Y.encodeStateVector(recordedDoc)));
        }
        leaving = generation;
        const outcome = await generation.leaveLiveEditing(leave).then(
          (left) => ({ left }),
          (error: unknown) => {
            if (generation.ownerBound) {
              leaving = null;
              throw error;
            }
            // Live editing can end before an answer that fails.
            return { error };
          },
        );
        if (late && canonicalDoc !== null) {
          // The replacement retires this document, so its state is read first.
          const base = Y.encodeStateAsUpdate(canonicalDoc);
          await generation.resync?.().catch(() => undefined);
          if (queuedOriginals.size > 0)
            late(
              Y.mergeUpdates([base, ...[...queuedOriginals].map((original) => original.update)]),
            );
        }
        if ("error" in outcome) throw outcome.error;
        return outcome.left;
      });
    },
    contentKind,
    get artifactAssets() {
      return current?.artifactAssets ?? [];
    },
    path: sessionPath,
    putSceneAsset(file) {
      return append(() =>
        executeWithReconnect(async (session) => {
          if (!session.putSceneAsset) throw new Error("This document cannot store images.");
          return session.putSceneAsset(file);
        }),
      );
    },
    refreshArtifactAssets() {
      return append(() =>
        executeWithReconnect(async (session) => {
          await session.resync?.();
          return session.artifactAssets ?? [];
        }),
      );
    },
    readArtifactAsset(descriptor) {
      return Promise.reject(
        new Error(
          `Artifact asset ${descriptor.id} must load through its version-bound capture session.`,
        ),
      );
    },
    applyLocalUpdate(update, onArmed, applyOptions) {
      if (closed || releases > 0) throw closedError();
      if (wouldExceedPendingLimit(update)) {
        const idempotencyKey = applyOptions?.idempotencyKey ?? createId();
        const record = newRecord(
          detachedYdocEdit(update, idempotencyKey),
          { ...structuredClone(applyOptions ?? {}), idempotencyKey },
          true,
        );
        refuseRecord(record, new Error("pending-edits-limit"));
        // Wait for already admitted calls so the replacement contains them.
        void append(async () => {
          if (!closed && canonicalDoc) announceReplacement(Y.encodeStateAsUpdate(canonicalDoc), []);
        }).catch((error) => onError(`Y.Doc recovery of ${input.path}`, error));
        return;
      }
      const submittedGeneration = localGeneration;
      const capturedUpdate = new Uint8Array(update);
      const capturedOptions = {
        ...structuredClone(applyOptions ?? {}),
        idempotencyKey: applyOptions?.idempotencyKey ?? createId(),
      };
      const original = { update: capturedUpdate, options: capturedOptions };
      queuedOriginals.add(original);
      queuedUpdateBytes += capturedUpdate.byteLength;
      checkpointEdited();
      const releaseQueued = (): void => {
        if (queuedOriginals.delete(original)) queuedUpdateBytes -= capturedUpdate.byteLength;
      };
      void journalLocalUpdate(
        () => {
          releaseQueued();
          return submittedGeneration === localGeneration ? capturedUpdate : null;
        },
        onArmed,
        capturedOptions,
        false,
      )
        .catch((error: unknown) => {
          onError(`Y.Doc local update of ${input.path}`, error);
        })
        .finally(releaseQueued);
    },
    applyDecidedLocalUpdate(decide, onArmed, applyOptions) {
      return journalLocalUpdate(decide, onArmed, applyOptions);
    },
    adoptCollectionRecord() {
      return append(() =>
        executeWithReconnect(async (session) => {
          if (!session.adoptCollectionRecord) return "declined";
          return session.adoptCollectionRecord();
        }),
      );
    },
    settleNow(settleOptions) {
      return append(async () => {
        // A change's own vacate settles on this capture chain before it
        // holds the path. That ordering prevents its settle from racing its
        // disk work. This fence backs every other caller that
        // can reach the same settle door while another operation already
        // owns the path.
        deps.settleFence(input.path);
        return await executeWithReconnect(
          async (session) => await session.settleNow(settleOptions),
        );
      });
    },
    died: () => current === null || gone(current),
    evict: (kept) =>
      appendRelease(async () => {
        // An update can reach the engine before its event reaches this process,
        // and one can arrive while the draft is written.
        if (kept && current?.lineageClaimId) await current.resync?.().catch(() => undefined);
        const unrecorded = kept !== undefined && recorded < entered;
        for (let through = recorded; unrecorded && through < entered;) {
          through = entered;
          await setTextAside();
        }
        if (unrecorded && drafts.length > 0) kept();
        // A close that ran before this one kept nothing.
        if (closed) return;
        // No revive, no settle, no release ladder. Evict whichever
        // generation still holds the lease, including a dead wrapper's
        // retained release obligation.
        const held = current ?? releaseObligation;
        if (held) await evictGeneration(held);
        releaseObligation = null;
        if (unrecorded) {
          // The next open of this path, in whichever version, would import it.
          checkpointBase = null;
          await checkpointWriter.flush(null).catch((error) => onError("Typing checkpoint", error));
        }
        let checkpointFlushed = false;
        try {
          await flushCheckpoint();
          checkpointFlushed = true;
        } catch (error) {
          // The lease is released. Keep checkpoint recovery registered for
          // the final flush without reporting a failed eviction.
          onError("Typing checkpoint", error);
        }
        closed = true;
        stopRevivingOnRelaunch();
        if (checkpointFlushed) unregisterCheckpoint();
        await checkpointWriter.idle();
        recordedDoc.destroy();
        current = null;
        deps.healthNotice.sessionCleared(deadSessionToken);
      }),
    close(closeOptions?: WorkspaceEngineYDocCloseOptions & { releaseIf?: () => boolean }) {
      const closeCheckpoint = () =>
        flushCheckpoint().then(() => {
          closed = true;
          unregisterCheckpoint();
          deps.healthNotice.sessionCleared(deadSessionToken);
        });
      if (closeOptions?.shuttingDown && checkpointBase && !sessions.hasAvailableClient())
        return closeCheckpoint();
      // No await between this check and the release that ends the session's updates.
      const assertReleasable = (): void => {
        if (closeOptions?.releaseIf?.() === false)
          throw new Error(`${input.path} changed before its release.`);
      };
      const closing = appendRelease(async () => {
        if (closed) return;
        // The quit path closes with a settle and nobody types again, so this
        // is the last chance to persist text the canonical doc has been
        // holding since the daemon died.
        if (current === null && canonicalDoc !== null && closeOptions?.settle !== false) {
          try {
            await reviveDeadSession(canonicalDoc);
          } catch (error) {
            onError(`Y.Doc close recovery of ${input.path}`, error);
          }
        }
        if (current === null) {
          assertReleasable();
          if (releaseObligation !== null) {
            await releaseGeneration(releaseObligation);
            releaseObligation = null;
          }
          closed = true;
          unregisterCheckpoint();
          recordedDoc.destroy();
          deps.healthNotice.sessionCleared(deadSessionToken);
          return;
        }
        try {
          // A session still live when the daemon died reaches its rebind
          // from HERE. At quit that rebind cannot succeed: the 3s budget
          // does not cover a daemon relaunch, and waiting it out starves the
          // store closes and the daemon stop. Nothing is dropped by giving
          // up — a live `current` means no edit has failed since the daemon
          // died, so every update is already in its journal and only the .md
          // projection is deferred to the next launch. The path that does
          // still hold unjournaled text is the dead-session revive above.
          await executeWithReconnect(
            async (session) => {
              assertReleasable();
              await session.close(closeOptions);
            },
            { retryTransportErrors: closeOptions?.shuttingDown !== true },
          );
        } catch (error) {
          // A settle failure whose RELEASE still succeeded tore the daemon
          // session down — record the teardown before rethrowing, or every
          // layer above would treat the path as still-reserved forever.
          if (error instanceof YdocReleasedWithSettleFailureError) {
            closed = true;
            unregisterCheckpoint();
            recordedDoc.destroy();
            current = null;
            deps.healthNotice.sessionCleared(deadSessionToken);
          }
          throw error;
        }
        closed = true;
        unregisterCheckpoint();
        await checkpointWriter.idle();
        recordedDoc.destroy();
        current = null;
        deps.healthNotice.sessionCleared(deadSessionToken);
      });
      if (!deps.writeTypingCheckpoint) return closing;
      // Renderer retirement can start this close before main begins shutdown.
      // The checkpoint closes it without joining the blocked reconnect chain.
      let shutdownCheckpointStarted = false;
      let onShutdown!: () => void;
      const checkpointShutdown = new Promise<void>((resolve, reject) => {
        onShutdown = () => {
          if (!checkpointBase || sessions.hasAvailableClient()) return;
          shutdownCheckpointStarted = true;
          void closeCheckpoint().then(resolve, reject);
        };
        deps.quitSignal.addEventListener("abort", onShutdown, { once: true });
        if (deps.quitSignal.aborted) onShutdown();
      });
      const ordinaryClose = closing.then(
        () => (shutdownCheckpointStarted ? checkpointShutdown : undefined),
        (error) => {
          if (shutdownCheckpointStarted) return checkpointShutdown;
          throw error;
        },
      );
      return Promise.race([ordinaryClose, checkpointShutdown]).finally(() =>
        deps.quitSignal.removeEventListener("abort", onShutdown),
      );
    },
  };
  // A rebind that runs out of retries before a killed daemon is relaunched
  // leaves the session dead, holding typing its file does not have. An edit,
  // a settle or a close revives it, but someone who stopped typing sends
  // none, so the relaunched daemon's publication revives it, and the replay
  // settles that typing. Only that typing: a session holding none waits for
  // an edit, a settle or a close, as before. Like every settle, the revival
  // asks the removal fence first.
  const stopRevivingOnRelaunch = sessions.onClientChanged(() => {
    if (closed || !sessions.hasAvailableClient()) return;
    void append(async () => {
      if (current !== null || canonicalDoc === null) return;
      if (deps.quitSignal.aborted || deps.stopped()) return;
      if (!pendingRecords().some((record) => record.edit.outcome === undefined)) return;
      deps.settleFence(input.path);
      await reviveDeadSession(canonicalDoc);
    }).catch((error: unknown) => onError(`Y.Doc revival of ${input.path}`, error));
  });
  // A refused open hands back no session to close. Only a successful open
  // can own a checkpoint and listen for quit.
  const unregisterTypingCheckpoint = registerTypingCheckpoint({
    workspaceId,
    flush: flushCheckpoint,
    pending: () => checkpointBase !== null && !checkpointTypingIsDurable(),
    identity: { checkpointId, path: input.path },
    flushSync: flushCheckpointSync,
    unresolved: () => checkpointBase !== null,
  });
  // The engine records an edit only after the saves ahead of it, and a
  // large note's save can outlast the quit budget. Typing it has not
  // recorded at quit goes to the checkpoint, which the next launch imports.
  // A record before exit retires the checkpoint as usual.
  const checkpointAtShutdown = (): void => {
    if (!closed && canonicalDoc !== null && !checkpointTypingIsDurable()) checkpointUnresolved();
  };
  deps.quitSignal.addEventListener("abort", checkpointAtShutdown, { once: true });
  const unregisterCheckpoint = (): void => {
    deps.quitSignal.removeEventListener("abort", checkpointAtShutdown);
    unregisterTypingCheckpoint();
    stopRevivingOnRelaunch();
  };
  initialized = true;
  reconnectAfterOpen?.();
  reconnectAfterOpen = undefined;
  settleAfterOpen?.();
  settleAfterOpen = undefined;
  return {
    session: restartSafeSession,
    head: openedHead,
    lineage: openedLineage,
    unsettled: openedUnsettled,
  };
}
