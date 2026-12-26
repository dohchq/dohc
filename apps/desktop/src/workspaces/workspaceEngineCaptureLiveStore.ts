import type {
  HeldNoteChangeInput,
  HeldNoteChangeResult,
  OutsideChangeTakeResult,
} from "@dohc/workspace-engine-client";
import type { HistoryCursor, HistoryMomentMetadata } from "@dohc/workspace-engine-client";
import {
  isCaptureRecoveryOrigin,
  VersionedTextStoreError,
  type VersionedTextStoreErrorCode,
} from "@dohc/workspace-contracts/engine";
import type {
  ActorNeutralWriteMetadata,
  FileObjectRecord,
  MomentAuthor,
  MomentWriteAuthor,
  MomentMetadata,
  SecretFileMoment,
  SecretFileStore,
  TextFileSnapshot,
  VersionRecord,
  VersionedTextConflictRecord,
  VersionedTextFileState,
  VersionedTextMoment,
  VersionedTextMomentSummary,
  VersionedTextStore,
} from "@dohc/workspace-contracts/engine";
import {
  DaemonRefusalError,
  VersionedLiveAdapter,
  WorkspaceDaemonRequester,
  type AgentAuthor,
  type WriteAuthor,
  type ConflictFileState,
  type ConflictRecord,
  type MomentRecord,
  type SecretMomentRecord,
  type VersionedComparisonRecord,
  type VersionedTextListEntry,
  type VersionedTextReadValue,
  type KeptCopy,
  type CaptureMoveFileResult,
  type KeptCopySaveResult,
  type RetainedCopiesDeleteResult,
  type RetainedCopiesListResult,
  type RetainedCopy,
  type WatcherStatusResult,
} from "@dohc/workspace-engine-client";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ShareUnconfirmedChanges, ShareViewSelector } from "./shareViewInfo";
import { visibleSharePath } from "@dohc/security-contract/share-selector";
import {
  EngineWorkspaceSessions,
  type AttachedEngineWorkspace,
  type EngineWorkspaceBinding,
  type ShareMountEngineWorkspace,
} from "@dohc/workspace-engine-client/daemon";

// Match the desktop relay pull's 30-second request deadline.
const FLUSH_SETTLE_BUDGET_MS = 30_000;
const FLUSH_SETTLE_ATTEMPTS = 50;
const FLUSH_SETTLE_POLL_MS = 20;

/** Capture was still working when its settle budget ran out. */
export class EngineCaptureNotSettledError extends Error {
  /** `subject` is the workspace, or the item in it that was asked for. */
  constructor(subject: string) {
    super(`Engine capture for ${subject} did not settle.`);
    this.name = "EngineCaptureNotSettledError";
  }
}

const ShareDeliveryStatus = z.object({ state: z.enum(["accepted", "pending", "refused"]) });

// Every `VersionedTextStoreErrorCode`. The engine writes its domain code
// verbatim into the wire MESSAGE (`map_runtime`,
// crates/dohc-workspace-engine/src/lib.rs), so recognising a refusal is a set
// lookup, not a rename table.
export const VERSIONED_TEXT_STORE_ERROR_CODES = [
  "conflict-not-found",
  "conflict-stale-target",
  "duplicate-id",
  "file-too-large",
  "file-not-found",
  "object-identity-mismatch",
  "fork-base-not-found",
  "history-behind-disk",
  "history-behind-disk-held",
  "history-behind-disk-conflict",
  "history-behind-disk-missing",
  "history-behind-disk-too-big",
  "history-behind-disk-untracked",
  "history-behind-disk-refused",
  "invalid-input",
  "invalid-metadata",
  "invalid-path",
  "invalid-root",
  "invalid-version",
  "invalid-version-name",
  "invalid-workspace",
  "payload-too-large",
  "persist-failed",
  "state-corrupt",
  "target-path-exists",
  "write-precondition-failed",
  "version-name-conflict",
  "version-not-found",
  "workspace-mismatch",
] as const satisfies readonly VersionedTextStoreErrorCode[];

// A new domain code must be listed above, or this stops compiling.
type AssertNever<T extends never> = T;
type _AllDomainCodesRepresented = AssertNever<
  Exclude<VersionedTextStoreErrorCode, (typeof VERSIONED_TEXT_STORE_ERROR_CODES)[number]>
>;

const DOMAIN_ERROR_CODES: ReadonlySet<string> = new Set(VERSIONED_TEXT_STORE_ERROR_CODES);

/**
 * Present a daemon refusal as the domain error this store's contract promises.
 *
 * The in-process store raised `VersionedTextStoreError` with a domain code. The
 * daemon reports the same failure as a `DaemonRefusalError` whose message is
 * that same code, so a caller keying on `error.code` — the obvious way to write
 * "that name is already taken" — matched nothing here.
 *
 * A refusal the domain has no code for is rethrown untouched. Collapsing it
 * into a generic code would lose exactly the information this translation
 * exists to keep.
 */
function domainErrorFrom(error: unknown): VersionedTextStoreError | null {
  if (!(error instanceof DaemonRefusalError)) return null;
  // A measured size refusal is the one whose message is not its code: the
  // engine sends the constraint, the limit and the observed usage as a
  // sentence, so the WIRE code names this refusal and the numbers survive as
  // the message.
  const code = error.wireCode === "PAYLOAD_TOO_LARGE" ? "payload-too-large" : error.message;
  if (!DOMAIN_ERROR_CODES.has(code)) return null;
  const translated = new VersionedTextStoreError(
    code as VersionedTextStoreErrorCode,
    error.message,
  );
  // The wire code and retryability stay reachable; translation adds a domain
  // code, it does not replace the refusal.
  translated.cause = error;
  return translated;
}

export interface CaptureTextFileMetadata {
  path: string;
  objectId: string;
  contentKind: "text" | "binary";
  byteLength: number | null;
  sha256: string | null;
  updatedAtMs: number;
  latestMomentId: string;
  // Is this path owned by the Y.Doc editor? Reconciliation must not retire a
  // Y.Doc-owned record for being un-ownable content: a settled Y.Doc is
  // bounded by nothing, while ordinary captured text is capped.
  hasYdocMarker: boolean;
}

export type CaptureVersionedTextStore = VersionedTextStore & {
  orderFileSteps?: VersionedLiveAdapter["orderFileSteps"];
  readHistoryOperation: VersionedLiveAdapter["readHistoryOperation"];
  readHistoryPage: VersionedLiveAdapter["readHistoryPage"];
  resolveFiles: VersionedLiveAdapter["resolveFiles"];
  linkEdges: VersionedLiveAdapter["linkEdges"];
  incomingLinks: VersionedLiveAdapter["incomingLinks"];
  resolveLinks: VersionedLiveAdapter["resolveLinks"];
  listUnconfirmedSharePaths(input: {
    workspaceId: string;
    shareId: string;
    grantedSelector: ShareViewSelector;
  }): Promise<ShareUnconfirmedChanges>;
  // Preflight the author of the following rename or delete.
  checkMove(input: {
    workspaceId: string;
    versionId: string;
    path: string;
    author?: MomentWriteAuthor;
    change?: "movePage" | "moveFolder" | "delete";
  }): Promise<void>;
  listPendingCollectionAdoptions?: VersionedLiveAdapter["listPendingCollectionAdoptions"];
  listTextFileMetadata(input: {
    workspaceId: string;
    versionId: string;
    under?: string;
  }): Promise<CaptureTextFileMetadata[]>;
  listHistoryPage(input: {
    workspaceId: string;
    versionId?: string;
    objectId?: string;
    pathPrefix?: string;
    limit?: number;
    cursor?: HistoryCursor;
  }): Promise<{
    activeVersion: VersionRecord;
    moments: VersionedTextMomentSummary[];
    protectedMoments: SecretFileMoment[];
    versionMarkers: VersionRecord[];
    startCursor: HistoryCursor;
    nextCursor: HistoryCursor | null;
    latestMomentOrder: number;
  }>;
  // Syncs every engine write so far, so a power cut can't undo it.
  makeWritesDurable(): Promise<void>;
  // `signal` replaces the store's own cancel for this flush.
  flushCapture?(options?: { signal?: AbortSignal }): Promise<void>;
  reconcileCapture?(): Promise<void>;
  // Restart capture that stopped, then flush until it settles.
  retryCapture?(): Promise<void>;
  watcherStatus?(): Promise<WatcherStatusResult>;
  // Files dohc moved aside while saving because another program changed
  // them meanwhile, and the step that moves one to a visible copy.
  listKeptCopies(): Promise<{ keptCopies: KeptCopy[]; more: boolean }>;
  saveKeptCopy(id: number): Promise<KeptCopySaveResult>;
  // Old versions of files kept on a drive that cannot tell dohc whether a
  // program still has one open, and the step that deletes listed ones.
  heldNoteChange(input: HeldNoteChangeInput): Promise<HeldNoteChangeResult>;
  // Takes an owner live note's outside save into the note when its text was dohc's last write.
  takeOutsideChange?(path: string): Promise<OutsideChangeTakeResult>;
  listRetainedCopies(): Promise<RetainedCopiesListResult>;
  deleteRetainedCopies(copies: readonly RetainedCopy[]): Promise<RetainedCopiesDeleteResult>;
  setCaptureAuthor?(author: Extract<MomentWriteAuthor, { kind: "agent" }> | null): Promise<void>;
  // Capture records nothing from hold to release, or until the hold's lease
  // runs out unrenewed or the workspace closes.
  holdCapture?(input?: { operationId?: string }): Promise<{ holdId: string; leaseMs: number }>;
  renewCapture?(holdId: string): Promise<boolean>;
  releaseCapture?(holdId: string): Promise<boolean>;
  // One rename that refuses to replace, of a visible regular file, under a hold.
  duplicateFileUnderHold?: VersionedLiveAdapter["duplicateFileUnderHold"];
  moveFileUnderHold?(input: {
    holdId: string;
    fromPath: string;
    toPath: string;
  }): Promise<CaptureMoveFileResult>;
  replaceFile?: VersionedLiveAdapter["replaceFile"];
  materializeHeads: VersionedLiveAdapter["materializeHeads"];
  readBinaryFileUpTo: VersionedLiveAdapter["readBinaryFileUpTo"];
  largeFiles: VersionedLiveAdapter["largeFiles"];
  trackLargeFile: VersionedLiveAdapter["trackLargeFile"];
};

export interface CaptureLiveStores {
  store: CaptureVersionedTextStore;
  secretStore: SecretFileStore;
}

function metadataFromOrigin(
  origin: string,
  supplied?: ActorNeutralWriteMetadata,
): ActorNeutralWriteMetadata {
  return {
    origin: publicOrigin(origin),
    ...(supplied?.summary !== undefined ? { summary: supplied.summary } : {}),
    ...(supplied?.correlationId !== undefined ? { correlationId: supplied.correlationId } : {}),
  };
}

function publicOrigin(origin: string): ActorNeutralWriteMetadata["origin"] {
  switch (origin) {
    case "api":
    case "local-file":
    case "restore":
    case "sync":
    case "unknown":
      return origin;
    case "capture":
      return "local-file";
    default:
      return "unknown";
  }
}

// A moment keeps the live settle's "ydoc" origin, which History shows as a
// live edit. Snapshot, conflict, and secret metadata share the write type,
// so they keep the write origins above.
function momentMetadataFromOrigin(
  origin: string,
  supplied?: ActorNeutralWriteMetadata,
): MomentMetadata {
  const metadata = metadataFromOrigin(origin, supplied);
  return origin === "ydoc" || isCaptureRecoveryOrigin(origin) ? { ...metadata, origin } : metadata;
}

function snapshotFromWire(
  value: VersionedTextReadValue,
  metadata?: ActorNeutralWriteMetadata,
): TextFileSnapshot {
  if (value.contentKind === "text" && value.text === null) {
    throw new Error(`Engine text body for ${value.path} exceeds the RPC in-band limit.`);
  }
  return {
    objectId: value.objectId,
    versionId: value.versionId,
    path: value.path,
    contentKind: value.contentKind,
    sha256: value.sha256,
    byteLength: value.byteLength,
    text: value.text ?? "",
    updatedAtMs: value.updatedAtMs,
    latestMomentId: value.latestMomentId,
    metadata: metadataFromOrigin(value.metadataOrigin, {
      origin: publicOrigin(value.metadataOrigin),
      ...(value.metadataSummary != null ? { summary: value.metadataSummary } : {}),
      ...(value.metadataCorrelationId != null
        ? { correlationId: value.metadataCorrelationId }
        : {}),
      ...metadata,
    }),
  };
}

function authorsFromWire(authors: MomentRecord["authors"]): MomentAuthor[] | undefined {
  return authors === null ? undefined : authors.map(authorFromWire);
}

function authorFromWire(author: NonNullable<MomentRecord["authors"]>[number]): MomentAuthor {
  if ("corrupt" in author) {
    throw new VersionedTextStoreError(
      "state-corrupt",
      "Engine moment contains corrupt author provenance.",
    );
  }
  if (author.kind === "unattributed") return { kind: "unattributed" };
  if (author.kind === "human" && "humanName" in author) {
    return {
      kind: "human",
      humanId: author.humanId,
      humanName: author.humanName,
      ...(author.relayConfirmed === true ? { relayConfirmed: true } : {}),
    };
  }
  if (author.kind === "human") {
    return {
      kind: "human",
      humanId: author.humanId,
      ...(author.relayConfirmed === true ? { relayConfirmed: true } : {}),
      ...(author.onBehalfOf !== undefined ? { onBehalfOf: author.onBehalfOf } : {}),
    };
  }
  if (author.kind === "public")
    return { kind: "public", principalId: author.principalId, grantId: author.grantId };
  if (author.kind === "named") {
    return {
      kind: "named",
      userId: author.userId,
      grantId: author.grantId,
      grantGeneration: author.grantGeneration,
    };
  }
  if (author.kind === "link") {
    if ("publicPrincipalId" in author) {
      return { kind: "link", publicPrincipalId: author.publicPrincipalId, label: author.label };
    }
    return {
      kind: "link",
      grantId: author.grantId,
      grantGeneration: author.grantGeneration,
      principalId: author.principalId,
    };
  }
  if (author.kind === "automation") {
    return {
      kind: "automation",
      automationId: author.automationId,
      ...(author.onBehalfOf !== undefined ? { onBehalfOf: author.onBehalfOf } : {}),
      depth: author.depth,
    };
  }
  return {
    kind: "agent",
    agentId: author.agentId,
    ...(author.agentName !== undefined ? { agentName: author.agentName } : {}),
    ...(author.onBehalfOf !== undefined ? { onBehalfOf: author.onBehalfOf } : {}),
    ...(author.agentRunId !== undefined ? { agentRunId: author.agentRunId } : {}),
    ...(author.depth !== undefined ? { depth: author.depth } : {}),
  };
}

function payloadSnapshot(
  moment: MomentRecord,
  side: "before" | "after",
): VersionedTextMoment["payload"]["after"] {
  const before = side === "before";
  const contentKind = before ? moment.beforeContentKind : moment.afterContentKind;
  const text = before ? moment.beforeText : moment.afterText;
  // Every caller hydrates an over-cap body first (`hydratedMoment`), so a
  // withheld text reaching here is one of two different failures. Fabricating
  // "" in either case would report a wipe that never happened.
  if (contentKind === "text" && text === null) {
    const blobSha256 = before ? moment.beforeBlobSha256 : moment.afterBlobSha256;
    throw new Error(
      blobSha256 === null
        ? `Engine moment ${side} text for ${moment.path} is absent and carries no text digest.`
        : `Engine moment ${side} text for ${moment.path} was not hydrated from ${blobSha256}.`,
    );
  }
  const sha256 =
    contentKind === "binary"
      ? before
        ? moment.beforeBinarySha256
        : moment.afterBinarySha256
      : before
        ? moment.beforeBlobSha256
        : moment.afterBlobSha256;
  const byteLength = before ? moment.beforeByteLength : moment.afterByteLength;
  return {
    path: before ? (moment.beforePath ?? moment.path) : moment.path,
    contentKind,
    ...(sha256 !== null ? { sha256 } : {}),
    ...(byteLength !== null ? { byteLength } : {}),
    text: contentKind === "binary" ? "" : (text ?? ""),
  };
}

function momentFromWire(
  workspaceId: string,
  moment: MomentRecord,
  suppliedMetadata?: ActorNeutralWriteMetadata,
): VersionedTextMoment {
  const authors = authorsFromWire(moment.authors);
  const before = moment.beforePresent ? payloadSnapshot(moment, "before") : null;
  return {
    id: moment.momentId,
    workspaceId,
    versionId: moment.versionId,
    objectId: moment.objectId,
    path: moment.path,
    recordedAtMs: moment.recordedAtMs,
    operation: moment.operation,
    payload: {
      before,
      // A delete repeats its preimage on the after side rather than emptying
      // it — `delete_text_in_tx` (store.rs) binds one digest to both sides —
      // so the after side is read from the record like any other, not
      // reconstructed from the before side.
      after: payloadSnapshot(moment, "after"),
    },
    metadata: momentMetadataFromOrigin(moment.metadataOrigin, {
      origin: publicOrigin(moment.metadataOrigin),
      ...(moment.metadataSummary != null ? { summary: moment.metadataSummary } : {}),
      ...(moment.metadataCorrelationId != null
        ? { correlationId: moment.metadataCorrelationId }
        : {}),
      ...suppliedMetadata,
    }),
    ...(authors !== undefined ? { authors } : {}),
    momentOrder: moment.momentOrder,
    ...(moment.syncRecordOnly ? { syncRecordOnly: true } : {}),
  };
}

function momentSummaryFromWire(
  workspaceId: string,
  moment: HistoryMomentMetadata,
  sha256?: string,
): VersionedTextMomentSummary {
  const authors = authorsFromWire(moment.authors);
  return {
    id: moment.momentId,
    workspaceId,
    versionId: moment.versionId,
    objectId: moment.objectId,
    path: moment.path,
    ...(moment.beforePath !== null ? { beforePath: moment.beforePath } : {}),
    recordedAtMs: moment.recordedAtMs,
    operation: moment.operation,
    contentKind: moment.afterContentKind,
    ...(moment.afterByteLength !== null ? { byteLength: moment.afterByteLength } : {}),
    ...(sha256 !== undefined ? { sha256 } : {}),
    metadata: momentMetadataFromOrigin(moment.metadataOrigin, {
      origin: publicOrigin(moment.metadataOrigin),
      ...(moment.metadataSummary != null ? { summary: moment.metadataSummary } : {}),
      ...(moment.metadataCorrelationId != null
        ? { correlationId: moment.metadataCorrelationId }
        : {}),
    }),
    ...(authors !== undefined ? { authors } : {}),
    momentOrder: moment.momentOrder,
    ...(moment.syncRecordOnly ? { syncRecordOnly: true } : {}),
  };
}

function conflictFromWire(conflict: ConflictRecord): VersionedTextConflictRecord {
  const { resolution, waitingVersion, review, ...record } = conflict;
  return {
    ...record,
    // An older engine and a resolve answer send none.
    waitingVersion: waitingVersion ?? null,
    review: review ?? null,
    base: conflictStateFromWire(conflict.base),
    current: conflictStateFromWire(conflict.current),
    incoming: conflictStateFromWire(conflict.incoming),
    metadata: metadataFromOrigin(conflict.metadata.origin, {
      origin: publicOrigin(conflict.metadata.origin),
      ...(conflict.metadata.summary !== null ? { summary: conflict.metadata.summary } : {}),
      ...(conflict.metadata.correlationId !== null
        ? { correlationId: conflict.metadata.correlationId }
        : {}),
    }),
    ...(resolution !== null ? { resolution } : {}),
  };
}

function conflictStateFromWire(state: ConflictFileState): VersionedTextFileState {
  const snapshot = state.snapshot;
  if (snapshot === null) {
    if (state.contentKind === "binary" && state.binarySha256 !== null) {
      return {
        exists: true,
        path: state.path,
        contentKind: "binary",
        sha256: state.binarySha256,
        ...(state.binaryByteLength !== null ? { byteLength: state.binaryByteLength } : {}),
        ...(state.binaryObjectId !== null ? { objectId: state.binaryObjectId } : {}),
        ...(state.binaryLatestMomentId !== null
          ? { latestMomentId: state.binaryLatestMomentId }
          : {}),
      };
    }
    return {
      exists: false,
      path: state.path,
      contentKind: state.contentKind,
    };
  }
  return {
    exists: true,
    path: snapshot.path,
    objectId: snapshot.objectId,
    contentKind: state.contentKind,
    sha256: snapshot.sha256,
    byteLength: snapshot.byteLength,
    // A withheld body carries no text, the way a binary side carries none.
    // `conflicts.resolve` answers with withheld sides, and its conflict is
    // read for identity and content kind, never for a body — the bodies a
    // reader paints come from `conflicts.list`, whose adapter hydrates any
    // side the daemon withheld before this mapping sees it.
    ...(state.contentKind === "text" && snapshot.text !== null ? { text: snapshot.text } : {}),
    updatedAtMs: snapshot.updatedAtMs,
    latestMomentId: snapshot.latestMomentId,
    metadata: metadataFromOrigin(snapshot.metadataOrigin, {
      origin: publicOrigin(snapshot.metadataOrigin),
      ...(state.metadataSummary !== null ? { summary: state.metadataSummary } : {}),
      ...(state.metadataCorrelationId !== null
        ? { correlationId: state.metadataCorrelationId }
        : {}),
    }),
  };
}

function secretMomentFromWire(moment: SecretMomentRecord): SecretFileMoment {
  return {
    ...moment,
    metadata: metadataFromOrigin(moment.metadata.origin, {
      origin: publicOrigin(moment.metadata.origin),
      ...(moment.metadata.summary !== null ? { summary: moment.metadata.summary } : {}),
      ...(moment.metadata.correlationId !== null
        ? { correlationId: moment.metadata.correlationId }
        : {}),
    }),
  };
}

function comparisonFromWire(comparison: VersionedComparisonRecord) {
  const state = (value: VersionedTextReadValue | null): VersionedTextFileState => {
    if (value === null) return { exists: false, path: comparison.path };
    if (value.contentKind === "text" && value.text === null) {
      throw new Error(`Engine comparison text for ${value.path} exceeds the RPC in-band limit.`);
    }
    return {
      exists: true,
      path: value.path,
      objectId: value.objectId,
      contentKind: value.contentKind,
      ...(value.sha256 !== null ? { sha256: value.sha256 } : {}),
      ...(value.byteLength !== null ? { byteLength: value.byteLength } : {}),
      text: value.text ?? "",
      updatedAtMs: value.updatedAtMs,
      latestMomentId: value.latestMomentId,
      metadata: metadataFromOrigin(value.metadataOrigin, {
        origin: publicOrigin(value.metadataOrigin),
        ...(value.metadataSummary != null ? { summary: value.metadataSummary } : {}),
        ...(value.metadataCorrelationId != null
          ? { correlationId: value.metadataCorrelationId }
          : {}),
      }),
    };
  };
  return {
    workspaceId: comparison.workspaceId,
    path: comparison.path,
    targetVersionId: comparison.targetVersionId,
    sourceVersionId: comparison.sourceVersionId,
    base: state(comparison.base),
    current: state(comparison.current),
    incoming: state(comparison.incoming),
    status: comparison.status,
  };
}

function fileObjectFromWire(value: unknown): FileObjectRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Engine mutation returned an invalid file object.");
  }
  const object = value as Record<string, unknown>;
  if (
    typeof object.id !== "string" ||
    typeof object.workspaceId !== "string" ||
    typeof object.createdAtMs !== "number"
  ) {
    throw new Error("Engine mutation returned an invalid file object.");
  }
  return {
    id: object.id,
    workspaceId: object.workspaceId,
    createdAtMs: object.createdAtMs,
  };
}

function adapterMetadata(metadata: ActorNeutralWriteMetadata) {
  return {
    origin: metadata.origin,
    ...(metadata.summary !== undefined ? { summary: metadata.summary } : {}),
    ...(metadata.correlationId !== undefined ? { correlationId: metadata.correlationId } : {}),
  };
}

// A file write's author. A person is the one desktop main read. A public or
// named author arrives only through relay replication, never from this
// computer.
function adapterAuthor(author: MomentWriteAuthor): WriteAuthor {
  if (author.kind === "human") return { kind: "human", humanId: author.humanId };
  if (author.kind === "automation") {
    return {
      kind: "automation",
      automationId: author.automationId,
      ...(author.onBehalfOf !== undefined ? { onBehalfOf: author.onBehalfOf } : {}),
      depth: author.depth,
    };
  }
  const agent = captureAuthor(author);
  return author.agentName !== undefined ? { ...agent, agentName: author.agentName } : agent;
}

// The author capture stamps on this computer's own edits: an agent run only.
function captureAuthor(author: MomentWriteAuthor): AgentAuthor {
  if (author.kind !== "agent")
    throw new VersionedTextStoreError(
      "invalid-input",
      "Only an agent run can author captured edits.",
    );
  if (author.onBehalfOf === undefined)
    throw new VersionedTextStoreError(
      "invalid-input",
      "The write does not name the person it acts for.",
    );
  return {
    kind: "agent",
    agentId: author.agentId,
    onBehalfOf: author.onBehalfOf,
    ...(author.agentRunId !== undefined ? { agentRunId: author.agentRunId } : {}),
    ...(author.depth !== undefined && author.depth > 0 ? { depth: author.depth } : {}),
  };
}

export function createCaptureLiveStores(
  workspace: AttachedEngineWorkspace | ShareMountEngineWorkspace,
  sessions: EngineWorkspaceSessions,
  captureWaitSignal?: AbortSignal,
): CaptureLiveStores {
  const adapters = new WeakMap<object, Map<string, VersionedLiveAdapter>>();
  if (workspace.shareMount !== true) {
    sessions.rememberCaptureAuthor(workspace, null);
  }

  function adapterFor(binding: EngineWorkspaceBinding): VersionedLiveAdapter {
    const clientKey = binding.client as object;
    let byHandle = adapters.get(clientKey);
    if (!byHandle) {
      byHandle = new Map();
      adapters.set(clientKey, byHandle);
    }
    let adapter = byHandle.get(binding.workspace);
    if (!adapter) {
      adapter = new VersionedLiveAdapter(binding.client, binding.workspace, {
        workspaceId: workspace.workspaceId,
      });
      byHandle.set(binding.workspace, adapter);
    }
    return adapter;
  }

  // Untranslated. `sessions.run` reads a refusal's disposition to decide
  // whether to reconnect, so translation has to happen outside it, and the
  // secret surface has its own taxonomy (`SecretFileStoreErrorCode`) that this
  // one must not answer for.
  async function runRawRead<T>(
    operation: (adapter: VersionedLiveAdapter) => Promise<T>,
    options: { endRetriesAtQuit?: boolean } = {},
  ): Promise<T> {
    return await sessions.run(workspace, async (binding) => await operation(adapterFor(binding)), {
      retryTransportErrors: true,
      ...options,
    });
  }

  async function waitForCapture<T>(
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!signal) return await operation();
    let rejectAbort!: (reason: unknown) => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const abort = () => rejectAbort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([operation(), cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async function runRawMutation<T>(
    operation: (adapter: VersionedLiveAdapter) => Promise<T>,
  ): Promise<T> {
    return await sessions.run(workspace, async (binding) => await operation(adapterFor(binding)));
  }

  async function withDomainErrors<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const domainError = domainErrorFrom(error);
      if (domainError !== null) throw domainError;
      throw error;
    }
  }

  async function runRead<T>(
    operation: (adapter: VersionedLiveAdapter) => Promise<T>,
    options: { endRetriesAtQuit?: boolean } = {},
  ): Promise<T> {
    return await withDomainErrors(async () => await runRawRead(operation, options));
  }

  async function runMutation<T>(
    operation: (adapter: VersionedLiveAdapter) => Promise<T>,
  ): Promise<T> {
    return await withDomainErrors(async () => await runRawMutation(operation));
  }

  /**
   * The bodies one answer withheld: offered first, fetched only if unknown,
   * and fetched once per digest.
   *
   * Digests repeat inside a single answer. A resolution’s settled snapshot and
   * its moment’s `afterText` are the same body under the same digest, and a
   * delete or rename binds one digest to both moment sides (`delete_text_in_tx`
   * and the rename insert, store.rs). Hydrating them apart streams a
   * multi-megabyte blob twice for one answer.
   *
   * The offer matters more than the cache. A resolution has committed by the
   * time its answer is read, so a read that fails between the commit and the
   * materialization leaves the folder on the losing content while the conflict
   * is closed — the exact shape this surface exists to prevent. A caller that
   * already holds the settled body (it submitted the combined text, or it read
   * the side it chose) never has to take that risk.
   */
  interface WithheldBodyReader {
    (sha256: string, path: string): Promise<string>;
    /**
     * A body this call already HOLDS. Offering it removes the read that would
     * otherwise stand between a committed write and the folder it belongs in.
     *
     * The caller offers text it can name but not address: the digest is the
     * answer’s, so an offer only satisfies a hydration when the two agree
     * byte for byte. An offer that does not match is ignored, and the read
     * happens as before.
     */
    offer(text: string | null | undefined): void;
  }

  function withheldBodies(): WithheldBodyReader {
    const bodies = new Map<string, Promise<string>>();
    const offered: string[] = [];
    const reader = (sha256: string, path: string): Promise<string> => {
      const cached = bodies.get(sha256);
      if (cached !== undefined) return cached;
      // Hashing happens here, not at the offer: only an over-cap answer ever
      // asks, and only then is a candidate worth a digest.
      const held = offered.find(
        (candidate) => createHash("sha256").update(candidate, "utf8").digest("hex") === sha256,
      );
      const body =
        held === undefined
          ? runRead(async (adapter) => {
              const text = await adapter.readTextBlob({
                workspaceId: workspace.workspaceId,
                sha256,
              });
              if (text === null) {
                throw new VersionedTextStoreError(
                  "state-corrupt",
                  `Engine text blob ${sha256} for ${path} is unreadable.`,
                );
              }
              return text;
            })
          : Promise.resolve(held);
      bodies.set(sha256, body);
      return body;
    };
    reader.offer = (text: string | null | undefined) => {
      if (typeof text === "string") offered.push(text);
    };
    return reader;
  }

  /**
   * Restore a moment payload body the daemon withheld for being over-cap.
   *
   * `moment_json` (lib.rs) nulls a payload text past the in-band limit and
   * reports its digest instead, exactly as a capped head read does. This store
   * promises the body, so fetch it out of band — the same hydration
   * `readTextFile` already performs, keyed off the digest the moment carries.
   *
   * A moment whose body already fits makes no extra request, and a metadata
   * listing (`listMoments`) never reaches here: it reads no payload text.
   */
  async function hydratedMoment(
    moment: MomentRecord,
    body: WithheldBodyReader = withheldBodies(),
  ): Promise<MomentRecord> {
    const afterSha256 =
      moment.afterContentKind === "text" && moment.afterText === null
        ? moment.afterBlobSha256
        : null;
    const beforeSha256 =
      moment.beforePresent && moment.beforeContentKind === "text" && moment.beforeText === null
        ? moment.beforeBlobSha256
        : null;
    if (afterSha256 === null && beforeSha256 === null) return moment;
    const afterText = afterSha256 === null ? null : await body(afterSha256, moment.path);
    const beforeText = beforeSha256 === null ? null : await body(beforeSha256, moment.path);
    return {
      ...moment,
      ...(afterText !== null ? { afterText } : {}),
      ...(beforeText !== null ? { beforeText } : {}),
    };
  }

  /**
   * Restore a settled body the daemon withheld for being over-cap.
   *
   * `settled_snapshot_json` (lib.rs) nulls the body a resolution settled and
   * reports its digest instead, so the answer's size never follows the body a
   * conflict was combined from. This store promises the body — the caller
   * mirrors it to disk — so fetch it out of band, the same hydration
   * `readTextFile` and `hydratedMoment` already perform.
   */
  async function hydratedSnapshot(
    snapshot: VersionedTextReadValue,
    body: WithheldBodyReader = withheldBodies(),
  ): Promise<VersionedTextReadValue> {
    if (snapshot.contentKind !== "text" || snapshot.text !== null) return snapshot;
    const text = await body(snapshot.blobSha256, snapshot.path);
    const { inbandLimitBytes: _inbandLimitBytes, ...metadata } = snapshot;
    return { ...metadata, text };
  }

  /**
   * Restore the conflict sides the daemon withheld for being over-cap.
   *
   * A row past the conflict row frame cap (`conflicts_list`, lib.rs) arrives
   * with each over-cap side's body nulled beside its digest, the same way a
   * capped head read does. The three sides share the one reader, because a
   * conflict whose base and current are identical names one digest twice.
   */
  async function hydratedConflict(conflict: ConflictRecord): Promise<ConflictRecord> {
    const body = withheldBodies();
    const side = async (state: ConflictFileState): Promise<ConflictFileState> => {
      const snapshot = state.snapshot;
      if (snapshot === null || snapshot.text !== null) return state;
      const text = await body(snapshot.blobSha256, snapshot.path);
      const { inbandLimitBytes: _inbandLimitBytes, ...metadata } = snapshot;
      return { ...state, snapshot: { ...metadata, text } };
    };
    return {
      ...conflict,
      base: await side(conflict.base),
      current: await side(conflict.current),
      incoming: await side(conflict.incoming),
    };
  }

  // One open conflict by id, walking the daemon's `conflicts.list` pages until
  // the id appears. Null when no open conflict has the id.
  async function findOpenConflict(
    workspaceId: string,
    conflictId: string,
  ): Promise<ReturnType<typeof conflictFromWire> | null> {
    let afterConflictId: string | undefined;
    do {
      const page = await runRead(
        async (adapter) =>
          await adapter.listTextConflicts({
            workspaceId,
            status: "open",
            // Ids only, like the merge's resume scan. The walk keeps one
            // conflict, so hydrating each page would fetch up to three bodies
            // per conflict passed over and discard every one of them.
            bodies: "withheld",
            ...(afterConflictId !== undefined ? { afterConflictId } : {}),
          }),
      );
      const match = page.conflicts.find((entry) => entry.id === conflictId);
      // Callers read this conflict's bodies, so the match — and only the
      // match — is hydrated.
      if (match) return conflictFromWire(await hydratedConflict(match));
      afterConflictId = page.nextAfterConflictId ?? undefined;
    } while (afterConflictId !== undefined);
    return null;
  }

  const store = {
    async listUnconfirmedSharePaths(input: {
      workspaceId: string;
      shareId: string;
      grantedSelector: ShareViewSelector;
    }): Promise<ShareUnconfirmedChanges> {
      return sessions.run(workspace, async (binding) => {
        const adapter = adapterFor(binding);
        const rows = (
          await adapter.listTextFileMetadata({
            workspaceId: input.workspaceId,
            versionId: input.grantedSelector.versionId ?? "main",
          })
        ).filter(
          (row) =>
            (input.grantedSelector.wholeWorkspace === true ||
              input.grantedSelector.paths.length > 0) &&
            visibleSharePath(input.grantedSelector, row.path) === row.path &&
            !(row.metadataOrigin === "sync" && row.latestMomentId.startsWith("moment-share-")),
        );
        const requester = new WorkspaceDaemonRequester(binding.client);
        const paths: string[] = [];
        // Bound the one-time check; owner-pull heads need no receipt query.
        const deadline = Date.now() + 1_000;
        let checked = 0;
        for (let offset = 0; offset < rows.length; offset += 256) {
          const remainingMs = deadline - Date.now();
          if (offset === 8_192 || remainingMs <= 0) return { paths, unchecked: true, checked };
          const batch = rows.slice(offset, offset + 256).map((row) => row.path);
          try {
            const statuses = z
              .record(z.string(), ShareDeliveryStatus)
              .parse(
                await requester.request(
                  "share.direct.statuses",
                  { ...input, grantedSelector: { ...input.grantedSelector }, paths: batch },
                  { workspace: binding.workspace, deadlineMs: remainingMs },
                ),
              );
            for (const path of batch) {
              const status = statuses[path];
              if (!status) return { paths, unchecked: true, checked };
              checked += 1;
              if (status.state !== "accepted") paths.push(path);
            }
          } catch {
            return { paths, unchecked: true, checked };
          }
        }
        return { paths, unchecked: false, checked };
      });
    },
    ensureMainVersion: (input: { workspaceId: string }) =>
      runMutation(async (adapter) => await adapter.ensureMainVersion(input)),
    makeWritesDurable: () =>
      runMutation(async (adapter) => await adapter.makeAutomationWritesDurable()),
    getMainVersion: (input: { workspaceId: string }) =>
      runRead(async (adapter) => await adapter.getMainVersion(input)),
    getActiveVersion: (input: { workspaceId: string }) =>
      runRead(async (adapter) => await adapter.getActiveVersion(input)),
    setActiveVersion: (input: { workspaceId: string; versionId: string }) =>
      runMutation(async (adapter) => await adapter.setActiveVersion(input)),
    setVersionArchived: (input: { workspaceId: string; versionId: string; archived: boolean }) =>
      runMutation(async (adapter) => await adapter.setVersionArchived(input)),
    createNamedVersion: (input: { workspaceId: string; name: string; fromVersionId: string }) =>
      runMutation(async (adapter) => await adapter.createNamedVersion(input)),
    listVersions: (input: { workspaceId: string; includeArchived?: boolean }) =>
      runRead(async (adapter) => await adapter.listVersions(input)),

    async readTextFile(input: { workspaceId: string; versionId: string; path: string }) {
      const value = await runRead(async (adapter) => await adapter.readTextFile(input));
      return value === null ? null : snapshotFromWire(value);
    },

    checkMove: ({
      author,
      ...input
    }: {
      workspaceId: string;
      versionId: string;
      path: string;
      author?: MomentWriteAuthor;
      change?: "movePage" | "moveFolder" | "delete";
    }) =>
      runRead(
        async (adapter) =>
          await adapter.checkMove({
            ...input,
            ...(author ? { author: adapterAuthor(author) } : {}),
          }),
      ),

    linkEdges: (input) => runRead((adapter) => adapter.linkEdges(input)),
    incomingLinks: (input) => runRead((adapter) => adapter.incomingLinks(input)),
    resolveLinks: (input) => runRead((adapter) => adapter.resolveLinks(input)),
    async resolveFiles(input: Parameters<VersionedLiveAdapter["resolveFiles"]>[0]) {
      return await runRead((adapter) => adapter.resolveFiles(input));
    },

    async listTextFileMetadata(input: {
      workspaceId: string;
      versionId: string;
      under?: string;
    }): Promise<CaptureTextFileMetadata[]> {
      const rows = await runRead(async (adapter) => await adapter.listTextFileMetadata(input));
      return rows.map((row: VersionedTextListEntry) => ({
        path: row.path,
        objectId: row.objectId,
        contentKind: row.contentKind,
        byteLength: row.byteLength,
        sha256: row.sha256,
        updatedAtMs: row.updatedAtMs,
        latestMomentId: row.latestMomentId,
        hasYdocMarker: row.hasYdocMarker,
      }));
    },

    async writeTextFile(input: {
      workspaceId: string;
      versionId: string;
      path: string;
      requestId?: string;
      expectedSha256?: string;
      expectedPathClearSinceOrder?: number;
      expectedPathClearObjectId?: string;
      expectedPathClearHeadMomentId?: string;
      text: string;
      publish?: boolean;
      createOnly?: boolean;
      restoreBeforeMomentId?: string;
      metadata: ActorNeutralWriteMetadata;
      author?: MomentWriteAuthor;
      momentId?: string;
      beforeSend?: () => void;
    }) {
      const { metadata, author, beforeSend, ...writeInput } = input;
      const requestId = input.requestId ?? randomUUID();
      const raw = await runMutation(async (adapter) => {
        beforeSend?.();
        return await adapter.writeTextFile({
          ...writeInput,
          requestId,
          ...(author ? { author: adapterAuthor(author) } : {}),
          metadata: adapterMetadata(metadata),
        });
      });
      // The engine refuses to read a long text back while it records a new home.
      const body = withheldBodies();
      body.offer(input.text);
      return {
        materialized: raw.materialized,
        deduped: raw.deduped,
        materializeOutcome: raw.materializeOutcome,
        object: raw.object,
        snapshot: snapshotFromWire(raw.snapshot, input.metadata),
        moment: momentFromWire(
          input.workspaceId,
          await hydratedMoment(raw.moment, body),
          input.metadata,
        ),
      };
    },

    async writeBinaryFile(input: {
      workspaceId: string;
      versionId: string;
      path: string;
      requestId?: string;
      expectedSha256?: string;
      expectedPathClearSinceOrder?: number;
      expectedPathClearObjectId?: string;
      expectedPathClearHeadMomentId?: string;
      bytes: Uint8Array;
      createOnly?: boolean;
      restoreBeforeMomentId?: string;
      metadata: ActorNeutralWriteMetadata;
      author?: MomentWriteAuthor;
      momentId?: string;
      beforeSend?: () => void;
    }) {
      const { metadata, author, beforeSend, ...writeInput } = input;
      const requestId = input.requestId ?? randomUUID();
      const raw = await runMutation(async (adapter) => {
        beforeSend?.();
        return await adapter.writeBinaryFile({
          ...writeInput,
          requestId,
          ...(author ? { author: adapterAuthor(author) } : {}),
          metadata: adapterMetadata(metadata),
        });
      });
      const value: VersionedTextReadValue = {
        workspaceId: input.workspaceId,
        versionId: input.versionId,
        objectId: raw.snapshot.objectId,
        path: raw.snapshot.path,
        contentKind: "binary",
        text: "",
        sha256: raw.snapshot.sha256,
        blobSha256: raw.snapshot.sha256,
        byteLength: raw.snapshot.byteLength,
        updatedAtMs: raw.snapshot.updatedAtMs,
        latestMomentId: raw.snapshot.latestMomentId,
        metadataOrigin: input.metadata.origin,
      };
      return {
        materialized: raw.materialized,
        deduped: raw.deduped,
        materializeOutcome: raw.materializeOutcome,
        object: raw.object,
        snapshot: snapshotFromWire(value, input.metadata),
        moment: momentFromWire(input.workspaceId, await hydratedMoment(raw.moment), input.metadata),
      };
    },

    readBinaryFile: (input: { workspaceId: string; versionId: string; path: string }) =>
      runRead(async (adapter) => await adapter.readBinaryFile(input)),
    readBinaryBlob: (input: { workspaceId: string; sha256: string }) =>
      runRead(async (adapter) => await adapter.readBinaryBlob(input)),

    async deleteTextFile(input: {
      workspaceId: string;
      versionId: string;
      path: string;
      expectedObjectId?: string;
      expectedSha256?: string;
      expectedPathClearSinceOrder?: number;
      expectedPathClearObjectId?: string;
      expectedPathClearHeadMomentId?: string;
      onlyIfAbsentOnDisk?: boolean;
      requestId?: string;
      metadata: ActorNeutralWriteMetadata;
      author?: MomentWriteAuthor;
      momentId?: string;
      captureHoldId?: string;
      beforeSend?: () => void;
    }) {
      const { metadata, author, beforeSend, ...deleteInput } = input;
      const raw = await runMutation(async (adapter) => {
        beforeSend?.();
        return await adapter.deleteTextFile({
          ...deleteInput,
          ...(author ? { author: adapterAuthor(author) } : {}),
          metadata: adapterMetadata(metadata),
        });
      });
      if (!raw.moment.beforePresent) {
        throw new VersionedTextStoreError(
          "state-corrupt",
          `Engine delete result for ${input.path} has no preimage.`,
        );
      }
      const hydrated = await hydratedMoment(raw.moment);
      const beforePayload = payloadSnapshot(hydrated, "before");
      const wireBefore: VersionedTextReadValue =
        raw.before.contentKind === "text"
          ? {
              ...raw.before,
              contentKind: "text",
              blobSha256: raw.before.sha256,
              text: beforePayload.text,
            }
          : {
              ...raw.before,
              contentKind: "binary",
              blobSha256: raw.before.sha256,
              text: "",
            };
      const before = snapshotFromWire(wireBefore, input.metadata);
      return {
        object: raw.object,
        before,
        moment: momentFromWire(input.workspaceId, hydrated, input.metadata),
      };
    },

    async renameTextFile(input: {
      workspaceId: string;
      versionId: string;
      fromPath: string;
      toPath: string;
      requestId?: string;
      metadata: ActorNeutralWriteMetadata;
      author?: MomentWriteAuthor;
      captureHoldId?: string;
    }): ReturnType<VersionedTextStore["renameTextFile"]> {
      const { author, ...renameInput } = input;
      const raw = await runMutation(
        async (adapter) =>
          await adapter.renameTextFile({
            ...renameInput,
            ...(author ? { author: adapterAuthor(author) } : {}),
            metadata: adapterMetadata(input.metadata),
          }),
      );
      if (!raw.moment.beforePresent) {
        throw new VersionedTextStoreError(
          "state-corrupt",
          `Engine rename result for ${input.fromPath} has no preimage.`,
        );
      }
      const hydrated = await hydratedMoment(raw.moment);
      const wireSnapshot = (wire: typeof raw.before, text: string): VersionedTextReadValue =>
        wire.contentKind === "text"
          ? { ...wire, contentKind: "text", blobSha256: wire.sha256, text }
          : { ...wire, contentKind: "binary", blobSha256: wire.sha256, text: "" };
      return {
        object: raw.object,
        before: snapshotFromWire(
          wireSnapshot(raw.before, payloadSnapshot(hydrated, "before").text),
        ),
        after: snapshotFromWire(
          wireSnapshot(raw.after, payloadSnapshot(hydrated, "after").text),
          input.metadata,
        ),
        moment: momentFromWire(input.workspaceId, hydrated, input.metadata),
      };
    },

    rollbackTextFileMutation: ({
      author,
      ...input
    }: {
      workspaceId: string;
      versionId: string;
      path: string;
      mutationMomentId: string;
      origin: ActorNeutralWriteMetadata["origin"];
      author?: MomentWriteAuthor;
    }) =>
      runMutation(
        async (adapter) =>
          await adapter.rollbackTextFileMutation({
            ...input,
            ...(author ? { author: adapterAuthor(author) } : {}),
          }),
      ),

    async listMoments(input: {
      workspaceId: string;
      versionId?: string;
      objectId?: string;
      limit?: number;
      beforeMomentOrder?: number;
    }) {
      const page = await runRead(
        async (adapter) => await adapter.listMoments({ ...input, metadataOnly: true }),
      );
      return {
        ...page,
        moments: page.moments.map((moment) =>
          momentSummaryFromWire(
            input.workspaceId,
            { ...moment, beforePath: moment.beforePath ?? null },
            moment.afterBinarySha256 ?? moment.afterBlobSha256 ?? undefined,
          ),
        ),
      };
    },

    async listHistoryPage(input: {
      workspaceId: string;
      versionId?: string;
      objectId?: string;
      pathPrefix?: string;
      limit?: number;
      cursor?: HistoryCursor;
    }) {
      const page = await runRead(async (adapter) => await adapter.readHistoryPage(input), {
        endRetriesAtQuit: true,
      });
      return {
        ...page,
        moments: page.moments.map((moment) => momentSummaryFromWire(input.workspaceId, moment)),
        protectedMoments: page.protectedMoments.map(secretMomentFromWire),
      };
    },

    async getMoment(input: { workspaceId: string; momentId: string }) {
      const moment = await runRead(async (adapter) => await adapter.getMoment(input));
      return moment === null
        ? null
        : momentFromWire(input.workspaceId, await hydratedMoment(moment));
    },

    async publicationApplied(input: { workspaceId: string; requestId: string; momentId: string }) {
      return await runRead(async (adapter) => await adapter.publicationApplied(input));
    },

    async compareTextFileVersions(input: {
      workspaceId: string;
      targetVersionId: string;
      sourceVersionId: string;
      path: string;
    }) {
      const result = await runRead(async (adapter) => await adapter.compareTextFileVersions(input));
      return comparisonFromWire(result);
    },

    async listTextConflicts(input: {
      workspaceId: string;
      status?: "open" | "resolved";
      afterConflictId?: string;
    }) {
      const page = await runRead(async (adapter) => await adapter.listTextConflicts(input));
      return {
        conflicts: page.conflicts.map(conflictFromWire),
        nextAfterConflictId: page.nextAfterConflictId,
      };
    },

    async compareVersionFilesPage(input: {
      workspaceId: string;
      sourceVersionId: string;
      targetVersionId: string;
      afterPath?: string;
      includeBaseDrift?: boolean;
    }) {
      return await runRead(async (adapter) => await adapter.compareVersionFilesPage(input));
    },

    async orderFileSteps(steps: Array<{ path: string; delete: boolean }>) {
      return runRead((adapter) => adapter.orderFileSteps(steps));
    },

    async mergeTextFileFromVersion(input: {
      workspaceId: string;
      targetVersionId: string;
      sourceVersionId: string;
      path: string;
      metadata: ActorNeutralWriteMetadata;
    }): ReturnType<VersionedTextStore["mergeTextFileFromVersion"]> {
      const before = await store.readTextFile({
        workspaceId: input.workspaceId,
        versionId: input.targetVersionId,
        path: input.path,
      });
      const raw = await runMutation(
        async (adapter) =>
          await adapter.mergeTextFileFromVersion({
            ...input,
            metadata: adapterMetadata(input.metadata),
          }),
      );
      const comparison = comparisonFromWire(raw.comparison);
      if (raw.status === "unchanged") {
        return {
          kind: "unchanged",
          reason: raw.reason ?? "already-same",
          comparison,
        };
      }
      if (raw.status === "conflict") {
        const conflict = await findOpenConflict(input.workspaceId, raw.conflictId);
        if (!conflict) throw new Error(`Engine conflict for ${input.path} was not returned.`);
        return { kind: "conflict", comparison, conflict };
      }
      // A fast-forwarded binary head takes the same path as a text one: the
      // head is re-read from the engine, and materializing it reads its kind.
      if (raw.writeKind === "write" || raw.writeKind === "binary-write") {
        const snapshot = await store.readTextFile({
          workspaceId: input.workspaceId,
          versionId: input.targetVersionId,
          path: input.path,
        });
        if (!snapshot) throw new Error(`Merged engine head for ${input.path} is absent.`);
        return {
          kind: "merged",
          operation: "write",
          comparison,
          write: {
            object: raw.object,
            snapshot,
            moment: momentFromWire(
              input.workspaceId,
              await hydratedMoment(raw.moment as MomentRecord),
              input.metadata,
            ),
          },
        };
      }
      if (!before) throw new Error(`Deleted merge preimage for ${input.path} is absent.`);
      return {
        kind: "merged",
        operation: "delete",
        comparison,
        delete: {
          object: raw.object,
          before,
          moment: momentFromWire(
            input.workspaceId,
            await hydratedMoment(raw.moment as MomentRecord),
            input.metadata,
          ),
        },
      };
    },

    async resolveTextConflict(input: {
      workspaceId: string;
      conflictId: string;
      resolution:
        | { kind: "keep-current" }
        | { kind: "apply-incoming" }
        | { kind: "apply-merged"; text: string };
      reviewId?: string;
      metadata: ActorNeutralWriteMetadata;
    }) {
      const existing = await findOpenConflict(input.workspaceId, input.conflictId);
      if (!existing) throw new Error(`Engine conflict ${input.conflictId} was not found.`);
      const raw = await runMutation(
        async (adapter) =>
          await adapter.resolveTextConflict({
            local: {
              conflictId: input.conflictId,
              resolution: input.resolution.kind,
              ...(input.resolution.kind === "apply-merged"
                ? { mergedText: input.resolution.text }
                : {}),
              ...(input.reviewId !== undefined ? { reviewId: input.reviewId } : {}),
              objectId: `object-${randomUUID()}`,
              writeMomentId: `moment-${randomUUID()}`,
              deleteMomentId: `moment-${randomUUID()}`,
              metadataOrigin: input.metadata.origin,
              ...(input.metadata.summary !== undefined
                ? { metadataSummary: input.metadata.summary }
                : {}),
              ...(input.metadata.correlationId !== undefined
                ? { metadataCorrelationId: input.metadata.correlationId }
                : {}),
            },
          }),
      );
      if (!("conflict" in raw)) {
        throw new Error(`Engine conflict ${input.conflictId} was not resolved locally.`);
      }
      const conflict = conflictFromWire(raw.conflict as ConflictRecord);
      const withheld = withheldBodies();
      // Everything a settled body can be, on this path, is already in hand:
      // the combined text this call submitted, the side it chose, and the head
      // that side replaced (the moment’s before-body). None of them needs a
      // post-commit read.
      if (input.resolution.kind === "apply-merged") withheld.offer(input.resolution.text);
      withheld.offer(existing.incoming.text);
      withheld.offer(existing.current.text);
      if (raw.write !== null) {
        const write = raw.write as {
          object: unknown;
          snapshot: VersionedTextReadValue;
          moment: MomentRecord;
        };
        return {
          kind: "resolved",
          conflict,
          placed: raw.placed,
          write: {
            object: fileObjectFromWire(write.object),
            // One reader for both: a settled body and the moment’s `afterText`
            // are the same body under the same digest.
            snapshot: snapshotFromWire(
              await hydratedSnapshot(write.snapshot, withheld),
              input.metadata,
            ),
            moment: momentFromWire(
              input.workspaceId,
              await hydratedMoment(write.moment, withheld),
              input.metadata,
            ),
          },
        };
      }
      if (raw.delete !== null) {
        const deletion = raw.delete as {
          object: unknown;
          before: VersionedTextReadValue;
          moment: MomentRecord;
        };
        return {
          kind: "resolved",
          conflict,
          placed: raw.placed,
          delete: {
            object: fileObjectFromWire(deletion.object),
            before: snapshotFromWire(deletion.before, input.metadata),
            moment: momentFromWire(
              input.workspaceId,
              await hydratedMoment(deletion.moment, withheld),
              input.metadata,
            ),
          },
        };
      }
      return { kind: "resolved", conflict, placed: raw.placed };
    },

    async flushCapture(options: { signal?: AbortSignal } = {}) {
      const signal = options.signal ?? captureWaitSignal;
      signal?.throwIfAborted();
      const deadline = performance.now() + FLUSH_SETTLE_BUDGET_MS;
      let finished = false;
      const didNotSettle = () => new EngineCaptureNotSettledError(workspace.workspaceId);
      const assertActive = () => {
        signal?.throwIfAborted();
        if (finished) throw didNotSettle();
      };
      const request = <T>(operation: (adapter: VersionedLiveAdapter) => Promise<T>) => {
        assertActive();
        return runRead((adapter) => {
          assertActive();
          return operation(adapter);
        });
      };
      const settle = async () => {
        // A manifest rebuild after switching versions needs an unsettled pass.
        // Capture events report path progress or initial readiness, not quiescence.
        let outcome = await request((adapter) => adapter.flushCapture());
        if (!outcome.settled) {
          const status = await request((adapter) => adapter.watcherStatus());
          if (status.phase === "starting" || status.phase === "importing") {
            throw new DaemonRefusalError(
              {
                code: "OVERLOADED",
                message: "Workspace is still updating. Try again.",
                retry: "afterBackoff",
              },
              undefined,
            );
          }
        }
        for (let attempt = 0; !outcome.settled && attempt < FLUSH_SETTLE_ATTEMPTS; attempt += 1) {
          assertActive();
          // Do not leave a poll scheduled beyond the total deadline.
          await delay(
            Math.min(FLUSH_SETTLE_POLL_MS, Math.max(0, deadline - performance.now())),
            undefined,
            {
              signal,
            },
          ).catch((error) => {
            signal?.throwIfAborted();
            throw error;
          });
          outcome = await request((adapter) => adapter.flushCapture());
        }
        if (!outcome.settled) throw didNotSettle();
      };
      // Session binding and recovery also consume the same budget.
      let timer!: ReturnType<typeof setTimeout>;
      const expired = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(didNotSettle()), Math.max(0, deadline - performance.now()));
      });
      try {
        await waitForCapture(signal, () => Promise.race([settle(), expired]));
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof DaemonRefusalError && error.wireCode === "DEADLINE_EXCEEDED") {
          throw didNotSettle();
        }
        throw error;
      } finally {
        finished = true;
        clearTimeout(timer);
      }
    },

    async listPendingCollectionAdoptions(input = {}) {
      return await runRead(async (adapter) => await adapter.listPendingCollectionAdoptions(input), {
        endRetriesAtQuit: true,
      });
    },

    async reconcileCapture() {
      const first = await runRead(async (adapter) => await adapter.reconcileCapture());
      if (!first.settled) {
        await this.flushCapture?.();
      }
    },

    async retryCapture() {
      const first = await runRead(async (adapter) => await adapter.retryCapture());
      if (!first.settled) {
        await this.flushCapture?.();
      }
    },

    async watcherStatus() {
      return await runRead(async (adapter) => await adapter.watcherStatus());
    },

    async listKeptCopies() {
      return await runRead(async (adapter) => await adapter.listKeptCopies(), {
        endRetriesAtQuit: true,
      });
    },

    async saveKeptCopy(id: number) {
      return await runMutation(async (adapter) => await adapter.saveKeptCopy(id));
    },

    async heldNoteChange(input) {
      return await runMutation(async (adapter) => await adapter.heldNoteChange(input));
    },

    async takeOutsideChange(path) {
      return await runMutation(async (adapter) => await adapter.takeOutsideChange(path));
    },

    async listRetainedCopies() {
      return await runRead(async (adapter) => await adapter.listRetainedCopies());
    },

    async deleteRetainedCopies(copies: readonly RetainedCopy[]) {
      return await runMutation(async (adapter) => await adapter.deleteRetainedCopies(copies));
    },

    readHistoryOperation: (input) => runRead((adapter) => adapter.readHistoryOperation(input)),
    readHistoryPage: (input) => runRead((adapter) => adapter.readHistoryPage(input)),
    duplicateFileUnderHold: (input) =>
      runMutation((adapter) => adapter.duplicateFileUnderHold(input)),
    holdCapture: async (input) =>
      await runMutation(async (adapter) => await adapter.holdCapture(input)),

    renewCapture: async (holdId: string) =>
      await runMutation(async (adapter) => await adapter.renewCapture(holdId)),

    releaseCapture: async (holdId: string) =>
      await runMutation(async (adapter) => await adapter.releaseCapture(holdId)),

    moveFileUnderHold: async (input: { holdId: string; fromPath: string; toPath: string }) =>
      await runMutation(async (adapter) => await adapter.moveFileUnderHold(input)),
    replaceFile: (input) => runMutation((adapter) => adapter.replaceFile(input)),
    materializeHeads: (files) => runMutation((adapter) => adapter.materializeHeads(files)),
    readBinaryFileUpTo: (input) => runRead((adapter) => adapter.readBinaryFileUpTo(input)),
    largeFiles: () => runRead((adapter) => adapter.largeFiles()),
    trackLargeFile: (input) => runMutation((adapter) => adapter.trackLargeFile(input)),

    async setCaptureAuthor(author: Extract<MomentWriteAuthor, { kind: "agent" }> | null) {
      const desired = author === null ? null : captureAuthor(author);
      await runMutation(async (adapter) => {
        await adapter.setCaptureAuthor(desired);
      });
      // Reopen replay is a cache of daemon-accepted state, not caller intent.
      // Remember only after the mutation succeeds.
      if (workspace.shareMount !== true) {
        sessions.rememberCaptureAuthor(workspace, desired);
      }
    },

    close: async () => await sessions.closeWorkspace(workspace),
  } satisfies CaptureVersionedTextStore;

  const secretStore = {
    async writeSecretFile(input: Parameters<SecretFileStore["writeSecretFile"]>[0]) {
      return await runRawMutation(async (adapter) => {
        const result = await adapter.writeSecretFile({
          ...input,
          metadata: adapterMetadata(input.metadata),
        });
        return {
          changed: result.changed,
          ...(result.moment ? { moment: secretMomentFromWire(result.moment) } : {}),
        };
      });
    },
    async deleteSecretFile(input: Parameters<SecretFileStore["deleteSecretFile"]>[0]) {
      return await runRawMutation(async (adapter) => {
        const result = await adapter.deleteSecretFile({
          ...input,
          metadata: adapterMetadata(input.metadata),
        });
        return {
          moment: result.moment === null ? null : secretMomentFromWire(result.moment),
        };
      });
    },
    listSecretFiles: (input: Parameters<SecretFileStore["listSecretFiles"]>[0]) =>
      runRawRead(async (adapter) => await adapter.listSecretFiles(input)),
    async getSecretMoment(input: Parameters<SecretFileStore["getSecretMoment"]>[0]) {
      const moment = await runRawRead(async (adapter) => await adapter.getSecretMoment(input));
      return moment === null ? null : secretMomentFromWire(moment);
    },
    forkVersion: (input: Parameters<SecretFileStore["forkVersion"]>[0]) =>
      runRawMutation(async (adapter) => await adapter.forkVersion(input)),
    compareSecretFileVersions: (
      input: Parameters<SecretFileStore["compareSecretFileVersions"]>[0],
    ) => runRawRead(async (adapter) => await adapter.compareSecretFileVersions(input)),
    applySecretFileFromVersion: (
      input: Parameters<SecretFileStore["applySecretFileFromVersion"]>[0],
    ) =>
      runRawMutation(async (adapter) => {
        const result = await adapter.applySecretFileFromVersion(input);
        return {
          changed: result.changed,
          diverged: result.diverged,
          ...(result.moment ? { moment: secretMomentFromWire(result.moment) } : {}),
        };
      }),
    restoreSecretFileToBeforeMoment: (
      input: Parameters<SecretFileStore["restoreSecretFileToBeforeMoment"]>[0],
    ) =>
      runRawMutation(
        async (adapter) =>
          await adapter.restoreSecretFileToBeforeMoment({
            ...input,
            metadata: adapterMetadata(input.metadata),
          }),
      ),
    materializeSecretFile: (input: Parameters<SecretFileStore["materializeSecretFile"]>[0]) =>
      runRawRead(async (adapter) => await adapter.materializeSecretFile(input)),
    secretTextRecorded: (input: Parameters<SecretFileStore["secretTextRecorded"]>[0]) =>
      runRawRead(async (adapter) => await adapter.secretTextRecorded(input)),
    secretFileSetAside: (input: Parameters<SecretFileStore["secretFileSetAside"]>[0]) =>
      runRawRead(async (adapter) => await adapter.secretFileSetAside(input)),
    close: async () => await sessions.closeWorkspace(workspace),
  } satisfies SecretFileStore;

  return { store, secretStore };
}
