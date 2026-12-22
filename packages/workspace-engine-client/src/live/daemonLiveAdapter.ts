import { isRecord } from "@dohc/workspace-core/records";
import type {
  ErrorCode,
  Request,
  Response,
  Retryability,
  WireError,
  WorkspaceHandle,
} from "../protocol";

export type DaemonErrorCode = ErrorCode;

export interface DaemonRequesterClient {
  sendRequest(
    request: Request,
    signal?: AbortSignal,
    onProgress?: () => void,
    cancelSignal?: AbortSignal,
  ): Promise<Response>;
  readonly helloAck?: {
    readonly capabilities: readonly string[];
  };
  onBlob?(handler: (blob: CompletedDaemonBlob) => void): () => void;
}

export interface MinimalDaemonClient extends DaemonRequesterClient {
  close(): void;
}

export interface CompletedDaemonBlob {
  readonly requestId: number;
  readonly streamId: number;
  readonly totalBytes?: number | null;
  readonly sha256?: string | null;
  readonly bytes: Uint8Array;
}

export type DaemonRefusalDisposition = "terminal" | Exclude<Retryability, "no">;

export class DaemonClientCapabilityError extends Error {
  readonly capability: "blobs";

  constructor() {
    super('The daemon session did not negotiate the "blobs" capability.');
    this.name = "DaemonClientCapabilityError";
    this.capability = "blobs";
  }
}

export class DaemonProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonProtocolError";
  }
}

export class DaemonRefusalError extends Error {
  readonly wireCode: DaemonErrorCode;
  readonly retry: Retryability;
  readonly disposition: DaemonRefusalDisposition;
  override readonly cause: unknown;

  constructor(wireError: WireError, cause: unknown) {
    super(wireError.message);
    this.name = "DaemonRefusalError";
    this.wireCode = wireError.code;
    this.retry = wireError.retry;
    // afterReconnect is not an ordinary retry: callers must establish a new
    // session, re-open the workspace, and bind a new adapter to its new handle.
    this.disposition = wireError.retry === "no" ? "terminal" : wireError.retry;
    this.cause = cause;
  }
}

export function isDaemonReconnectError(error: unknown): boolean {
  return (
    (error instanceof DaemonRefusalError && error.disposition === "afterReconnect") ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "transport-error")
  );
}

// The daemon wire enum groups every caller-mistake refusal under
// INVALID_PARAMS, so only the MESSAGE names which refusal this is. Keep each
// discriminator at this protocol boundary so a caller cannot accidentally
// reinterpret every INVALID_PARAMS refusal as the one it handles.
function refusalMessageOf(error: unknown, code: DaemonErrorCode = "INVALID_PARAMS"): string | null {
  const wireError =
    error instanceof DaemonRefusalError
      ? { code: error.wireCode, message: error.message }
      : isRecord(error) && isRecord(error.wireError)
        ? error.wireError
        : null;
  if (wireError?.code !== code) return null;
  return typeof wireError.message === "string" ? wireError.message : null;
}

// Initial capture can temporarily refuse a History read or a workspace-backed
// open. Keep the exact discriminator at the daemon boundary while the typed
// refusal still exists; Electron does not preserve this prototype on a
// rejected invoke.
export function isWorkspaceUpdatingRefusal(error: unknown): boolean {
  const message = refusalMessageOf(error, "OVERLOADED");
  return (
    message === "History is still updating. Try again." ||
    message === "Workspace is still updating. Try again."
  );
}

// A degraded initial capture has not read the file a document open names. No
// capture wake follows, so the open does not wait; it stays read-only until
// the person opens it again.
export function isYdocFileNotReadRefusal(error: unknown): boolean {
  return (
    refusalMessageOf(error, "OVERLOADED") ===
    "dohc has not read this file yet. Open it again once dohc has read it."
  );
}

// The engine refused a request's input as its domain states it. The daemon
// keeps the domain's reason to itself and sends only this discriminator, so
// a caller reads it for a request whose only such refusal it knows.
export function isInvalidInputRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "invalid-input";
}

// Search could not build the regular expression or file filter it was given.
export function isInvalidSearchPatternRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "invalid-search-pattern";
}

export function isYdocSessionNotFoundRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "ydoc-session-not-found";
}

export function isYdocUnsettledCloseRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "ydoc-unsettled-close";
}

export function isYdocSeedFidelityRefusal(error: unknown): boolean {
  return causeChainHasRefusal(error, "INVALID_PARAMS", "ydoc-seed-fidelity-refused");
}

// The write reused an idempotency key that already recorded other content.
// The engine recorded nothing of it, and resending under that key cannot land.
export function isIdempotencyKeyReuseRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "idempotency-key-reuse-mismatch";
}

// A reopen named the object it expected at a path, and the path now holds
// another object (`ydoc-object-changed`, dohc-workspace-engine rpc/ydoc.rs).
export function isYdocObjectChangedRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "ydoc-object-changed";
}

// A live session already holds this document's lease, so the daemon refuses to
// bind a second one (`ydoc-session-busy`, dohc-workspace-engine/src/lib.rs).
//
// The lease is an RAII guard stored in the daemon's session entry
// (dohc-engine-collab/src/lease.rs), and only `ydoc.close` — which needs the
// session id — or the workspace's own eviction removes that entry. There is no
// TTL. So a caller that lost the id cannot free the document, and must not
// treat the refusal as "the engine does not have this document".
export function isYdocSessionBusyRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "ydoc-session-busy";
}

// The engine refused because the path's head moved under this caller: another
// writer — the daemon's own capture ingesting an edit made outside dohc —
// committed to the same object first. `DomainError::ConflictStaleTarget`.
export function isConflictStaleTargetRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "conflict-stale-target";
}

// The settle committed, but the artifact replace exhausted its retries
// against a handle an external program still holds
// (`MaterializeError::FileLocked`). The write job is durably pending, so the
// caller retries the settle with backoff until the handle releases — OVERLOADED
// is the wire's retry-after-backoff contract, and the message names the lock.
export function isFileLockedRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "OVERLOADED") === "file-locked";
}

// The volume gave a file the engine created sharing permissions it was
// created without, so the engine refused to write a secret or a file's own
// access there (`MaterializeError::VolumeSharesNewFiles`). Moving the
// workspace fixes it; a retry alone does not.
export function isVolumeSharesNewFilesRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "INTERNAL") === "volume-shares-new-files";
}

// The engine's Markdown reader refused the note as too dense to check.
// A note's past edits count, so asking again never clears it.
export function isDocumentTooDenseRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "INTERNAL") === "document-too-dense";
}

// The engine's own database was busy and its bounded retry budget ran out
// (`StorageError::FileLocked`, which the store documents as intact and the
// operation as retryable). Not the artifact lock above and not the user's
// file: nothing outside dohc holds anything, and there is nothing a person
// can do — dohc's writers met inside SQLite and the contention clears by
// itself. OVERLOADED carries the wire's retry-after-backoff contract, and the
// message names the busy resource so a caller cannot report it as the user's
// document being held.
export function isEngineStoreBusyRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "OVERLOADED") === "engine-store-busy";
}

// Native live operations reserve shared slots and bytes before reading state.
// A competing operation can release this capacity without any user action.
export function isLiveSettlementCapacityRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "OVERLOADED") === "live-settlement-capacity";
}

// Refusals that clear on their own: a program holding the artifact, busy
// SQLite writers, occupied live or egress capacity, pending author coverage, or
// a Markdown reader that is starting again. MEMBERSHIP of
// that class lives here, at the protocol boundary, because three layers ask
// the question — the settle ladder that re-arms, the journal write that must
// be resent, and the session that must not be quarantined for one.
export function isYdocAuthorCapacityRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "LIMIT_EXCEEDED") === "ydoc-author-capacity";
}

// The note's queue of edits for the server takes no more: the server refused
// an earlier edit, or the queue reached its limit and waits for delivery.
export function isOwnerOutboxFrozenRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "owner-outbox-frozen";
}

// The note is stopped while its content is restored (`CollabError::RestoreFenced`).
// Until the restore resumes or is cancelled, the engine refuses every ordinary
// write to it and folds no change to its file into it.
export function isRestoreFencedRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "restore-fenced";
}

export function isNoteFormatOneLiveRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "OVERLOADED") === "ydoc-note-format-one-live";
}

export function isNoteFormatOneWaitingRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "OVERLOADED") === "ydoc-note-format-one-waiting";
}

function isYdocSettlementPendingRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "OVERLOADED") === "settlement-materialization-pending";
}

// A Y.Doc open or resync stored its result, but other replies held the
// daemon's outgoing byte budget until the deadline. The state stays stored.
function isBlobEgressCapacityRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "OVERLOADED") === "blob-egress-capacity";
}

// The Markdown reader failed in a way that clears on its own, and the engine
// has retries left for this proof. The engine bounds them, then answers with a
// terminal INTERNAL refusal that no ladder retries.
function isMarkdownReaderRetryableRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "OVERLOADED") === "markdown-reader-retryable";
}

export function isTransientEngineRefusal(error: unknown): boolean {
  return (
    isFileLockedRefusal(error) ||
    isEngineStoreBusyRefusal(error) ||
    isLiveSettlementCapacityRefusal(error) ||
    isYdocAuthorCapacityRefusal(error) ||
    isYdocSettlementPendingRefusal(error) ||
    isBlobEgressCapacityRefusal(error) ||
    isMarkdownReaderRetryableRefusal(error)
  );
}

export class YdocUpdateNotRecordedError extends Error {
  constructor() {
    super("engine-store-busy: the engine recorded none of this edit, and it was dropped");
    this.name = "YdocUpdateNotRecordedError";
  }
}

// Retryability does not prove non-admission: cancellation or an internal
// failure can answer after the spawned record task commits. Only input and
// permission refusals prove that this original did not land.
export function isYdocUpdateAdmissionRefusal(error: unknown): boolean {
  if (error instanceof YdocUpdateNotRecordedError) return true;
  const wire =
    error instanceof DaemonRefusalError
      ? { code: error.wireCode, retry: error.retry }
      : wireErrorFrom(error);
  return (
    wire?.retry === "no" &&
    [
      "INVALID_PARAMS",
      "LIMIT_EXCEEDED",
      "FORBIDDEN",
      "SHARE_READ_ONLY",
      "PAYLOAD_TOO_LARGE",
      "AUTHORSHIP_MISMATCH",
    ].includes(wire.code) &&
    !isTransientEngineRefusal(error) &&
    !isDaemonReconnectError(error) &&
    !isYdocSessionNotFoundRefusal(error) &&
    !isConflictStaleTargetRefusal(error) &&
    ![
      "ydoc-lineage-stale",
      "lineage-changed",
      "lineage-write-stale",
      "lineage-epoch-changed",
      "lineage-predecessor-mismatch",
      "lineage-state-vector-mismatch",
    ].includes(refusalMessageOf(error) ?? "") &&
    !isYdocRemoteUpdatesPendingRefusal(error)
  );
}

// The store refusals the desktop names and recovers from. Each is the
// storage crate's `code()` for the variant.
const ENGINE_STORE_REFUSALS = [
  "unsupported-fingerprint",
  "foreign-database",
  "state-corrupt",
  "migration-failed",
  "migrated-by-newer-build",
] as const;
export type EngineStoreRefusal = (typeof ENGINE_STORE_REFUSALS)[number];

export function engineStoreRefusalOf(error: unknown): EngineStoreRefusal | null {
  return (
    ENGINE_STORE_REFUSALS.find((code) => causeChainHasRefusal(error, "INTERNAL", code)) ?? null
  );
}

// Remote edits drained under this session's lease while this settle was in
// flight, so the doc is behind the durable lineage and the engine refuses
// rather than materializing content this editor never saw
// (`DomainError::InvalidInput { reason: "ydoc-remote-updates-pending" }`).
//
// TRANSIENT, whatever the wire code says. The refusal reports a race — peers
// outran a settle — not a verdict on the write, and it clears as soon as this
// session resyncs and settles the merged state. INVALID_PARAMS carries
// `retry: "no"`, so a caller that reads the wire code alone classifies it as
// terminal and cancels a write that would have landed.
export function isYdocRemoteUpdatesPendingRefusal(error: unknown): boolean {
  return refusalMessageOf(error) === "ydoc-remote-updates-pending";
}

export function isMarkdownWriteHeldRefusal(error: unknown): boolean {
  return refusalMessageOf(error, "CONFLICT") === "markdown-write-held";
}

const REFUSAL_DETAIL_DELIMITER = ": ";

function refusalMessageMatchesToken(message: string | null, token: string): boolean {
  if (message === token) return true;
  const detailPrefix = `${token}${REFUSAL_DETAIL_DELIMITER}`;
  return message?.startsWith(detailPrefix) === true && message.length > detailPrefix.length;
}

// The engine's own words after a store refusal's code, or null when it gave
// none. The desktop shows them in a report, never in place of the code.
export function engineStoreRefusalDetailOf(error: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    const message = refusalMessageOf(current, "INTERNAL");
    if (message !== null) {
      const code = ENGINE_STORE_REFUSALS.find((candidate) =>
        refusalMessageMatchesToken(message, candidate),
      );
      if (code !== undefined) {
        const prefix = `${code}${REFUSAL_DETAIL_DELIMITER}`;
        return message.startsWith(prefix) ? message.slice(prefix.length) : null;
      }
    }
    seen.add(current);
    current = "cause" in current ? current.cause : null;
  }
  return null;
}

function causeChainHasRefusal(error: unknown, code: DaemonErrorCode, token: string): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    if (refusalMessageMatchesToken(refusalMessageOf(current, code), token)) {
      return true;
    }
    seen.add(current);
    current = "cause" in current ? current.cause : null;
  }
  return false;
}

// Scene seeding has committed the canonical lineage, but one or more linked
// binary files are still waiting for their durable materialization job. A
// writable file fallback would race that lineage. Retry only the engine open.
export function isYdocArtifactAssetsPendingRefusal(error: unknown): boolean {
  return causeChainHasRefusal(error, "OVERLOADED", "ydoc-artifact-assets-pending");
}

// A durable scene's linked-asset record conflicts with authoritative storage.
// Retrying cannot repair this state, but a writable disk fallback would still
// race the canonical Y.Doc. Keep the document read-only and surface recovery.
export function isYdocArtifactAssetsInvalidRefusal(error: unknown): boolean {
  return causeChainHasRefusal(error, "INTERNAL", "ydoc-artifact-assets-invalid");
}

export function isYdocOpenStorageFailureRefusal(error: unknown): boolean {
  return causeChainHasRefusal(error, "INTERNAL", "ydoc-open-storage-failed");
}

export function isYdocOpenOperationCrashedRefusal(error: unknown): boolean {
  return causeChainHasRefusal(error, "INTERNAL", "ydoc-open-operation-crashed");
}

// Every code the engine answers with. A crash report keeps only these.
const DAEMON_ERROR_CODE_SET: Record<ErrorCode, true> = {
  AUTH_FAILED: true,
  PROTOCOL_VERSION_UNSUPPORTED: true,
  MALFORMED_FRAME: true,
  LIMIT_EXCEEDED: true,
  INVALID_ENVELOPE: true,
  METHOD_NOT_FOUND: true,
  INVALID_PARAMS: true,
  DEADLINE_EXCEEDED: true,
  CANCELLED: true,
  OVERLOADED: true,
  SESSION_EXPIRED: true,
  WORKSPACE_UNAVAILABLE: true,
  CONFLICT: true,
  ORIGIN_DIVERGED: true,
  SHARE_UNAVAILABLE: true,
  KEY_ENVELOPE_MISSING: true,
  EPOCH_SUPERSEDED: true,
  IDENTITY_NOT_RECOGNIZED: true,
  FORBIDDEN: true,
  SHARE_READ_ONLY: true,
  SHARE_OPERATION_REJECTED: true,
  PAYLOAD_TOO_LARGE: true,
  QUOTA_EXCEEDED: true,
  RELAY_NO_PROGRESS: true,
  BLOB_MISSING: true,
  BLOB_REFERENCE_MISSING: true,
  BLOB_INVALID: true,
  IDENTITY_REQUIRED: true,
  STREAM_IDENTITY_MISMATCH: true,
  AUTHORSHIP_MISMATCH: true,
  UNKNOWN_CHAT_OPERATION: true,
  PRESENCE_CAPACITY: true,
  SELF_SHARE: true,
  AMBIGUOUS_SELECTOR: true,
  INVALID_CHANNEL: true,
  RELAY_METHOD_NOT_ALLOWED: true,
  RELAY_INVALID_RESPONSE: true,
  RELAY_HTTPS_REQUIRED: true,
  INTERNAL: true,
};

export const DAEMON_ERROR_CODES = Object.keys(DAEMON_ERROR_CODE_SET) as readonly ErrorCode[];

const RETRYABILITIES: readonly Retryability[] = [
  "no",
  "immediate",
  "afterBackoff",
  "afterReconnect",
];

// This intentionally duck-types EngineClientError because the package cannot
// import the desktop app. Source of truth:
// packages/workspace-engine-client/src/daemon/engineClient.ts:422-447.
function wireErrorFrom(error: unknown): WireError | null {
  return isRecord(error) ? parseWireError(error.wireError) : null;
}

// A wire error as the engine states it, or null when it isn't one.
export function parseWireError(candidate: unknown): WireError | null {
  if (!isRecord(candidate)) return null;
  if (
    typeof candidate.code !== "string" ||
    !DAEMON_ERROR_CODES.includes(candidate.code as DaemonErrorCode) ||
    typeof candidate.message !== "string" ||
    typeof candidate.retry !== "string" ||
    !RETRYABILITIES.includes(candidate.retry as Retryability)
  ) {
    return null;
  }
  return {
    code: candidate.code as DaemonErrorCode,
    message: candidate.message,
    retry: candidate.retry as Retryability,
  };
}

interface SharedRequestIdState {
  nextRequestId: number;
}

const requestIdsByClient = new WeakMap<DaemonRequesterClient, SharedRequestIdState>();

function sharedRequestIds(client: DaemonRequesterClient): SharedRequestIdState {
  const existing = requestIdsByClient.get(client);
  if (existing !== undefined) return existing;
  const created = { nextRequestId: 1 };
  requestIdsByClient.set(client, created);
  return created;
}

export class WorkspaceDaemonRequester {
  private readonly requestIds: SharedRequestIdState;

  constructor(private readonly client: DaemonRequesterClient) {
    this.requestIds = sharedRequestIds(client);
  }

  async request(
    method: string,
    params: Request["params"],
    options?: {
      workspace?: WorkspaceHandle;
      idempotencyKey?: string;
      deadlineMs?: number;
      cancelSignal?: AbortSignal;
    },
  ): Promise<Response["result"]> {
    const id = this.allocateRequestId();
    return this.send(id, method, params, options);
  }

  async requestWithBlob(
    method: string,
    params: Request["params"],
    expectsBlob: (result: Response["result"]) => boolean,
    options?: {
      workspace?: WorkspaceHandle;
      idempotencyKey?: string;
      deadlineMs?: number;
    },
  ): Promise<{
    result: Response["result"];
    blob: CompletedDaemonBlob | null;
  }> {
    const id = this.allocateRequestId();
    const blobCapabilityNegotiated = this.client.helloAck?.capabilities.includes("blobs") === true;
    let completedBlob: CompletedDaemonBlob | null = null;
    const unsubscribe = blobCapabilityNegotiated
      ? this.client.onBlob?.((blob) => {
          if (blob.requestId !== id) return;
          completedBlob = blob;
        })
      : undefined;

    try {
      const result = await this.send(id, method, params, options);
      if (!expectsBlob(result)) return { result, blob: null };
      if (!blobCapabilityNegotiated) {
        throw new DaemonClientCapabilityError();
      }
      if (unsubscribe === undefined) {
        throw new DaemonProtocolError(
          'The daemon client negotiated "blobs" without exposing completed blob delivery.',
        );
      }
      if (completedBlob === null) {
        throw new DaemonProtocolError(
          `Request ${id} returned blob metadata without a correlated completed blob.`,
        );
      }
      return { result, blob: completedBlob };
    } finally {
      unsubscribe?.();
    }
  }

  private allocateRequestId(): number {
    return this.requestIds.nextRequestId++;
  }

  private async send(
    id: number,
    method: string,
    params: Request["params"],
    options?: {
      workspace?: WorkspaceHandle;
      idempotencyKey?: string;
      deadlineMs?: number;
      cancelSignal?: AbortSignal;
    },
  ): Promise<Response["result"]> {
    let response: Response;
    try {
      response = await this.client.sendRequest(
        {
          id,
          method,
          ...(options?.workspace !== undefined ? { workspace: options.workspace } : {}),
          ...(options?.idempotencyKey !== undefined
            ? { idempotencyKey: options.idempotencyKey }
            : {}),
          ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
          params,
        },
        undefined,
        undefined,
        options?.cancelSignal,
      );
    } catch (error) {
      const refusal = wireErrorFrom(error);
      if (refusal !== null) throw new DaemonRefusalError(refusal, error);
      throw error;
    }
    if (response.id !== id) {
      throw new DaemonProtocolError(`Expected response ${id}, received ${response.id}.`);
    }
    return response.result;
  }

  closeTransport(): void {
    if (!("close" in this.client) || typeof this.client.close !== "function") {
      throw new DaemonProtocolError(
        "This daemon requester client does not expose transport close.",
      );
    }
    this.client.close();
  }
}
