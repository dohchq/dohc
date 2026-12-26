import { retryWhileEngineBusy } from "../daemon/storeBusyRetry";
import type * as Y from "yjs";
import {
  isEngineStoreBusyRefusal,
  isTransientEngineRefusal,
  isYdocUpdateAdmissionRefusal,
} from "../live/daemonLiveAdapter";
import {
  isLineageChange,
  RemoteYdocApplyError,
  YdocLiveAdapter,
  YdocOwnerDraftPendingError,
  type ApplyLocalUpdateOptions,
  type YdocResyncNeededError,
  type EngineTransport,
  type LargeSeedReading,
  type SeedClients,
  type YdocAdapterSession,
  type YdocDeliveredHead,
} from "./ydocLiveAdapter";
import type { YdocPendingEdits } from "./ydocPendingEdits";
import type {
  YdocContentKind,
  ArtifactAssetDescriptor,
  PutSceneAssetResult,
  SceneAssetFile,
  YdocSettleResult,
} from "./ydocWireContract";

const DEFAULT_SETTLE_DEBOUNCE_MS = 800;

/** When an edited document is saved to its file, from this edit until an edit names other timing. */
export interface SettleTiming {
  // Replaces the settle debounce, for remote changes too.
  delayMs?: number;
  // Only drawings need periodic saves during continuous edits.
  maxWaitMs?: number;
  // The least wait before a failed settle runs again. A settle holds the engine,
  // so between a paused note's gathered updates it would hold back the typing.
  retryFloorMs?: number;
}

// The retry ceiling for a settle refused `file-locked` (an external program
// holds the artifact's handle). The edits are journaled and the write job is
// durably pending, so retrying is the only missing piece — the delay doubles
// from the settle debounce up to this cap, which bounds how long the on-disk
// artifact stays stale after the lock releases.
const LOCKED_SETTLE_RETRY_CAP_MS = 10_000;

// After the foreground budget expires, report the refusal and retain the
// existing scheduled retry. This ceiling bounds each scheduled delay.
const STORE_BUSY_SETTLE_RETRY_CAP_MS = 1_000;

// How far this failure's retry ladder may walk out, or null for a terminal refusal.
// Every other settle failure answers no: a preimage that no longer matches, a
// target turned read-only, an ACL that denies the replace.
//
// `isTransientEngineRefusal` owns MEMBERSHIP of the retryable class, in one
// place at the protocol boundary. This owns only how long each member may be
// waited on, so a class added there cannot silently acquire a ladder here — it
// lands on the conservative ceiling instead.
function settleRetryCapMs(error: unknown): number | null {
  if (!isTransientEngineRefusal(error)) return null;
  if (isEngineStoreBusyRefusal(error)) return STORE_BUSY_SETTLE_RETRY_CAP_MS;
  return LOCKED_SETTLE_RETRY_CAP_MS;
}

// A close whose pre-close settle failed but whose daemon release SUCCEEDED.
// Callers must distinguish this from a failed release: the session and its
// lease are gone, so keeping a "still reserved" guard on the path would defer
// its capture forever while nothing holds the reservation.
export class YdocReleasedWithSettleFailureError extends Error {
  constructor(path: string, cause: unknown) {
    super(`Y.Doc session for ${path} released, but its pre-close settle failed.`, { cause });
    this.name = "YdocReleasedWithSettleFailureError";
  }
}

export interface EngineYdocProviderSessionOptions {
  allowLossySourceSha256?: string;
  transport: EngineTransport;
  // Share one adapter across every doc on a given transport so request ids stay
  // unique per session generation. When omitted a private adapter is created
  // and disposed with this session; a shared adapter is never disposed here.
  // A framed transport should additionally own id allocation as the hard
  // guarantee.
  adapter?: YdocLiveAdapter;
  workspace: string;
  versionId: string;
  path: string;
  expectedObjectId?: string;
  contentKind?: YdocContentKind;
  /** Server drafts deliver their automation declaration with the admitted frame. */
  trustedAutomationDraft?: boolean;
  // Forwarded to the adapter: false when the caller already holds the
  // document's canonical state and will replay it into this generation.
  seedAbsentLineage?: boolean;
  buildExactRichdocSeed?: (markdown: string, clients: SeedClients) => Promise<Uint8Array>;
  // Forwarded to the adapter: reads a seed past the in-band cap as a blob.
  largeSeed?: LargeSeedReading;
  // `head` comes with a resync's state and with this session's own settle.
  onRemoteUpdate: (update: Uint8Array, head?: YdocDeliveredHead) => void;
  onRemoteApplyError?: (error: RemoteYdocApplyError) => void;
  onLocalEditError?: (error: unknown) => void;
  // Forwarded to the adapter: one list of pending edits for every generation.
  pendingEdits?: YdocPendingEdits;
  onResyncNeeded?: (error: YdocResyncNeededError) => void;
  onLineageReplaced?: (doc: Y.Doc, recoveredPaths: string[], head?: YdocDeliveredHead) => void;
  onSessionError?: (error: unknown) => void;
  // Complete a durable set-aside handoff before a terminal release drops unsent state.
  preserveUnsentState?: (doc: Y.Doc) => Promise<void>;
  // A settle is going to the engine now, identified by `token`. Every
  // outcome below echoes the same token, so a caller pairs start to outcome
  // by identity. The chain belongs to one provider generation; a caller can
  // retain bookkeeping across several generations.
  onSettleStart?: (token: number) => void;
  // A settle FAILED. The debounced settle is the only path that writes the
  // user's edits to the file, so a dropped failure here is silent data loss:
  // the caller must surface it, not just retry-if-reconnectable.
  onSettleError?: (error: unknown, token: number) => void | Promise<void>;
  // Return false when artifact verification failed, so close retries settlement.
  onSettled?: (result: YdocSettleResult, token: number) => boolean | void | Promise<boolean | void>;
  settleDebounceMs?: number;
  scheduleSettle?: (fn: () => void, ms: number) => () => void;
}

export interface EngineYdocProviderSession {
  readonly nativeOwner?: {
    readonly sessionId: string;
    flush(): Promise<void>;
    applyRemoteUpdate(update: Uint8Array): Promise<void>;
    onDurableLocalChange(handler: () => void): () => void;
    onSettlementWanted(handler: () => void): () => void;
    /** Resolves once a resync the engine requested has landed, and at once if none is pending. */
    resyncIfNeeded(): Promise<void>;
  };
  readonly doc: Y.Doc;
  readonly initialUpdate: Uint8Array;
  // Injected test providers may omit these values. The daemon open response
  // supplies objectId.
  readonly objectId?: string;
  // The provider echoes the requested versionId.
  readonly versionId?: string;
  readonly lineageClaimId?: string | null;
  // Whether this device claimed the lineage from its own unclaimed history.
  readonly lineageOriginatedHere?: boolean;
  // Whether the engine holds an owner binding for this document.
  readonly ownerBound?: boolean;
  readonly contentKind: YdocContentKind;
  readonly artifactAssets?: readonly ArtifactAssetDescriptor[];
  readonly path: string;
  // Whether the ENTERED VERSION has a committed snapshot for this path.
  // "absent" plus a lineage that is also absent means the daemon bound an
  // empty doc over a path the version does not contain: either the caller is
  // creating the file (an empty artifact is on disk, not yet captured), or the
  // path is gone and binding a writable editor to it would materialize a
  // phantom file on the first keystroke. The consumer owns that decision; the
  // contract is stated on `WorkspaceEngineCapture.openYDocSession`.
  readonly head: "present" | "absent";
  readonly headSha256?: string | null;
  // Whether the daemon resumed durable CRDT state for this object. Read with
  // `head`: head-absent plus lineage-existing is a crash-orphaned draft the
  // daemon deliberately resurrects, and its CRDT rows are the only copy of
  // those edits.
  readonly lineage: "existing" | "absent";
  // The resumed lineage holds updates its workspace file may not, so the
  // consumer settles it before it reports the document saved.
  readonly unsettled: boolean;
  readonly keptEditsPath?: string | null;
  /**
   * With `head` and `lineage` both absent, the format the engine has a note start in when the
   * caller creates its file here: the format it would seed the file in once capture records it.
   */
  readonly newNoteSchemaVersion?: 1 | 2;
  // `armSettle: false` journals the update without scheduling a settle, for
  // a replay the file must not receive until the person edits again.
  applyLocalUpdate(
    update: Uint8Array,
    options?: ApplyLocalUpdateOptions & { armSettle?: boolean; settleTiming?: SettleTiming },
  ): Promise<void>;
  replayLocalUpdate?(
    update: Uint8Array,
    options?: ApplyLocalUpdateOptions & { armSettle?: boolean; settleTiming?: SettleTiming },
  ): Promise<void>;
  reestablishAcknowledgedState?(update: Uint8Array): Promise<void>;
  // Resolves once the engine's current state has landed. When the engine
  // holds another history, `onLineageReplaced` has announced it by then.
  resync?(): Promise<void>;
  // Stores an image for this Sketch. The caller adds it to the Sketch after.
  putSceneAsset?(file: SceneAssetFile): Promise<PutSceneAssetResult>;
  // Runs `leave` between this document's edits, given the edits the engine
  // has not acknowledged. Once it succeeds, `onLineageReplaced` announces the
  // engine's state in place of this document. A caller that queues edits
  // in front of this session can hand those that arrived while `leave` ran,
  // which no longer reach the engine, to `late`.
  leaveLiveEditing?<T>(
    leave: (unsent: Uint8Array) => Promise<T>,
    late?: (edits: Uint8Array) => void,
  ): Promise<T>;
  adoptCollectionRecord?: YdocAdapterSession["adoptCollectionRecord"];
  settleNow(options?: {
    summary?: string;
    ifNeeded?: boolean;
    allowLossySourceSha256?: string;
  }): Promise<YdocSettleResult | undefined>;
  // `settle: false` alone does not promise the file will be left alone: a
  // release the daemon refuses as unsettled escalates to a settling close, so
  // pending edits survive a transient failure. A caller that must never
  // materialize this path has to say so with `settleOnRefusal: false`, which
  // turns that escalation off and surfaces the refusal instead.
  close(options?: { settle?: boolean; summary?: string; settleOnRefusal?: boolean }): Promise<void>;
  // End the session while writing nothing and discarding nothing: the daemon
  // drops the session and its lease and leaves the durable lineage alone, so
  // the next open resurrects this document's edits. The exit for a session
  // that may not settle (the artifact is not this session's to write) and
  // cannot prune (no artifact holds its CRDT's bytes), which would otherwise
  // hold its lease until the daemon restarts.
  evict(): Promise<void>;
}

export async function openEngineYdocProviderSession(
  options: EngineYdocProviderSessionOptions,
): Promise<EngineYdocProviderSession> {
  const ownsAdapter = options.adapter === undefined;
  const adapter = options.adapter ?? new YdocLiveAdapter(options.transport);
  let session: YdocAdapterSession;
  try {
    session = await adapter.openSession({
      ...(options.allowLossySourceSha256
        ? { allowLossySourceSha256: options.allowLossySourceSha256 }
        : {}),
      workspace: options.workspace,
      versionId: options.versionId,
      path: options.path,
      ...(options.expectedObjectId ? { expectedObjectId: options.expectedObjectId } : {}),
      ...(options.contentKind ? { contentKind: options.contentKind } : {}),
      ...(options.seedAbsentLineage !== undefined
        ? { seedAbsentLineage: options.seedAbsentLineage }
        : {}),
      ...(options.largeSeed ? { largeSeed: options.largeSeed } : {}),
      ...(options.buildExactRichdocSeed
        ? { buildExactRichdocSeed: options.buildExactRichdocSeed }
        : {}),
      ...(options.pendingEdits ? { pendingEdits: options.pendingEdits } : {}),
    });
  } catch (error) {
    if (ownsAdapter) adapter.dispose();
    throw error;
  }

  const settleDebounceMs = options.settleDebounceMs ?? DEFAULT_SETTLE_DEBOUNCE_MS;
  const scheduleSettle =
    options.scheduleSettle ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    });

  const settleRetryController = new AbortController();
  let closed = false;
  let closeComplete = false;
  let journalChain: Promise<void> = Promise.resolve();
  let settleChain: Promise<void> = Promise.resolve();
  let cancelSettle: (() => void) | null = null;
  let localEditError: unknown = null;
  // Count every Y.Doc update, including deletion-only edits and resyncs.
  // A state vector alone does not cover deletions. Replacements and pending
  // resyncs also withdraw proof, even when their bytes have not arrived yet.
  let documentRevision = 0;
  // An unseeded session with no head has no durable state to settle.
  // Updates and resyncs below withdraw this no-work proof.
  let settledRevision = session.head === "absent" && session.lineage === "absent" ? 0 : -1;
  let observedDoc = session.doc;
  const noteDocumentChange = (): void => {
    documentRevision += 1;
  };
  observedDoc.on("update", noteDocumentChange);
  const canSkipSettle = (): boolean =>
    session.head === "absent" &&
    session.lineage === "absent" &&
    settledRevision === documentRevision &&
    !session.missingLocalState &&
    session.lineageClaimId === null;

  function notifyError(callback: ((error: unknown) => void) | undefined, error: unknown): void {
    if (error instanceof YdocOwnerDraftPendingError) return;
    try {
      callback?.(error);
    } catch {
      // Provider error callbacks are observer boundaries and cannot be allowed
      // to re-enter Yjs or the transport dispatcher.
    }
  }

  // Monotonic per-session settle identity. Never reused, so a token can only
  // ever name the one settle that minted it.
  let settleTokens = 0;

  function notifySettleStart(token: number): void {
    try {
      options.onSettleStart?.(token);
    } catch {
      // Observer boundary, like notifyError.
    }
  }

  async function notifySettleError(error: unknown, token: number): Promise<void> {
    try {
      await options.onSettleError?.(error, token);
    } catch {
      // Observer boundary: a status hook must never re-enter the transport.
    }
  }

  function rememberLocalEditError(error: unknown): void {
    if (localEditError === null && !isYdocUpdateAdmissionRefusal(error)) localEditError = error;
    notifyError(options.onLocalEditError, error);
  }

  async function runSettle(
    summary?: string,
    retrySignal = settleRetryController.signal,
    allowLossySourceSha256?: string,
  ): Promise<YdocSettleResult> {
    // Each outcome names its settle, including a failure before the native write.
    const token = ++settleTokens;
    unsettledSince = null;
    notifySettleStart(token);
    // Register recovery before awaiting it so teardown waits for the whole write.
    const operation = settleChain.then(async () => {
      try {
        settledRevision = -1;
        await journalChain;
        await retryWhileEngineBusy(async () => {
          await session.resyncIfNeeded();
          await session.resendMissingState();
        }, retrySignal);
        if (localEditError !== null) throw localEditError;
        const revision = documentRevision;
        const result = await retryWhileEngineBusy(
          () =>
            session.settle({
              ...(summary !== undefined ? { summary } : {}),
              ...(allowLossySourceSha256 ? { allowLossySourceSha256 } : {}),
            }),
          retrySignal,
        );
        // Artifact verification must finish before close can reuse this settle.
        const verified = await options.onSettled?.(result, token);
        if (result.materialized && verified !== false && revision === documentRevision) {
          settledRevision = revision;
        }
        // Any settle that reached disk resets the retry ladder.
        transientRetryMs = null;
        return result;
      } catch (error) {
        await notifySettleError(error, token);
        throw error;
      }
    });
    settleChain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  let transientRetryMs: number | null = null;
  let settleDue = 0;
  let namedTiming: SettleTiming = {};
  let unsettledSince: number | null = null;

  function armSettleTimer(ms: number): void {
    settleDue = performance.now() + ms;
    cancelSettle = scheduleSettle(() => {
      cancelSettle = null;
      void runSettle().catch((error: unknown) => {
        notifyError(options.onSessionError, error);
        scheduleTransientSettleRetry(error);
      });
    }, ms);
  }

  function scheduleTransientSettleRetry(error: unknown): void {
    const capMs = settleRetryCapMs(error);
    if (closed || capMs === null) return;
    // The cap belongs to this failure, so a ladder that walked out behind a
    // file lock cannot make the next busy-database wait ten seconds.
    const delay = Math.max(
      Math.min(transientRetryMs ?? settleDebounceMs, capMs),
      namedTiming.retryFloorMs ?? 0,
    );
    // An edit during the failed save may already have scheduled a later write.
    if (cancelSettle && settleDue <= performance.now() + delay) {
      transientRetryMs ??= settleDebounceMs;
      return;
    }
    cancelSettle?.();
    transientRetryMs = Math.min(delay * 2, capMs);
    armSettleTimer(delay);
  }

  function requestSettle(): void {
    const now = performance.now();
    const { maxWaitMs } = namedTiming;
    unsettledSince = maxWaitMs === undefined ? null : (unsettledSince ?? now);
    // A failed save is already late, so edits after it keep the short wait.
    const retrying = transientRetryMs !== null;
    const delay = retrying
      ? Math.max(settleDebounceMs, namedTiming.retryFloorMs ?? 0)
      : (namedTiming.delayMs ?? settleDebounceMs);
    // Continued drawing must not keep moving a retry away. Paused notes still
    // need a quiet period after each edit before the engine can retry.
    if (retrying && cancelSettle && !namedTiming.retryFloorMs && settleDue <= now + delay) return;
    cancelSettle?.();
    armSettleTimer(
      maxWaitMs === undefined || unsettledSince === null
        ? delay
        : Math.min(delay, Math.max(0, unsettledSince + maxWaitMs - now)),
    );
  }

  function trackLocalOperation(
    operation: Promise<unknown>,
    armSettle: boolean,
    timing: SettleTiming = {},
  ): Promise<void> {
    // The caller receives its refusal while the chain keeps later writes usable.
    const journaled = journalChain.then(() => operation).then(() => undefined);
    journalChain = journaled.catch((error: unknown) => {
      // A refused history hands over to the winner, where later edits record.
      if (isTransientEngineRefusal(error) || isLineageChange(error)) return;
      rememberLocalEditError(error);
      if (!isYdocUpdateAdmissionRefusal(error)) throw error;
    });
    void journalChain.catch(() => undefined);
    if (armSettle) {
      namedTiming = timing;
      requestSettle();
    }
    return journaled;
  }

  const unsubscribeRemote = session.onRemoteUpdate((update, head) => {
    if (closed) return;
    options.onRemoteUpdate(update, head);
    // A head with no change is nothing to save.
    if (update.byteLength > 2) requestSettle();
  });
  const unsubscribeRemoteError = session.onRemoteApplyError((error) => {
    noteDocumentChange();
    options.onRemoteApplyError?.(error);
  });
  const unsubscribeResync = session.onResyncNeeded((error) => {
    noteDocumentChange();
    options.onResyncNeeded?.(error);
  });
  const unsubscribeReplacement = session.onLineageReplaced((replacement, recoveredPaths, head) => {
    observedDoc.off("update", noteDocumentChange);
    observedDoc = replacement;
    observedDoc.on("update", noteDocumentChange);
    noteDocumentChange();
    options.onLineageReplaced?.(replacement, recoveredPaths, head);
  });
  const unsubscribeSessionError = session.onSessionError((error) => {
    noteDocumentChange();
    notifyError(options.onSessionError, error);
    scheduleTransientSettleRetry(error);
  });
  const unsubscribeOwnerDraft = session.onOwnerDraftChanged(() => {
    noteDocumentChange();
    if (!closed) requestSettle();
  });
  if (session.ownerDraft) requestSettle();

  async function preserveMissingState(error: unknown): Promise<void> {
    if (!session.missingLocalState) return;
    if (isTransientEngineRefusal(error)) throw error;
    await options.preserveUnsentState?.(session.doc);
  }

  async function beginTeardown(): Promise<boolean> {
    if (closeComplete) return true;
    closed = true;
    settleRetryController.abort();
    cancelSettle?.();
    cancelSettle = null;
    unsubscribeRemote();
    unsubscribeRemoteError();
    unsubscribeResync();
    unsubscribeReplacement();
    unsubscribeSessionError();
    unsubscribeOwnerDraft();
    await journalChain.catch(() => undefined);
    await settleChain.catch(() => undefined);
    return false;
  }

  return {
    nativeOwner: {
      get sessionId() {
        return session.sessionId;
      },
      onDurableLocalChange: (handler) => session.onDurableLocalChange(handler),
      onSettlementWanted: (handler) => session.onSettlementWanted(handler),
      async flush() {
        if (closed) throw new Error("Owner session is closed.");
        await journalChain;
        await session.resendMissingState();
        if (localEditError !== null) throw localEditError;
      },
      async applyRemoteUpdate(update) {
        if (closed) throw new Error("Owner session is closed.");
        // Native application already committed. Event sequence tracking stays
        // with the daemon event lane; duplicate CRDT delivery is idempotent.
        session.receiveRemoteUpdate(update);
      },
      async resyncIfNeeded() {
        if (closed) throw new Error("Owner session is closed.");
        await session.resyncIfNeeded();
      },
    },
    get doc() {
      return session.doc;
    },
    initialUpdate: session.initialUpdate,
    objectId: session.objectId,
    versionId: options.versionId,
    get lineageClaimId() {
      return session.lineageClaimId;
    },
    get lineageOriginatedHere() {
      return session.lineageOriginatedHere;
    },
    get ownerBound() {
      return session.ownerDraft !== undefined;
    },
    contentKind: session.contentKind,
    get artifactAssets() {
      return session.artifactAssets;
    },
    path: session.path,
    head: session.head,
    get headSha256() {
      return session.headSha256;
    },
    lineage: session.lineage,
    unsettled: session.unsettled,
    keptEditsPath: session.keptEditsPath,
    newNoteSchemaVersion: session.newNoteSchemaVersion,

    applyLocalUpdate(update, applyOptions) {
      if (closed) {
        if (closeComplete)
          return Promise.reject(new Error(`Y.Doc provider session for ${options.path} is closed.`));
        // Never the close's own refusal: it would read as the engine refusing this edit.
        return Promise.reject(
          localEditError ??
            new Error(
              `Y.Doc provider session for ${options.path} is closing and has not released its daemon session.`,
            ),
        );
      }
      const { armSettle = true, settleTiming, ...recordOptions } = applyOptions ?? {};
      let operation: Promise<unknown>;
      try {
        operation = session.applyLocalUpdate(update, {
          ...recordOptions,
          ...(options.trustedAutomationDraft ? { trustedAutomationDraft: true } : {}),
        });
      } catch (error) {
        if (!isLineageChange(error)) rememberLocalEditError(error);
        throw error;
      }
      return trackLocalOperation(operation, armSettle, settleTiming);
    },

    async replayLocalUpdate(update, applyOptions) {
      if (closed) throw new Error(`Y.Doc provider session for ${options.path} is closing.`);
      const { armSettle = false, settleTiming, ...recordOptions } = applyOptions ?? {};
      return trackLocalOperation(
        session.replayLocalUpdate(update, {
          ...recordOptions,
          ...(options.trustedAutomationDraft ? { trustedAutomationDraft: true } : {}),
        }),
        armSettle,
        settleTiming,
      );
    },

    async reestablishAcknowledgedState(update) {
      await journalChain;
      await session.reestablishAcknowledgedState(update);
    },

    async putSceneAsset(file) {
      if (closed) throw new Error(`Y.Doc provider session for ${options.path} is closing.`);
      return retryWhileEngineBusy(() => session.putSceneAsset(file), new AbortController().signal);
    },

    async resync() {
      if (closed) throw new Error(`Y.Doc provider session for ${options.path} is closing.`);
      await session.resync();
    },

    leaveLiveEditing(leave) {
      if (closed)
        return Promise.reject(new Error(`Y.Doc provider session for ${options.path} is closing.`));
      return session.leaveLiveEditing(leave);
    },

    async adoptCollectionRecord(options) {
      await journalChain;
      const status = await session.adoptCollectionRecord(options);
      // The engine already settled the ID. Only a live editor needs delivery
      // and a matching save notification.
      if (status === "settled" && !options?.beforeEviction) await runSettle();
      return status;
    },

    async settleNow(settleOptions) {
      if (!settleOptions?.allowLossySourceSha256 && settleOptions?.ifNeeded && canSkipSettle())
        return;
      cancelSettle?.();
      cancelSettle = null;
      const operation = runSettle(
        settleOptions?.summary,
        undefined,
        settleOptions?.allowLossySourceSha256,
      );
      // The caller gets the rejection; the retry is armed here too, because
      // an explicit flush that hit the lock leaves the same durably pending
      // write as a debounced one.
      operation.catch((error: unknown) => {
        scheduleTransientSettleRetry(error);
      });
      return operation;
    },

    async close(closeOptions) {
      if (await beginTeardown()) return;
      const closeRetryController = new AbortController();
      let preCloseError: unknown;
      // Reuse verification only after pending resyncs land. Replicated
      // release still settles engine-only changes; local-only release keeps
      // the engine's coverage guard and refusal/escalation below.
      if (
        closeOptions?.settle !== false &&
        session.ownerDraft === undefined &&
        localEditError === null
      ) {
        try {
          await session.resyncIfNeeded();
          if (!canSkipSettle()) {
            if (settledRevision !== documentRevision || session.missingLocalState) {
              await runSettle(
                closeOptions?.summary ?? "session close",
                closeRetryController.signal,
              );
            } else if (session.lineageClaimId !== null) {
              // Replicated lineage can contain owner frames whose notice has
              // not arrived. Settle it without repeating artifact verification,
              // then release separately so terminal refusals still release.
              const token = ++settleTokens;
              try {
                const result = await retryWhileEngineBusy(
                  () => session.settle({ summary: closeOptions?.summary ?? "session close" }),
                  closeRetryController.signal,
                );
                if (!result.materialized) {
                  throw new Error(
                    "dohc could not write the file (blocked target). The write is pending a retry.",
                  );
                }
              } catch (error) {
                // Reuse has no success callback. Give failures an observable token.
                notifySettleStart(token);
                await notifySettleError(error, token);
                throw error;
              }
            }
          }
        } catch (error) {
          preCloseError = error;
        }
      }
      // Hand over anything the engine is still missing, whatever `settle`
      // says. `settle: false` declines the ARTIFACT; it does not decline the
      // user's text, and a caller that skips the settle above (a version
      // switch, a rename, the vacate before a delete) would otherwise release
      // a session holding the only copy of it.
      if (preCloseError === undefined) {
        try {
          await session.resendMissingState();
        } catch (error) {
          preCloseError = error;
        }
      }
      await preserveMissingState(preCloseError);
      try {
        await session.close({ settle: false });
      } catch (error) {
        // The escalation preserves pending edits through a transient
        // failure, and it is right for every ordinary teardown. It is
        // wrong for a caller releasing a session it is about to declare
        // absent: the daemon refuses the release precisely because the
        // lineage holds content, and settling it writes the file that
        // caller is about to say does not exist. `settleOnRefusal: false`
        // hands the refusal back instead, and the daemon keeps the session
        // (ydoc_close_inner reinserts it), so the caller still has a live
        // session to decide about.
        if (closeOptions?.settleOnRefusal === false || session.ownerDraft) throw error;
        // Escalate to a settling close after a transient failure so
        // pending edits are preserved.
        await session.close({ settle: true });
      }
      if (ownsAdapter) adapter.dispose();
      observedDoc.off("update", noteDocumentChange);
      closeComplete = true;
      if (preCloseError !== undefined) {
        throw new YdocReleasedWithSettleFailureError(options.path, preCloseError);
      }
    },

    async evict() {
      if (await beginTeardown()) return;
      // No settle: an evict declines the ARTIFACT. It does not decline the
      // user's text, and the durable lineage is the only place that text
      // survives the teardown — so hand over anything the engine is still
      // missing, exactly as a close does. A transient refusal is what leaves
      // a debt here, and `resendMissingState` is a no-op when none is owed.
      let resendError: unknown;
      try {
        await session.resendMissingState();
      } catch (error) {
        resendError = error;
      }
      await preserveMissingState(resendError);
      await session.evict();
      if (ownsAdapter) adapter.dispose();
      observedDoc.off("update", noteDocumentChange);
      closeComplete = true;
    },
  };
}
