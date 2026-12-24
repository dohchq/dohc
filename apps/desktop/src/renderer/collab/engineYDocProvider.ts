import { registerYDocDelivery, type EditedFile } from "../pendingYDocDeliveries";
import type { SharedDocumentOpenState } from "../../ipc/sharedDocumentOpenState";

import * as Y from "yjs";
import { EXCALIDRAW_SCENE_ROOTS } from "@dohc/workspace-contracts/live-documents";
import type { ArtifactAssetDescriptor, SceneAssetFile } from "@dohc/workspace-engine-client";
import type { AddEngineYDocImageResult } from "../../ipc/bridgeContract";
import { sameArtifactAssetDescriptor } from "../excalidrawAssets";
import {
  YDOC_PENDING_MAX_BYTES,
  YDOC_PENDING_MAX_RECORDS,
} from "@dohc/workspace-engine-client/ydoc-limits";
import { ENGINE_YDOC_UPDATE_MAX_BYTES } from "../../ipc/channels";

// Applied to the mirror doc for every update that originated in the engine
// (initial state, forwarded remote deltas). The local-edit observer ignores it.
export const ENGINE_SOURCED_ORIGIN: unique symbol = Symbol("dohc.engineSourcedUpdate");

/**
 * The file head an update's state was read with. `committed` marks the head
 * of this session's own save. A head with no `sha256` installs state whose
 * head is unknown.
 */
export interface EngineYDocHead {
  sha256?: string | null;
  committed?: true;
}

/**
 * This session's newest save: the head it wrote, and `pairedInstalls` when its
 * receipt arrived. Later installs leave it as it is.
 */
export interface EngineYDocSaveReceipt {
  sha256: string | null;
  pairedInstalls: number;
}

export interface EngineYDocDelivery {
  update: Uint8Array;
  head?: EngineYDocHead;
}

const WITNESS_KEYS = [
  "dohcMarkdownSource",
  "dohcMarkdownSourceSha256",
  "dohcMarkdownSourceProjectionSha256",
] as const;

// The saved source a document records, which the lossy-note check reads with its head.
function sourceWitness(doc: Y.Doc): unknown[] {
  const meta = doc.getMap("meta");
  return WITNESS_KEYS.map((key) => meta.get(key));
}

function sameWitness(left: unknown[], right: unknown[]): boolean {
  return left.every((value, index) => value === right[index]);
}

// One name for one concept, shared by the transport's open answer and the
// binding it produces (and re-exported from useEngineDoc.ts) — three inline
// copies of the same shape could drift silently if a third operation joins
// delete/move.
export type EngineRemovalInProgress = {
  operation: "delete" | "move";
  message: string;
};

export interface EngineYDocTransport {
  // Declare format-owned top-level roots before the initial engine update is
  // applied. This prevents Yjs from inferring an incompatible shared type.
  initializeDoc?(doc: Y.Doc): void;
  // Open the engine session in main. An unqualified available:false means the
  // caller may use the plain local editor. The refusal fields below are named
  // no-downgrade outcomes: the caller must not expose a writable plain editor.
  open(): Promise<{
    available: boolean;
    headSha256?: string | null;
    initialUpdate?: Uint8Array;
    objectId?: string;
    versionId?: string;
    artifactAssets?: readonly ArtifactAssetDescriptor[];
    lineageGeneration?: number;
    keptEditsPath?: string;
    notInVersion?: boolean;
    // Main could no longer resolve the live file at the path the renderer read.
    documentUnavailable?: boolean;
    captureHeld?: boolean;
    outsideWriteWaiting?: boolean;
    liveHostUnavailable?: boolean;
    sharedWaiting?: SharedDocumentOpenState;
    // A session for this document may still be the engine's —
    // This available:false must not fall back to the plain editor.
    engineMayHoldDocument?: boolean;
    engineRefusedOpen?: { detail: string; message?: string };
    // The canonical drawing has image records that conflict with storage.
    // This terminal state stays read-only and must not offer a retry.
    artifactAssetsInvalid?: boolean;
    // A destructive operation owns this path for an interval. Falling back to
    // the plain editor would let its autosave race that operation.
    removalInProgress?: EngineRemovalInProgress;
  }>;
  readArtifactAsset?(descriptor: ArtifactAssetDescriptor): Promise<{
    descriptor: ArtifactAssetDescriptor;
    bytes: Uint8Array;
  }>;
  // Store an image's bytes before the document names it.
  addImage?(file: SceneAssetFile): Promise<AddEngineYDocImageResult>;
  // Reserve the save sequence synchronously when a local edit occurs. The
  // provider can delay transport without letting an older settle report the
  // pending edit as saved. null refuses the write before it enters a batch.
  stageLocalUpdate(): number | null;
  // Ship a local editor batch to main, where it is journaled via recordUpdate.
  // sequence is the newest staged edit covered by the merged update.
  // Resolution acknowledges that main accepted the batch. A refusal main
  // returns as data must surface as EngineYDocDeliveryRefusedError — the one
  // permanent delivery failure — while a transport fault rejects with its own
  // error and is retried at the head of the queue. It may resolve with how
  // long to gather later edits before the next batch.
  applyLocalUpdate(
    update: Uint8Array,
    sequence: number,
    lineageGeneration: number,
    requestId: string,
  ): void | Promise<number | undefined | void>;
  // Subscribe to remote CRDT deltas main forwards (a co-editor's edit routed
  // through the engine), with the head their state was read with when main
  // has one. Returns an unsubscribe function.
  onRemoteUpdate(
    listener: (update: Uint8Array, lineageGeneration: number, head?: EngineYDocHead) => void,
  ): () => void;
  // A divergent relay base replaced this session's lineage. The payload is a
  // full state, not a delta: merging it into the old Y.Doc would preserve the
  // losing root and corrupt the winner.
  onLineageReplacement(
    listener: (input: {
      update: Uint8Array;
      recoveredPaths: string[];
      artifactAssets: readonly ArtifactAssetDescriptor[];
      head?: EngineYDocHead;
      lineageGeneration: number;
    }) => void | Promise<void>,
  ): () => void;
  acknowledgeLineageReplacement(lineageGeneration: number): Promise<EngineYDocDelivery[]>;
  adoptOwner?(lineageGeneration: number): Promise<void>;
  onOwnerHandoff?(listener: (lineageGeneration: number) => void): () => void;
  // Settle + close the engine session in main (releases the reservation).
  close(): Promise<void>;
}

export interface EngineYDocBatchScheduler {
  schedule(callback: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export class EngineYDocUpdateTooLargeError extends Error {
  readonly code = "engine-ydoc-update-too-large";
  readonly constraint = "ENGINE_YDOC_UPDATE_MAX_BYTES";

  constructor(
    readonly observedBytes: number,
    readonly limitBytes: number = ENGINE_YDOC_UPDATE_MAX_BYTES,
  ) {
    super(
      `dohc could not save this edit. The update is ${observedBytes} bytes, over the ${limitBytes}-byte limit. Copy the set-aside edit below.`,
    );
    this.name = "EngineYDocUpdateTooLargeError";
  }
}

export class EngineYDocDeliveryRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`dohc could not apply this edit: ${reason}.`);
    this.name = "EngineYDocDeliveryRefusedError";
  }
}

export class EngineYDocPendingLimitError extends Error {
  constructor(
    readonly observedBytes: number,
    readonly observedRecords: number,
  ) {
    super(
      "dohc could not save this edit while earlier edits are still saving. " +
        "Copy the set-aside edit below.",
    );
    this.name = "EngineYDocPendingLimitError";
  }
}

function isPermanentDeliveryError(error: unknown): boolean {
  return (
    error instanceof EngineYDocUpdateTooLargeError ||
    error instanceof EngineYDocDeliveryRefusedError
  );
}

interface EngineYDocBindOptions {
  // The file these edits belong to, so main can have them sent before it moves the file.
  target?: EditedFile;
  // A permanent delivery failure (an oversized update, or a refusal main
  // returned as data). The mirror's edits can no longer reach the engine, so
  // the full canonical state is handed over before anything destroys it. The
  // queue halts until a lineage replacement installs a writable winner.
  onDeliveryFailure?: (snapshot: Uint8Array, error: unknown, source: Y.Doc) => void | Promise<void>;
  // Main can report a later update as saved while earlier edits still sit in
  // the batch queue or an unacknowledged delivery. Keep the owner informed
  // until every accepted local update has been acknowledged.
  onDeliveryPendingChange?: (pending: boolean) => void;
  checkpointForExit?: () => Promise<void>;
  hasUnresolvedCheckpoint?: () => boolean;
  // Starts before delivery and recovery await the replacement acknowledgement.
  onDocumentReplacementStarted?: () => void;
  // Runs after the losing mirror stops shipping updates and before main
  // accepts the winner generation. The desktop uses this boundary to persist
  // state that existed only in the losing renderer mirror.
  onDocumentReplacing?: (retired: Y.Doc, recoveredPaths: string[]) => void | Promise<void>;
  // Runs right before main is told to accept the winner. Throwing keeps the
  // retired mirror, as a failed onDocumentReplacing does: the retired mirror
  // can take an edit while onDocumentReplacing settles.
  beforeReplacementAcknowledged?: () => void | Promise<void>;
  // The retired mirror stays frozen and the winner waits. `retry` runs the
  // same replacement again; it does nothing once that replacement, or a newer
  // one, has installed.
  onLineageReplacementFailure?: (
    error: unknown,
    retired: Y.Doc,
    retry: () => Promise<void>,
  ) => void;
}

// Text ships on the next turn. Drawing updates share a 32 ms batching window.
const SCENE_UPDATE_FLUSH_DELAY_MS = 32;
// Local IPC normally answers in one turn. A quarter-second retry avoids a hot
// loop during an outage while recovering a brief renderer/main handoff quickly.
const LOCAL_UPDATE_RETRY_MS = 250;
export const DELIVERY_STALL_ATTEMPTS = 120;

export class EngineYDocDeliveryStalledError extends Error {
  constructor(cause: unknown) {
    super(
      `dohc could not save this edit after ${DELIVERY_STALL_ATTEMPTS} tries over ${(DELIVERY_STALL_ATTEMPTS * LOCAL_UPDATE_RETRY_MS) / 1000} seconds. Copy the set-aside edit below.`,
      { cause },
    );
    this.name = "EngineYDocDeliveryStalledError";
  }
}

const timeoutBatchScheduler: EngineYDocBatchScheduler = {
  schedule(callback, delayMs) {
    return globalThis.setTimeout(callback, delayMs);
  },
  cancel(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface EngineYDocBinding {
  // The file head the doc's state was installed with, changed in the same
  // task as the state. Undefined while a source main sent without its head
  // waits for one.
  readonly headSha256?: string | null;
  readonly lastSave: EngineYDocSaveReceipt | null;
  // Counts the file's states main installed other than this session's own
  // saves: each state with a file head other than the newest save's, and
  // each replacement. A read of the head that save wrote is that save. A null
  // head names no file state, so it is not counted.
  readonly pairedInstalls: number;
  // A delivery changed the head of the current doc, its newest save, or its
  // count of installs. A replacement doc brings its head with
  // onDocumentReplaced instead.
  onHeadChanged(listener: () => void): () => void;
  // The mirror Y.Doc the editor binds to, or null when the doc is not
  // engine-backed (available:false) — the caller stays on the local autosave
  // editor.
  readonly doc: Y.Doc | null;
  readonly available: boolean;
  readonly objectId: string | null;
  readonly versionId: string | null;
  // The path is not in the version this workspace is on. The caller must stop
  // editing the document, not downgrade it to the writable plain editor.
  readonly notInVersion: boolean;
  // Main could no longer resolve the live file at the path the renderer read.
  readonly documentUnavailable: boolean;
  readonly captureHeld?: boolean;
  readonly outsideWriteWaiting?: boolean;
  readonly liveHostUnavailable: boolean;
  readonly sharedWaiting: SharedDocumentOpenState | null;
  // A session for this document may still be the engine's. The
  // caller keeps the document read-only with the reason stated and a retry
  // offered — the same no-downgrade rule as notInVersion.
  readonly engineMayHoldDocument: boolean;
  readonly engineRefusedOpen: { detail: string; message?: string } | null;
  readonly artifactAssetsInvalid: boolean;
  // A delete or move owns the path for an interval. The caller keeps the
  // document read-only and offers a fresh open after the interval ends.
  readonly removalInProgress: EngineRemovalInProgress | null;
  readonly artifactAssets: readonly ArtifactAssetDescriptor[];
  readonly keptEditsPath: string | null;
  readArtifactAsset(descriptor: ArtifactAssetDescriptor): Promise<{
    descriptor: ArtifactAssetDescriptor;
    bytes: Uint8Array;
  }>;
  // Store an image's bytes. The caller adds the image to the document after.
  addImage(file: SceneAssetFile): Promise<AddEngineYDocImageResult>;
  onDocumentReplaced(listener: (doc: Y.Doc, recoveredPaths: string[]) => void): () => void;
  // Force every accepted local edit through the transport and wait for main's
  // acknowledgement. Path mutations use this barrier before main settles and
  // closes the old-path session.
  flushPendingLocalUpdates(): Promise<void>;
  adoptOwner(): Promise<void>;
  // Tear down: stop shipping edits, unsubscribe, close the engine session, and
  // destroy the mirror doc. Idempotent. If main has not acknowledged an edit,
  // teardown waits and keeps the session open. It completes after recovery.
  destroy(): Promise<void>;
}

// Bind a mirror Y.Doc to an engine session over `transport`. On success the
// returned binding's `doc` is ready for the Collaboration extension.
export async function bindEngineYDoc(
  transport: EngineYDocTransport,
  batchScheduler: EngineYDocBatchScheduler = timeoutBatchScheduler,
  options: EngineYDocBindOptions = {},
): Promise<EngineYDocBinding> {
  type LineageReplacement = {
    update: Uint8Array;
    recoveredPaths: string[];
    artifactAssets: readonly ArtifactAssetDescriptor[];
    head?: EngineYDocHead;
    lineageGeneration: number;
  };
  const replacementsBeforeOpen: LineageReplacement[] = [];
  let acceptReplacement: ((input: LineageReplacement) => Promise<void>) | null = null;
  // Main can announce a winner after it creates the session but before the
  // open invoke resolves in the renderer. Subscribe first so that event is
  // held until the initial mirror and generation are installed.
  const unsubscribeReplacement = transport.onLineageReplacement((input) => {
    if (acceptReplacement === null) {
      replacementsBeforeOpen.push(input);
      return;
    }
    return acceptReplacement(input);
  });
  let opened: Awaited<ReturnType<EngineYDocTransport["open"]>>;
  try {
    opened = await transport.open();
  } catch (error) {
    unsubscribeReplacement();
    throw error;
  }
  if (!opened.available || !opened.initialUpdate) {
    unsubscribeReplacement();
    return {
      doc: null,
      available: false,
      objectId: null,
      versionId: null,
      notInVersion: opened.notInVersion === true,
      documentUnavailable: opened.documentUnavailable === true,
      captureHeld: opened.captureHeld === true,
      outsideWriteWaiting: opened.outsideWriteWaiting === true,
      liveHostUnavailable: opened.liveHostUnavailable === true,
      sharedWaiting: opened.sharedWaiting ?? null,
      engineMayHoldDocument: opened.engineMayHoldDocument === true,
      engineRefusedOpen: opened.engineRefusedOpen ?? null,
      artifactAssetsInvalid: opened.artifactAssetsInvalid === true,
      removalInProgress: opened.removalInProgress ?? null,
      artifactAssets: [],
      keptEditsPath: null,
      lastSave: null,
      pairedInstalls: 0,
      onHeadChanged() {
        return () => undefined;
      },
      readArtifactAsset(descriptor) {
        return Promise.reject(
          new Error(`Artifact asset ${descriptor.id} cannot load without a live document session.`),
        );
      },
      addImage() {
        return Promise.resolve({ status: "unavailable" as const });
      },
      onDocumentReplaced() {
        return () => undefined;
      },
      flushPendingLocalUpdates() {
        return Promise.resolve();
      },
      adoptOwner() {
        return Promise.reject(new Error("Owner session is unavailable."));
      },
      async destroy() {
        // Best-effort close even on the unavailable path: main may have taken a
        // reservation before deciding not to serve (it should not, but never
        // leak one).
        await transport.close().catch(() => undefined);
      },
    };
  }

  if (
    typeof opened.lineageGeneration !== "number" ||
    !Number.isSafeInteger(opened.lineageGeneration) ||
    opened.lineageGeneration < 1
  ) {
    unsubscribeReplacement();
    throw new Error("The engine Y.Doc open result has no valid lineage generation.");
  }
  let lineageGeneration = opened.lineageGeneration;
  let doc = new Y.Doc();
  transport.initializeDoc?.(doc);
  // Seed the mirror to the engine's current state before binding, under the
  // engine origin so the observer we attach next does not ship it back.
  Y.applyUpdate(doc, opened.initialUpdate, ENGINE_SOURCED_ORIGIN);

  let destroyed = false;
  let destroyPromise: Promise<void> | null = null;
  let scheduledFlush: unknown | null = null;
  let pendingLocalUpdates: Array<{
    update: Uint8Array;
    sequence: number;
  }> = [];
  let sendChain = Promise.resolve();
  let batchDelayMs = 0;
  let unacknowledgedBatches = 0;
  let retainedBytes = 0;
  let retainedRecords = 0;
  let deliveryPending = false;
  let localUpdatesRefused = false;
  let replacementInProgress = false;
  let ownerHandoff: Promise<void> | null = null;
  let ownerHandoffActive = false;
  let destroyRequested = false;
  let recoveryError: unknown = null;

  const setDeliveryPending = (pending: boolean): void => {
    if (deliveryPending === pending) return;
    deliveryPending = pending;
    options.onDeliveryPendingChange?.(pending);
  };

  const finishDeliveryIfSafe = (): void => {
    if (pendingLocalUpdates.length === 0 && unacknowledgedBatches === 0) {
      setDeliveryPending(false);
    }
  };

  const discardPendingUpdates = (): void => {
    for (const { update } of pendingLocalUpdates) {
      retainedBytes -= update.byteLength;
      retainedRecords -= 1;
    }
    pendingLocalUpdates = [];
  };

  const refuseLocalUpdates = (error: unknown): void => {
    if (localUpdatesRefused) return;
    localUpdatesRefused = true;
    if (scheduledFlush !== null) {
      batchScheduler.cancel(scheduledFlush);
      scheduledFlush = null;
    }
    discardPendingUpdates();
    const refusedDoc = doc;
    try {
      // The full state, not the failed delta: it also covers every edit made
      // while the failed delivery was in flight, and it survives the mirror's
      // destruction.
      const handed = options.onDeliveryFailure?.(
        Y.encodeStateAsUpdate(refusedDoc),
        error,
        refusedDoc,
      );
      void Promise.resolve(handed)
        .catch((captureError: unknown) => {
          recoveryError = captureError;
        })
        .finally(() => finishDeliveryIfSafe());
    } catch (captureError) {
      // Observer boundary: recovery reporting must not wedge teardown — but a
      // failed recovery is the loss of the last copy, so destroy rethrows it.
      recoveryError = captureError;
      finishDeliveryIfSafe();
    }
  };

  const applyLocalUpdateUntilAcknowledged = async (
    batch: {
      update: Uint8Array;
      sequence: number;
      requestId: string;
    },
    batchGeneration: number,
  ): Promise<void> => {
    try {
      await deliverBatchUntilAcknowledged(batch, batchGeneration);
    } finally {
      retainedBytes -= batch.update.byteLength;
      retainedRecords -= 1;
      unacknowledgedBatches -= 1;
      finishDeliveryIfSafe();
    }
  };

  const deliverBatchUntilAcknowledged = async (
    batch: {
      update: Uint8Array;
      sequence: number;
      requestId: string;
    },
    batchGeneration: number,
  ): Promise<void> => {
    if (localUpdatesRefused) return;
    if (batch.update.byteLength > ENGINE_YDOC_UPDATE_MAX_BYTES) {
      refuseLocalUpdates(new EngineYDocUpdateTooLargeError(batch.update.byteLength));
      return;
    }
    for (let attempt = 1; ; attempt += 1) {
      if (localUpdatesRefused) return;
      if (replacementInProgress || batchGeneration !== lineageGeneration) return;
      try {
        const delay = await transport.applyLocalUpdate(
          new Uint8Array(batch.update),
          batch.sequence,
          batchGeneration,
          batch.requestId,
        );
        batchDelayMs = typeof delay === "number" ? delay : 0;
        return;
      } catch (error) {
        if (isPermanentDeliveryError(error)) {
          refuseLocalUpdates(error);
          return;
        }
        if (destroyRequested) {
          // Teardown must not spin on an unavailable transport. The canonical
          // mirror is preserved instead, and close may then proceed.
          refuseLocalUpdates(error);
          return;
        }
        // An abandoned batch must not sleep first: a replacement is waiting
        // for this chain to drain before it preserves and acknowledges.
        if (replacementInProgress || batchGeneration !== lineageGeneration) {
          return;
        }
        if (attempt >= DELIVERY_STALL_ATTEMPTS) {
          refuseLocalUpdates(new EngineYDocDeliveryStalledError(error));
          return;
        }
        // Yjs increments a client's clock across updates. A later delta can
        // therefore depend on structs in this one, so the head of the queue
        // must stay put until main acknowledges it. Retrying the same update
        // is safe because Yjs updates are idempotent.
        await new Promise<void>((resolve) => {
          batchScheduler.schedule(resolve, LOCAL_UPDATE_RETRY_MS);
        });
      }
    }
  };

  const flushPendingLocalUpdates = (): Promise<void> => {
    if (ownerHandoffActive) {
      return ownerHandoff!.then(flushPendingLocalUpdates, flushPendingLocalUpdates);
    }
    return flushStagedUpdates();
  };

  let drainRevision = 0;
  let drainedRevision = 0;
  const unregisterDelivery = registerYDocDelivery({
    ...(options.target && { target: options.target }),
    refused: () => localUpdatesRefused,
    pending: () =>
      deliveryPending ||
      (options.hasUnresolvedCheckpoint?.() === true && drainedRevision !== drainRevision),
    flush: async () => {
      const revision = drainRevision;
      await flushPendingLocalUpdates();
      if (options.hasUnresolvedCheckpoint?.() === true) await options.checkpointForExit?.();
      drainedRevision = revision;
    },
  });

  const flushStagedUpdates = (): Promise<void> => {
    if (scheduledFlush !== null) {
      batchScheduler.cancel(scheduledFlush);
      scheduledFlush = null;
    }
    if (pendingLocalUpdates.length === 0) {
      return sendChain;
    }
    const updates = pendingLocalUpdates;
    pendingLocalUpdates = [];
    // These edits belong to the same renderer owner. Assign an immutable
    // delivery identity only after merging; retries retain its bytes and id.
    const batch = {
      update:
        updates.length === 1
          ? updates[0]!.update
          : Y.mergeUpdates(updates.map(({ update }) => update)),
      sequence: updates.at(-1)!.sequence,
      requestId: crypto.randomUUID(),
    };
    retainedBytes +=
      batch.update.byteLength - updates.reduce((total, { update }) => total + update.byteLength, 0);
    retainedRecords += 1 - updates.length;
    const batchGeneration = lineageGeneration;
    // Preserve batch order even when the transport is asynchronous. A failed
    // head stays ahead of every later batch until main acknowledges it. The
    // chain remains pending during retries, so teardown cannot settle and
    // close a session that still has renderer-only edits.
    unacknowledgedBatches += 1;
    sendChain = sendChain.then(() => applyLocalUpdateUntilAcknowledged(batch, batchGeneration));
    return sendChain;
  };

  const scheduleLocalUpdateFlush = (): void => {
    if (scheduledFlush !== null || ownerHandoffActive) return;
    scheduledFlush = batchScheduler.schedule(
      () => {
        scheduledFlush = null;
        void flushPendingLocalUpdates();
      },
      Math.max(
        batchDelayMs,
        doc.share.has(EXCALIDRAW_SCENE_ROOTS.revisions) ? SCENE_UPDATE_FLUSH_DELAY_MS : 0,
      ),
    );
  };

  // Retain each original editor update before scheduling transport. An
  // editor edit carries a non-ENGINE origin; an engine-sourced apply carries
  // ENGINE_SOURCED_ORIGIN and is skipped (no echo back to main).
  const onUpdate = (update: Uint8Array, origin: unknown): void => {
    if (destroyed) return;
    if (origin === ENGINE_SOURCED_ORIGIN) return;
    drainRevision += 1;
    if (localUpdatesRefused) return;
    const nextBytes = retainedBytes + update.byteLength;
    const nextRecords = retainedRecords + 1;
    if (nextBytes > YDOC_PENDING_MAX_BYTES || nextRecords > YDOC_PENDING_MAX_RECORDS) {
      refuseLocalUpdates(new EngineYDocPendingLimitError(nextBytes, nextRecords));
      return;
    }
    const sequence = transport.stageLocalUpdate();
    if (sequence === null) return;
    setDeliveryPending(true);
    retainedBytes = nextBytes;
    retainedRecords = nextRecords;
    pendingLocalUpdates.push({ update: new Uint8Array(update), sequence });
    scheduleLocalUpdateFlush();
  };
  doc.on("update", onUpdate);

  let head: string | null | undefined = opened.headSha256;
  let pairedInstalls = 0;
  let lastSave: EngineYDocSaveReceipt | null = null;
  const headListeners = new Set<() => void>();
  // Applies an engine update and returns the head its state now pairs with:
  // the one it came with, else the current one unless it changed the source.
  // It records a save's receipt, and counts a state with a head other than
  // the newest save's.
  const install = (
    target: Y.Doc,
    current: typeof head,
    delivery: EngineYDocDelivery,
  ): typeof head => {
    const before = sourceWitness(target);
    Y.applyUpdate(target, delivery.update, ENGINE_SOURCED_ORIGIN);
    if (delivery.head === undefined)
      return sameWitness(before, sourceWitness(target)) ? current : undefined;
    const { sha256, committed } = delivery.head;
    // State whose head is unknown waits for the read that pairs one with it.
    if (sha256 === undefined) return undefined;
    if (committed) lastSave = { sha256, pairedInstalls };
    // A null head names no file state to count. The check, and Edit anyway's
    // recorded source, judge the state's own source instead.
    else if (sha256 !== null && sha256 !== lastSave?.sha256) pairedInstalls += 1;
    return sha256;
  };

  // Apply forwarded remote deltas under the engine origin so they render live
  // in the editor but are never shipped back to main.
  const unsubscribe = transport.onRemoteUpdate((update, updateGeneration, updateHead) => {
    if (destroyed) return;
    if (updateGeneration !== lineageGeneration) return;
    const saveBefore = lastSave;
    const installsBefore = pairedInstalls;
    const next = install(doc, head, { update, ...(updateHead ? { head: updateHead } : {}) });
    // A head that changes nothing wakes no one: a shared note's every update
    // carries one.
    if (next === head && lastSave === saveBefore && pairedInstalls === installsBefore) return;
    head = next;
    for (const listener of headListeners) listener();
  });

  const replacementListeners = new Set<(replacement: Y.Doc, recoveredPaths: string[]) => void>();
  const retiredDocs = new Set<Y.Doc>();
  let replacementHandoff: Promise<void> | null = null;
  let artifactAssets = opened.artifactAssets ?? [];
  // An image added since the open, here or on another device, belongs to this
  // document's recovery as much as one it opened with.
  const noteAsset = (asset: ArtifactAssetDescriptor, generation: number): void => {
    if (generation !== lineageGeneration) return;
    if (artifactAssets.some((known) => sameArtifactAssetDescriptor(known, asset))) return;
    artifactAssets = [...artifactAssets.filter((known) => known.id !== asset.id), asset];
  };
  // A newer replacement wins over an older one still waiting to install.
  let newestReplacement = lineageGeneration;
  const queueReplacement = (input: LineageReplacement): Promise<void> => {
    newestReplacement = Math.max(newestReplacement, input.lineageGeneration);
    const replace = async (): Promise<void> => {
      if (
        destroyed ||
        input.lineageGeneration <= lineageGeneration ||
        input.lineageGeneration < newestReplacement
      ) {
        return;
      }
      const replacement = new Y.Doc();
      transport.initializeDoc?.(replacement);
      Y.applyUpdate(replacement, input.update, ENGINE_SOURCED_ORIGIN);
      const retired = doc;
      // First close the only path that can ship a losing transaction to main.
      // It stays closed for the whole acknowledgement handoff.
      retired.off("update", onUpdate);
      replacementInProgress = true;
      options.onDocumentReplacementStarted?.();
      if (scheduledFlush !== null) {
        batchScheduler.cancel(scheduledFlush);
        scheduledFlush = null;
      }
      discardPendingUpdates();
      // Wait out any delivery already in flight before preserving and
      // acknowledging: the winner must not install while the loser's last
      // batch is still being answered. In-queue batches abandon themselves
      // the moment their retry loop observes the replacement.
      if (unacknowledgedBatches > 0) {
        await sendChain.catch(() => undefined);
      }
      let bufferedUpdates: EngineYDocDelivery[];
      try {
        if (options.onDocumentReplacing) {
          await options.onDocumentReplacing(retired, input.recoveredPaths);
        }
        const checked = options.beforeReplacementAcknowledged?.();
        if (checked) await checked;
        bufferedUpdates = await transport.acknowledgeLineageReplacement(input.lineageGeneration);
      } catch (error) {
        replacement.destroy();
        if (!destroyed) {
          options.onLineageReplacementFailure?.(error, retired, () => queueReplacement(input));
        }
        throw error;
      }
      if (destroyed) {
        replacement.destroy();
        return;
      }
      // The replacement's head comes with it. Without one, the head stays
      // unknown until main reads the pair again.
      let replacementHead: typeof head = input.head?.sha256;
      pairedInstalls += 1;
      for (const delivery of bufferedUpdates) {
        replacementHead = install(replacement, replacementHead, delivery);
      }
      replacement.on("update", onUpdate);
      retiredDocs.add(retired);
      doc = replacement;
      head = replacementHead;
      lineageGeneration = input.lineageGeneration;
      artifactAssets = input.artifactAssets;
      localUpdatesRefused = false;
      replacementInProgress = false;
      finishDeliveryIfSafe();
      for (const listener of replacementListeners) {
        listener(replacement, input.recoveredPaths);
      }
    };
    // A failed handoff does not skip a newer one queued behind it.
    const handoff = replacementHandoff ? replacementHandoff.then(replace, replace) : replace();
    replacementHandoff = handoff;
    void handoff.catch((error: unknown) => {
      // Stay frozen on a failed handoff. Reattaching the losing observer would
      // make the editor look writable while main correctly refuses its
      // generation, recreating the silent-loss window this protocol closes.
      console.error("[desktop] engine Y.Doc lineage handoff failed:", error);
    });
    const clearHandoff = (): void => {
      if (replacementHandoff === handoff) replacementHandoff = null;
    };
    void handoff.then(clearHandoff, clearHandoff);
    return handoff;
  };
  acceptReplacement = queueReplacement;
  for (const replacement of replacementsBeforeOpen.splice(0)) {
    void queueReplacement(replacement);
  }

  const binding: EngineYDocBinding = {
    get doc() {
      return doc;
    },
    available: true,
    get headSha256() {
      return head;
    },
    get lastSave() {
      return lastSave;
    },
    get pairedInstalls() {
      return pairedInstalls;
    },
    onHeadChanged(listener) {
      headListeners.add(listener);
      return () => headListeners.delete(listener);
    },
    objectId: opened.objectId ?? null,
    versionId: opened.versionId ?? null,
    notInVersion: false,
    documentUnavailable: false,
    liveHostUnavailable: false,
    sharedWaiting: null,
    engineMayHoldDocument: false,
    engineRefusedOpen: null,
    artifactAssetsInvalid: false,
    removalInProgress: null,
    get artifactAssets() {
      return artifactAssets;
    },
    keptEditsPath: opened.keptEditsPath ?? null,
    readArtifactAsset(descriptor) {
      if (!transport.readArtifactAsset) {
        return Promise.reject(new Error("This document transport cannot load artifact assets."));
      }
      const generation = lineageGeneration;
      return transport.readArtifactAsset(descriptor).then((loaded) => {
        noteAsset(loaded.descriptor, generation);
        return loaded;
      });
    },
    async addImage(file) {
      const generation = lineageGeneration;
      if (!transport.addImage || destroyed || replacementInProgress || localUpdatesRefused) {
        return { status: "unavailable" };
      }
      const added = await transport.addImage(file);
      if (added.status === "stored") noteAsset(added.asset, generation);
      return added;
    },
    onDocumentReplaced(listener) {
      replacementListeners.add(listener);
      return () => replacementListeners.delete(listener);
    },
    flushPendingLocalUpdates,
    adoptOwner() {
      if (ownerHandoff) return ownerHandoff;
      if (
        !transport.adoptOwner ||
        destroyed ||
        destroyRequested ||
        replacementInProgress ||
        localUpdatesRefused
      )
        return Promise.reject(new Error("Owner handoff is unavailable."));
      const capturedDoc = doc,
        generation = lineageGeneration;
      ownerHandoffActive = true;
      const drain = flushStagedUpdates();
      ownerHandoff = (async () => {
        try {
          await drain;
          if (
            destroyed ||
            destroyRequested ||
            replacementInProgress ||
            generation !== lineageGeneration ||
            capturedDoc !== doc ||
            localUpdatesRefused
          )
            throw new Error("Owner handoff session changed.");
          await transport.adoptOwner!(generation);
          if (
            destroyed ||
            replacementInProgress ||
            generation !== lineageGeneration ||
            capturedDoc !== doc
          )
            throw new Error("Owner handoff session changed.");
        } finally {
          ownerHandoffActive = false;
          ownerHandoff = null;
          if (!destroyed && !replacementInProgress && !localUpdatesRefused)
            await flushStagedUpdates();
        }
      })();
      return ownerHandoff;
    },
    destroy() {
      if (destroyPromise !== null) return destroyPromise;
      destroyed = true;
      doc.off("update", onUpdate);
      unsubscribe();
      headListeners.clear();
      unsubscribeOwnerHandoff();
      // A close settles the engine state. Flush and await every accepted local
      // edit before close so teardown cannot settle behind the mirror. If the
      // transport stays unavailable, this promise stays pending by design.
      // Main's sender-destroyed cleanup owns a renderer-process exit. A
      // PERMANENT refusal resolves the chain instead: the canonical state was
      // already handed to onDeliveryFailure, so close may proceed.
      destroyRequested = true;
      destroyPromise = (async () => {
        if (replacementHandoff) {
          await Promise.allSettled([replacementHandoff]);
        }
        await flushPendingLocalUpdates();
        await transport.close().catch(() => undefined);
        unsubscribeReplacement();
        unregisterDelivery();
        doc.destroy();
        for (const retired of retiredDocs) retired.destroy();
        retiredDocs.clear();
        // A failed recovery is the loss of the mirror's last copy — it must
        // not vanish into a resolved teardown.
        if (recoveryError !== null) throw recoveryError;
      })();
      return destroyPromise;
    },
  };
  const unsubscribeOwnerHandoff =
    transport.onOwnerHandoff?.((generation) => {
      if (generation !== lineageGeneration) return;
      void binding
        .adoptOwner()
        .catch((error) => console.error("[desktop] owner handoff failed:", error));
    }) ?? (() => undefined);
  return binding;
}
