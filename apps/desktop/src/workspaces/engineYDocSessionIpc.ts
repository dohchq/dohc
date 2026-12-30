import { isTypingSessionUnresolved } from "./outageTypingRecovery";
import { SharedDocumentWaitingError } from "../ipc/sharedDocumentOpenState";
import {
  DOCUMENT_TOO_DENSE_WORDS,
  isCaptureFileHeldRefusal,
  isUnanswered,
} from "../ipc/errorWords";
import { sameArtifactAssetDescriptor } from "../renderer/excalidrawAssets";
import { engineSaveState } from "./engineYDocSaveState";
import { DOCUMENT_PROJECTION_DEADLINE_MS } from "./documentProjection";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { validateUserWritePath } from "@dohc/workspace-core";
import {
  SECRET_READ_DENIED_REASON,
  classifyEngineFilePathForRead,
} from "@dohc/security-contract/engine-path-floor";
import {
  liveDocumentKindForPath,
  type LiveDocumentKind,
} from "@dohc/workspace-contracts/live-documents";
import { SKETCH_SAVE_DELAY_MS } from "@dohc/workspace-contracts/save-state";
import {
  isNoteFormatOneLiveRefusal,
  isNoteFormatOneWaitingRefusal,
  isOwnerOutboxFrozenRefusal,
  isRestoreFencedRefusal,
  isYdocArtifactAssetsInvalidRefusal,
  isYdocAuthorCapacityRefusal,
  YdocOwnerDraftPendingError,
  type ArtifactAssetDescriptor,
  type ChangeAttributionWire,
  type YdocDeliveredHead,
} from "@dohc/workspace-engine-client";
import { isEngineWorkspaceOpenRefusedError } from "@dohc/workspace-engine-client/daemon";
import { YDOC_PENDING_MAX_RECORDS } from "@dohc/workspace-engine-client/ydoc-limits";
import * as Y from "yjs";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import { windowShowsWorkspace } from "../window/workspaceWindowReuse";

import {
  AcknowledgeEngineYDocLineageReplacementPayload,
  AcknowledgeEngineYDocLineageReplacementResult,
  ApplyEngineYDocUpdatePayload,
  ApplyEngineYDocUpdateResult,
  CloseEngineYDocSessionPayload,
  EngineYDocLineageReplacementEvent,
  EngineYDocRemoteUpdateEvent,
  EngineYDocSaveStateEvent,
  EngineYDocOwnerHandoff,
  OpenEngineYDocSessionPayload,
  OpenEngineYDocSessionResult,
  ReadEngineYDocArtifactAssetPayload,
  ReadEngineYDocArtifactAssetResult,
  RetryEngineYDocSavePayload,
  type AddEngineYDocImagePayload,
  type AddEngineYDocImageResult,
  type AcknowledgeEngineYDocLineageReplacementPayload as AcknowledgePayload,
  type AcknowledgeEngineYDocLineageReplacementResult as AcknowledgeResult,
  type ApplyEngineYDocUpdatePayload as ApplyUpdatePayload,
  type ApplyEngineYDocUpdateResult as ApplyUpdateResult,
  type CloseEngineYDocSessionPayload as ClosePayload,
  type OpenEngineYDocSessionPayload as OpenPayload,
  type OpenEngineYDocSessionResult as OpenResult,
  type ReadEngineYDocArtifactAssetPayload as ReadArtifactPayload,
  type ReadEngineYDocArtifactAssetResult as ReadArtifactResult,
  type RetryEngineYDocSavePayload as RetrySavePayload,
  type RetryEngineYDocSaveResult as RetrySaveResult,
  type ReadOnlyTransitionCause,
  type SaveFailureReason,
} from "../ipc/bridgeContract";
import { isPrivacyDenial } from "./privacyDenial";
import { CHANNELS, type EngineYDocSaveStateName } from "../ipc/channels";
import {
  createEngineYDocSaveSeqState,
  noteLocalEdit,
  noteSettleOutcome,
  noteSettleStart,
  type EngineYDocSaveSeqState,
} from "./engineYDocSaveSeq";
import {
  EngineYDocSessionOwner,
  type EngineYDocSessionOutbound,
  type EngineYDocSessionReleaseOutcome,
} from "./engineYDocSessionOwner";
import type { WorkspaceFileMutationYDocPort } from "./workspaceFileMutationOwner";
import {
  YDocSessionClosedError,
  type WorkspaceEngineYDocProviderSession,
} from "./restartSafeYDocSession";
import {
  YDocPathNotInVersionError,
  YDocRemovalInProgressError,
  YDocOutsideWriteWaitingError,
  YDocSessionUnreleasedError,
  isConflictStaleTargetCause,
  isVolumeSharesNewFilesCause,
  isDocumentTooDenseCause,
  type EngineYDocSaveEvent,
  type WorkspaceEngineCapture,
  type WorkspaceEngineYDocOpenedSession,
} from "./workspaceEngineCapture";

// Main records each editor update as one engine row. While the server has
// paused a note's live editing, each row becomes one delivery at Resume, and
// the relay takes about one a second. An update per keystroke left thousands
// waiting. The editor gathers up to a second of typing per update for such a
// note instead, and sends what it gathered at once when the note closes or
// the app quits. Every other note sends each update at once, so a crash
// loses no more of it than before.
const PAUSED_TYPING_BATCH_MS = 1_000;
// Saving a note to its file holds the engine, and typing that arrives
// meanwhile is recorded only when the save ends. Updates a second apart would
// let the usual 0.8 s pause start that save mid-typing, so a paused note waits
// for a gathered second plus that pause.
const PAUSED_SAVE_DELAY_MS = 2_000;

/** The session holds no claim yet, and every binding names one. */
class OwnerClaimNotLearned extends Error {
  constructor(readonly resync: () => Promise<void>) {
    super("The open document has not learned its sync claim yet.");
  }
}

export interface EngineYDocIpcSender {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
  once(event: "destroyed", listener: () => void): this;
}

// A shared view's named live provider settles on its host: it has no
// settleNow, and savedToHost waits until the host holds its edits. A local
// capture's provider has settleNow.
export type EngineYDocSessionProvider = Omit<WorkspaceEngineYDocProviderSession, "settleNow"> & {
  liveWritable?(): boolean;
  settleNow?: WorkspaceEngineYDocProviderSession["settleNow"];
  savedToHost?(): Promise<void>;
  lineageAtOpen?: WorkspaceEngineYDocOpenedSession["lineageAtOpen"];
};
export interface EngineYDocSessionCapture {
  waitForAdmission?(path: string, signal: AbortSignal): Promise<boolean>;
  saveDeletedFileAgain?(path: string): Promise<boolean>;
  openYDocSession(
    input: Omit<Parameters<WorkspaceEngineCapture["openYDocSession"]>[0], "onSaveState"> & {
      onSaveState?: (
        state: EngineYDocSaveStateName,
        token: number,
        event: EngineYDocSaveEvent,
        authorCapacity?: boolean,
        readOnlyCause?: ReadOnlyTransitionCause,
        failure?: unknown,
        secret?: import("../ipc/bridgeContract").EngineYDocSaveStateEvent["secret"],
      ) => void;
    },
  ): Promise<EngineYDocSessionProvider>;
}

type SharedAdmissionWait = { cancel: AbortController; authorityId: symbol; generation: number };

interface EngineYDocWorkspace {
  workspaceId: string;
  rootPath: string;
  attachmentId: symbol;
}

export interface EngineYDocRendererSession {
  readonly workspaceId: string;
  readonly attachmentId: symbol;
  readonly generation: number;
  isCurrent(): boolean;
}

interface EngineYDocSessionIpcOptions {
  sessionFor: (sender: EngineYDocIpcSender) => EngineYDocRendererSession | undefined;
  authorities: Parameters<typeof windowShowsWorkspace>[2];
  acquireWorkspace: (workspaceId: string) => {
    workspace: EngineYDocWorkspace;
    assertCurrent(): void;
    release(): void;
  };
  captureFor: (workspace: EngineYDocWorkspace) => EngineYDocSessionCapture | null;
  ensureCaptureFor: (workspace: EngineYDocWorkspace) => Promise<void>;
  isSharedView: (workspace: EngineYDocWorkspace) => boolean;
  // An edit landed, or an editor's note started or stopped waiting for the
  // server, so the notes whose files trail their text may have changed.
  onPendingShareMayChange?: (workspaceId: string) => void;
  sharedCaptureFor?: (workspace: EngineYDocWorkspace) => Promise<EngineYDocSessionCapture | null>;
  // A shared note's current text when no editor holds it, edits still on
  // their way to the server included. Null for a note that is not shared.
  ownerDraftState?: (workspace: EngineYDocWorkspace, path: string) => Promise<Uint8Array | null>;
  resolveDocumentPath: (
    workspace: EngineYDocWorkspace,
    path: string,
    access: "read" | "write",
  ) => Promise<string | null>;
  onError: (message: string, error?: unknown) => void;
  /** dohc refused an edit to `path` because its queue for the server takes no more. */
  onLiveEditsPaused?: (workspaceId: string, path: string) => void;
  /** An agent's edit reached an open editor. History has it only once the page settles. */
  onAgentEditShown?: (workspaceId: string, path: string) => void;
  /** The server has paused live editing of this note until its owner resumes it. */
  livePaused?: (
    workspaceId: string,
    binding: { readonly objectId: string; readonly lineageClaimId: string },
  ) => boolean;
  /** The owner opened a document of their own workspace in an editor here, not a shared view's, that the engine holds an owner binding for. */
  onOwnerOpened?: (workspaceId: string, path: string) => void;
  // An owner's edit of a shared note is in its queue for the server.
  onOwnerEdit?: (workspaceId: string) => void;
  releaseIdleLiveHosting?: (workspace: EngineYDocWorkspace, path: string) => Promise<boolean>;
  /** The person typing on this computer: the account, or this installation's id when signed out. */
  localPersonId: () => string;
}

// Why the file refuses writes. The engine names a volume that adds sharing
// permissions to new files; otherwise the file is checked. The engine refuses
// a save over a file that is gone, so a missing file with that refusal was
// deleted outside dohc. A shared view's file is its host's, so only a local
// file says so. A file that cannot be checked names no reason. A note too
// dense to check is refused whatever the file allows.
function saveFailureReason(
  absolutePath: string,
  failure: unknown,
  shared: boolean,
): SaveFailureReason {
  if (isDocumentTooDenseCause(failure)) return "document-too-dense";
  if (isVolumeSharesNewFilesCause(failure)) return "volume-shares-new-files";
  try {
    accessSync(absolutePath, fsConstants.W_OK);
    return null;
  } catch (error) {
    if (isPrivacyDenial(error)) return "privacy-denied";
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return !shared && isConflictStaleTargetCause(failure) ? "deleted" : null;
    return code === "EACCES" || code === "EPERM" ? "read-only" : null;
  }
}

interface SessionEvent {
  readOnlyCause?: ReadOnlyTransitionCause;
  authorCapacity?: boolean;
  saveFailure?: import("../ipc/bridgeContract").EngineYDocSaveStateEvent["saveFailure"];
  editRefusal?: import("../ipc/bridgeContract").EngineYDocSaveStateEvent["editRefusal"];
  changedOutside?: import("../ipc/bridgeContract").EngineYDocSaveStateEvent["changedOutside"];
  textRemoved?: import("../ipc/bridgeContract").EngineYDocSaveStateEvent["textRemoved"];
  secret?: import("../ipc/bridgeContract").EngineYDocSaveStateEvent["secret"];
  state: EngineYDocSaveStateName;
  seq: number;
}

// An update for the renderer and, when the engine sent one, the head it was read with.
interface RemoteDelivery {
  update: Uint8Array;
  head?: YdocDeliveredHead;
}

interface LineageReplacement {
  update: Uint8Array;
  recoveredPaths: string[];
  artifactAssets: readonly ArtifactAssetDescriptor[];
  head?: YdocDeliveredHead;
}

interface EngineYDocIpcOwnedSession {
  readonly readOnlyCause: ReadOnlyTransitionCause;
  ownerHandoff?: { ready(): void; end(error: unknown): void; done: Promise<void> };
  workspace: EngineYDocWorkspace;
  provider: EngineYDocSessionProvider;
  saveSeq: EngineYDocSaveSeqState;
  artifactAssetsById: Map<string, ArtifactAssetDescriptor>;
  retiredArtifactAssets: ArtifactAssetDescriptor[];
  // The canonical document path this session was opened for.
  path: string;
  deleted: boolean;
  // Another object took this document's path. Implies `deleted`: the
  // session is gone from this path either way, only the reason differs.
  objectChanged: boolean;
  emit: (event: SessionEvent) => void;
  // Sends an update that did not come from this editor to its Y.Doc.
  show(update: Uint8Array): void;
  markDeleted(): void;
  // The file was deleted outside dohc. The session stays, so Save it again
  // can write it back.
  noteDeletedOutside(): void;
  noteMovedOutside(): Promise<void>;
  noteEditReceived(seq: number): void;
  hasQueuedTyping(): boolean;
  isClean(): boolean;
  close: WorkspaceEngineYDocProviderSession["close"];
}

// One renderer session, as it delivers its updates in order.
function arrivalSource(sender: EngineYDocIpcSender, sessionId: string): string {
  return `${sender.id}\u0000${sessionId}`;
}

interface Arrival {
  readonly person: string;
  // The renderer session that last sent it.
  readonly source: string;
}

/**
 * The person behind each renderer update: main's account when the update
 * first arrived. An update is its document, request id, and bytes, so a retry
 * keeps its person across the document's owned sessions, and a request id
 * sent with other bytes is another update, named when it arrives.
 *
 * A renderer session delivers its batches in order and sends the next only
 * once main's acceptance of the last one reached it, so its next update proves
 * its earlier ones need no person here. Any it abandoned are never sent again.
 * What a renderer leaves behind when it goes, a closed or reloaded session's
 * last update included, is bounded per workspace attachment and goes with it.
 * The records are all there is: nothing else is kept per renderer session.
 */
class EngineYDocArrivals {
  readonly #byAuthority = new Map<symbol, Map<string, Arrival>>();

  person(
    input: {
      authorityId: symbol;
      path: string;
      source: string;
      requestId: string;
      update: Uint8Array;
    },
    current: () => string,
  ): string {
    let arrivals = this.#byAuthority.get(input.authorityId);
    if (!arrivals) {
      arrivals = new Map();
      this.#byAuthority.set(input.authorityId, arrivals);
    }
    const key = `${input.path}\u0000${input.requestId}\u0000${createHash("sha256").update(input.update).digest("hex")}`;
    // This session's other updates were acknowledged or abandoned.
    for (const [earlier, arrival] of arrivals) {
      if (earlier !== key && arrival.source === input.source) arrivals.delete(earlier);
    }
    const known = arrivals.get(key);
    if (known) {
      // Still being retried, so the bound reaches it last.
      arrivals.delete(key);
      arrivals.set(key, { person: known.person, source: input.source });
      return known.person;
    }
    const person = current();
    arrivals.set(key, { person, source: input.source });
    if (arrivals.size > YDOC_PENDING_MAX_RECORDS) arrivals.delete(arrivals.keys().next().value!);
    return person;
  }

  retireAuthority(authorityId: symbol): void {
    this.#byAuthority.delete(authorityId);
  }

  clear(): void {
    this.#byAuthority.clear();
  }
}

/**
 * The edit reached the document, and the call still fails: dohc could not
 * save it to the file yet, or someone removed the block it went into. Sending
 * the same edit again could apply it twice.
 */
export class LiveDocumentEditAppliedError extends Error {}

/**
 * Who a main-side document edit is recorded under. agentName is the name a
 * connected agent gave itself: a file write's moment shows it, and a live
 * edit does not record it yet.
 */
export interface LiveDocumentEditOrigin {
  actorOriginId?: string;
  agentName?: string;
  attribution: ChangeAttributionWire;
}

export interface LiveDocumentEdit {
  allowLossySourceSha256?: string;
  /** An append follows the new end of the note. It has no passage to relocate. */
  append?: boolean;
  workspaceId: string;
  /** Validated and normalized; resolved again to the path sessions use. */
  path: string;
  /**
   * The update that makes the edit against `state`, the document's encoded
   * current state, or null for no change. `keepBlocks` says someone may be
   * typing in the document. A concurrent change can require a second
   * projection against fresh state before either update is admitted.
   */
  change(
    state: Uint8Array,
    options: { keepBlocks: boolean; headSha256?: string | null; deadline?: number },
  ): Promise<Uint8Array | null>;
  /**
   * Throws when the document at the resolved `path` is a lossy note
   * (CONTEXT.md), whose next write would rewrite the parts dohc can't show.
   * It runs before any session opens or anything changes.
   */
  assertEditable(path: string): Promise<void>;
  origin: LiveDocumentEditOrigin;
}

/**
 * What an edit did. `warning` says the text is saved but someone may be
 * changing the same blocks: an editor holds the document, or it syncs to other
 * devices or share recipients. Their change can reach the document after the
 * edit and still combine with or remove its text, as between two people typing.
 */
export interface LiveDocumentEditOutcome {
  path: string;
  changed: boolean;
  warning?: string;
}

export const DOCUMENT_EDIT_SHARED_WARNING =
  "The edit is saved. Someone typing in the same place can still change or remove your text. " +
  "Read the document again to check the result.";

export interface LiveSessionEditTarget {
  workspaceId: string;
  path: string;
  kind: LiveDocumentKind;
  origin?: LiveDocumentEditOrigin;
  allowLossySourceSha256?: string;
  assertEditable?(path: string): Promise<void>;
}

/**
 * An edit against the session that holds a document. `held` says an editor
 * holds it, and `shared` that it is a shared view's page. `show` hands the
 * editor an applied update.
 */
export type LiveSessionEdit<T> = (
  provider: EngineYDocSessionProvider,
  path: string,
  session: {
    held: boolean;
    shared: boolean;
    hasQueuedTyping?(): boolean;
    assertSame(): void;
    show(update: Uint8Array): void;
  },
) => Promise<T>;

/** Main-side reads and edits of live documents, for doors other than the editor. */
export interface LiveDocumentSessions {
  /** `state` is the encoded Y.Doc an open editor holds, or null when none holds it. */
  readDocument(input: {
    workspaceId: string;
    path: string;
    kind?: LiveDocumentKind;
  }): Promise<{ path: string; state: Uint8Array | null }>;
  editDocument(input: LiveDocumentEdit): Promise<LiveDocumentEditOutcome>;
  editLiveDocument<T>(
    input: LiveSessionEditTarget,
    apply: LiveSessionEdit<T>,
  ): Promise<{ path: string; result: T }>;
  /** A shared view's note, opened through its live session on the server. The caller closes it. */
  openSharedDocument(workspaceId: string, path: string): Promise<EngineYDocSessionProvider>;
}

type EngineYDocIpcSessionOwner = EngineYDocSessionOwner<
  EngineYDocIpcSender,
  EngineYDocIpcOwnedSession,
  SessionEvent,
  RemoteDelivery,
  LineageReplacement
>;

type SessionOutbound = EngineYDocSessionOutbound<
  EngineYDocIpcSender,
  SessionEvent,
  RemoteDelivery,
  LineageReplacement
>;

interface DocumentReservationState {
  openings: number;
  mutations: number;
  tail: Promise<void>;
}

class LiveDocumentOwnedError extends Error {
  constructor() {
    super("The engine owns this live document. Close its editor before writing the file directly.");
    this.name = "LiveDocumentOwnedError";
  }
}

/** Atomic admission shared by canonical Y.Doc opens and direct mutations. */
class DocumentMutationReservations {
  readonly #states = new Map<symbol, Map<string, DocumentReservationState>>();

  async reserveOpen(authorityId: symbol, path: string): Promise<() => void> {
    const state = this.#state(authorityId, path);
    const admittedMutations = state.tail;
    state.openings += 1;
    await admittedMutations;
    return () => {
      state.openings -= 1;
      this.#deleteIdle(authorityId, path, state);
    };
  }

  runMutation<T>(
    authorityId: symbol,
    path: string,
    ownsDocument: () => boolean,
    mutation: () => Promise<T>,
  ): Promise<T> {
    const state = this.#state(authorityId, path);
    if (state.openings > 0 || ownsDocument()) {
      this.#deleteIdle(authorityId, path, state);
      return Promise.reject(new LiveDocumentOwnedError());
    }
    state.mutations += 1;
    const previous = state.tail;
    const { promise: turn, resolve: releaseTurn } = Promise.withResolvers<void>();
    state.tail = previous.then(() => turn);
    return previous
      .then(async () => {
        if (ownsDocument()) throw new LiveDocumentOwnedError();
        return mutation();
      })
      .finally(() => {
        releaseTurn();
        state.mutations -= 1;
        this.#deleteIdle(authorityId, path, state);
      });
  }

  #state(authorityId: symbol, key: string): DocumentReservationState {
    let byPath = this.#states.get(authorityId);
    if (!byPath) {
      byPath = new Map();
      this.#states.set(authorityId, byPath);
    }
    const state = byPath.get(key) ?? {
      openings: 0,
      mutations: 0,
      tail: Promise.resolve(),
    };
    byPath.set(key, state);
    return state;
  }

  #deleteIdle(authorityId: symbol, key: string, state: DocumentReservationState): void {
    if (state.openings !== 0 || state.mutations !== 0) return;
    const byPath = this.#states.get(authorityId);
    if (byPath?.get(key) === state) byPath.delete(key);
    if (byPath?.size === 0) this.#states.delete(authorityId);
  }
}

class EngineYDocSessionIpc implements LiveDocumentSessions {
  readonly #sessionFor: EngineYDocSessionIpcOptions["sessionFor"];
  readonly #authorities: EngineYDocSessionIpcOptions["authorities"];
  readonly #acquireWorkspace: EngineYDocSessionIpcOptions["acquireWorkspace"];
  readonly #captureFor: EngineYDocSessionIpcOptions["captureFor"];
  readonly #ensureCaptureFor: EngineYDocSessionIpcOptions["ensureCaptureFor"];
  readonly #sharedCaptureFor: EngineYDocSessionIpcOptions["sharedCaptureFor"];
  readonly #isSharedView: EngineYDocSessionIpcOptions["isSharedView"];
  readonly #ownerDraftState: EngineYDocSessionIpcOptions["ownerDraftState"];
  readonly #onPendingShareMayChange: EngineYDocSessionIpcOptions["onPendingShareMayChange"];
  readonly #resolveDocumentPath: EngineYDocSessionIpcOptions["resolveDocumentPath"];
  readonly #onError: EngineYDocSessionIpcOptions["onError"];
  readonly #onLiveEditsPaused: EngineYDocSessionIpcOptions["onLiveEditsPaused"];
  readonly #onAgentEditShown: EngineYDocSessionIpcOptions["onAgentEditShown"];
  readonly #livePaused: EngineYDocSessionIpcOptions["livePaused"];
  readonly #onOwnerOpened: EngineYDocSessionIpcOptions["onOwnerOpened"];
  readonly #onOwnerEdit: EngineYDocSessionIpcOptions["onOwnerEdit"];
  readonly #releaseIdleLiveHosting: EngineYDocSessionIpcOptions["releaseIdleLiveHosting"];
  readonly #localPersonId: EngineYDocSessionIpcOptions["localPersonId"];
  readonly #arrivals = new EngineYDocArrivals();
  readonly #admissionWaits = new Map<EngineYDocIpcSender, Map<string, SharedAdmissionWait>>();
  readonly #admissionSenders = new WeakSet<EngineYDocIpcSender>();
  readonly #owner: EngineYDocIpcSessionOwner;
  readonly #documentReservations: DocumentMutationReservations;
  // One main-side edit at a time per document. Each edit reads the document's
  // state when its turn comes, so a second edit matches against the first
  // one's result instead of the state both started from.
  readonly #documentEdits = new Map<string, Promise<unknown>>();
  readonly #fileMutationPort: WorkspaceFileMutationYDocPort;

  constructor(options: EngineYDocSessionIpcOptions) {
    this.#sessionFor = options.sessionFor;
    this.#authorities = options.authorities;
    this.#acquireWorkspace = options.acquireWorkspace;
    this.#captureFor = options.captureFor;
    this.#ensureCaptureFor = options.ensureCaptureFor;
    this.#isSharedView = options.isSharedView;
    this.#onPendingShareMayChange = options.onPendingShareMayChange;
    this.#sharedCaptureFor = options.sharedCaptureFor;
    this.#ownerDraftState = options.ownerDraftState;
    this.#resolveDocumentPath = options.resolveDocumentPath;
    this.#onError = options.onError;
    this.#onLiveEditsPaused = options.onLiveEditsPaused;
    this.#onAgentEditShown = options.onAgentEditShown;
    this.#livePaused = options.livePaused;
    this.#onOwnerOpened = options.onOwnerOpened;
    this.#onOwnerEdit = options.onOwnerEdit;
    this.#releaseIdleLiveHosting = options.releaseIdleLiveHosting;
    this.#localPersonId = options.localPersonId;
    this.#documentReservations = new DocumentMutationReservations();
    this.#owner = new EngineYDocSessionOwner({
      onOutbound: (outbound) => this.#send(outbound),
      onReleaseFailed: ({ path, error }) => {
        this.#onError(
          `[desktop] engine Y.Doc session close failed for ${path}; ` +
            "the engine may still hold the document, so it stays read-only until a retry releases it.",
          error,
        );
      },
    });
    const fileMutationPort: WorkspaceFileMutationYDocPort = {
      withDocumentUnowned: (authorityId, path, mutation) =>
        this.#documentReservations.runMutation(
          authorityId,
          path,
          () => this.#owner.ownsDocument(authorityId, path),
          mutation,
        ),
      markDeletedUnderPath: (authorityId, pathOrPrefix) => {
        this.#owner.forEachSessionUnderPath(authorityId, pathOrPrefix, (session) =>
          session.markDeleted(),
        );
      },
    };
    this.#fileMutationPort = Object.freeze(fileMutationPort);
  }

  async open(sender: EngineYDocIpcSender, payload: OpenPayload): Promise<OpenResult> {
    const input = OpenEngineYDocSessionPayload.parse(payload);
    const rendererSession = this.#sessionFor(sender);
    if (
      !rendererSession ||
      rendererSession.workspaceId !== input.workspaceId ||
      !rendererSession.isCurrent()
    ) {
      return unavailableOpen();
    }
    // Only a window that shows the workspace as it is open now opens its
    // documents. A window left from before Forget shows them as unavailable,
    // not in the plain editor, because it can't save them.
    if (!windowShowsWorkspace(rendererSession, input.workspaceId, this.#authorities)) {
      return unavailableOpen({ documentUnavailable: true });
    }
    const authority = this.#acquireWorkspace(input.workspaceId);
    try {
      return await this.#openWithAuthority(sender, input, authority, rendererSession);
    } finally {
      authority.release();
    }
  }

  async #openWithAuthority(
    sender: EngineYDocIpcSender,
    input: OpenPayload,
    authority: ReturnType<EngineYDocSessionIpcOptions["acquireWorkspace"]>,
    rendererSession: EngineYDocRendererSession,
  ): Promise<OpenResult> {
    const workspace = authority.workspace;
    authority.assertCurrent();
    if (!rendererSession.isCurrent()) return unavailableOpen();
    if (this.#isSharedView(workspace) && !this.#sharedCaptureFor) return unavailableOpen();
    const validatedPath = validateUserWritePath(input.path);
    if (!validatedPath.ok) return unavailableOpen();
    const requestedSpellingKind = liveDocumentKindForPath(validatedPath.normalized);
    const generation = rendererSession.generation;
    let canonicalPath: string | null;
    try {
      canonicalPath = await this.#resolveDocumentPath(workspace, validatedPath.normalized, "write");
    } catch (error) {
      this.#onError(
        `[desktop] engine Y.Doc open could not resolve ${validatedPath.normalized}:`,
        error,
      );
      return requestedSpellingKind === null
        ? unavailableOpen()
        : unavailableOpen({ documentUnavailable: true });
    }
    if (
      !rendererSession.isCurrent() ||
      (this.#isSharedView(workspace) && !this.#sharedCaptureFor)
    ) {
      return unavailableOpen();
    }
    if (canonicalPath === null) {
      return requestedSpellingKind === null
        ? unavailableOpen()
        : unavailableOpen({ documentUnavailable: true });
    }
    const canonicalKind = liveDocumentKindForPath(canonicalPath);
    if (requestedSpellingKind !== canonicalKind) {
      return unavailableOpen({ documentUnavailable: true });
    }
    if (canonicalKind === null) return unavailableOpen();
    if (
      this.#isSharedView(workspace) &&
      (canonicalKind !== "richdoc" || !/\.md$/i.test(canonicalPath))
    )
      return unavailableOpen();
    const releaseOpening = await this.#documentReservations.reserveOpen(
      workspace.attachmentId,
      canonicalPath,
    );
    try {
      authority.assertCurrent();
      return await this.#openReserved(
        sender,
        input,
        workspace,
        canonicalPath,
        validatedPath.normalized,
        canonicalKind,
        authority,
        rendererSession,
        generation,
      );
    } finally {
      releaseOpening();
    }
  }

  async #openReserved(
    sender: EngineYDocIpcSender,
    input: OpenPayload,
    workspace: EngineYDocWorkspace,
    canonicalPath: string,
    requestedPath: string,
    documentKind: NonNullable<ReturnType<typeof liveDocumentKindForPath>>,
    authority: ReturnType<EngineYDocSessionIpcOptions["acquireWorkspace"]>,
    rendererSession: EngineYDocRendererSession,
    generation: number,
  ): Promise<OpenResult> {
    const shared = this.#isSharedView(workspace);
    let capture: EngineYDocSessionCapture | null;
    if (shared && this.#sharedCaptureFor) {
      try {
        capture = (await this.#sharedCaptureFor?.(workspace)) ?? null;
      } catch (error) {
        return unavailableOpen(
          error instanceof SharedDocumentWaitingError
            ? { sharedWaiting: error.waiting }
            : { liveHostUnavailable: true },
        );
      }
      authority.assertCurrent();
      if (!capture || !rendererSession.isCurrent())
        return unavailableOpen({ liveHostUnavailable: true });
    } else capture = this.#captureFor(workspace);
    if (!capture) {
      try {
        await this.#ensureCaptureFor(workspace);
      } catch (error) {
        this.#onError(
          `[desktop] engine Y.Doc open could not open the workspace activity for ${canonicalPath}:`,
          error,
        );
      }
      authority.assertCurrent();
      // Window loading now overlaps the daemon handshake. The await above can
      // span a reload, and a retired renderer must never acquire its session.
      if (!rendererSession.isCurrent()) {
        return unavailableOpen();
      }
      capture = this.#captureFor(workspace);
      if (!capture) return unavailableOpen();
    }

    let currentPath: string | null;
    try {
      currentPath = await this.#resolveDocumentPath(workspace, requestedPath, "write");
    } catch (error) {
      this.#onError(`[desktop] engine Y.Doc open could not recheck ${canonicalPath}:`, error);
      return unavailableOpen({ documentUnavailable: true });
    }
    authority.assertCurrent();
    if (currentPath === null || currentPath !== canonicalPath) {
      return unavailableOpen({ documentUnavailable: true });
    }
    if (
      !rendererSession.isCurrent() ||
      this.#isSharedView(workspace) !== shared ||
      (this.#isSharedView(workspace) && !this.#sharedCaptureFor)
    ) {
      return unavailableOpen();
    }
    const opened = await this.#owner.open({
      sender,
      generation,
      sessionId: input.sessionId,
      workspaceId: workspace.workspaceId,
      authorityId: workspace.attachmentId,
      path: canonicalPath,
      openSession: async (signals) => {
        const saveSeq = createEngineYDocSaveSeqState();
        let lastEvent: SessionEvent | null = null;
        let lastSaveState: EngineYDocSaveStateName | null = null;
        let confirmedSavedSeq = 0;
        let highestReceivedSeq = 0;
        let retiredThrough = 0;
        let currentReadOnlyCause: ReadOnlyTransitionCause = "reconnecting";
        let pendingShare = false;
        const emit = (event: SessionEvent): void => {
          if (
            lastEvent?.state === event.state &&
            (event.state === "settling" || lastEvent.seq === event.seq) &&
            lastEvent.saveFailure?.reason === event.saveFailure?.reason &&
            lastEvent.saveFailure?.unanswered === event.saveFailure?.unanswered &&
            lastEvent.authorCapacity === event.authorCapacity &&
            lastEvent.readOnlyCause === event.readOnlyCause &&
            lastEvent.changedOutside?.unsaved === event.changedOutside?.unsaved &&
            lastEvent.editRefusal?.requestId === event.editRefusal?.requestId &&
            lastEvent.editRefusal?.message === event.editRefusal?.message &&
            lastEvent.secret === event.secret
          )
            return;
          signals.emit(event);
          lastEvent = event;
        };
        let delivery: "pending" | "active" | "discarded" = "pending";
        const pending: Array<() => void> = [];
        const publish = (send: () => void): void => {
          if (delivery === "active") send();
          else if (delivery === "pending") pending.push(send);
        };
        let provider: EngineYDocSessionProvider;
        let recordWriteHeld: () => boolean = () => false;
        let markObjectChanged: () => void = () => undefined;
        try {
          const openInput: Parameters<EngineYDocSessionCapture["openYDocSession"]>[0] = {
            ...(!shared && input.allowLossySourceSha256
              ? { allowLossySourceSha256: input.allowLossySourceSha256 }
              : {}),
            path: canonicalPath,
            contentKind: documentKind,
            assertRecordWritable: () => {
              if (recordWriteHeld())
                throw new Error(
                  `dohc is handing ${canonicalPath} to its live session, and nothing changed. Try again.`,
                );
            },
            onOwnerEditQueued: () => this.#onOwnerEdit?.(workspace.workspaceId),
            onEditRefused: (requestId, message, paused) => {
              lastSaveState = "error";
              if (paused) this.#onLiveEditsPaused?.(workspace.workspaceId, canonicalPath);
              publish(() =>
                emit({
                  state: "error",
                  seq: saveSeq.dirtySeq,
                  editRefusal: {
                    workspaceId: workspace.workspaceId,
                    path: canonicalPath,
                    requestId,
                    message,
                  },
                }),
              );
            },
            onSaveState: (state, token, event, authorCapacity, readOnlyCause, failure, secret) => {
              lastSaveState = state;
              if (state === "read-only") currentReadOnlyCause = readOnlyCause ?? "reconnecting";
              if (
                !shared &&
                (state === "pending-share" || state === "saved-to-host" || state === "saved") &&
                (state === "pending-share") !== pendingShare
              ) {
                pendingShare = state === "pending-share";
                this.#onPendingShareMayChange?.(workspace.workspaceId);
              }
              const seq =
                event === "start"
                  ? noteSettleStart(saveSeq, token)
                  : event === "outcome"
                    ? noteSettleOutcome(saveSeq, token)
                    : 0;
              if (event === "outcome" && (state === "saved" || state === "saved-to-host")) {
                if (seq > confirmedSavedSeq) confirmedSavedSeq = seq;
              }
              // A settle that could not write the file. The reason check is
              // one or two access calls, made only on a failure, so the notice
              // can name it.
              const saveFailure =
                state === "error" && event === "outcome" && !authorCapacity
                  ? {
                      reason: saveFailureReason(
                        join(workspace.rootPath, canonicalPath),
                        failure,
                        shared,
                      ),
                      ...(isUnanswered(failure) ? { unanswered: true as const } : {}),
                    }
                  : undefined;
              publish(() =>
                emit({
                  state,
                  seq,
                  ...(authorCapacity ? { authorCapacity: true } : {}),
                  ...(readOnlyCause ? { readOnlyCause } : {}),
                  ...(saveFailure ? { saveFailure } : {}),
                  ...(secret !== undefined ? { secret } : {}),
                }),
              );
            },
            onRemoteUpdate: (update, head) => {
              publish(() => signals.remoteUpdate({ update, ...(head ? { head } : {}) }));
            },
            onLineageReplaced: (update, recoveredPaths, head) => {
              // Queued updates to the retired document may never arm a save.
              // Discard them from the typing check only, never certify a save.
              retiredThrough = highestReceivedSeq;
              lastEvent = null;
              lastSaveState = "settling";
              publish(() =>
                signals.replaceLineage({
                  update,
                  recoveredPaths,
                  artifactAssets: provider.artifactAssets ?? [],
                  ...(head ? { head } : {}),
                }),
              );
            },
            onObjectChanged: () => {
              publish(() => markObjectChanged());
            },
            onReleased: () => signals.released(),
            // Each removal is its own notice, so it skips the repeat check
            // and leaves the last state as it was.
            onTextRemoved: (text) => {
              publish(() =>
                signals.emit({
                  state: lastEvent?.state ?? "settling",
                  seq: lastEvent?.seq ?? 0,
                  textRemoved: { text },
                }),
              );
            },
            onChangedOutside: (unsaved) => {
              lastSaveState = unsaved ? "changed-on-disk" : "saved";
              publish(() =>
                emit({
                  state: unsaved ? "changed-on-disk" : "saved",
                  seq: saveSeq.dirtySeq,
                  changedOutside: { unsaved },
                }),
              );
            },
          };
          provider = await capture.openYDocSession(openInput).catch(async (error: unknown) => {
            if (
              shared ||
              !isNoteFormatOneLiveRefusal(error) ||
              !(await this.#releaseIdleLiveHosting?.(workspace, canonicalPath))
            )
              throw error;
            return capture.openYDocSession(openInput);
          });
        } catch (error) {
          delivery = "discarded";
          pending.length = 0;
          throw error;
        }

        let goneWithNothingUnsaved = false;
        const owned: EngineYDocIpcOwnedSession = {
          get readOnlyCause() {
            return currentReadOnlyCause;
          },
          workspace,
          provider,
          saveSeq,
          artifactAssetsById: new Map(
            (provider.artifactAssets ?? []).map((descriptor) => [descriptor.id, descriptor]),
          ),
          retiredArtifactAssets: [],
          path: canonicalPath,
          deleted: false,
          objectChanged: false,
          emit,
          show: (update) => publish(() => signals.remoteUpdate({ update })),
          markDeleted() {
            owned.deleted = true;
            lastSaveState = "deleted";
            owned.emit({ state: "deleted", seq: owned.saveSeq.dirtySeq });
          },
          noteDeletedOutside() {
            // A shared view's host owns its files.
            if (owned.deleted || shared) return;
            // With nothing unsaved, History holds the whole page. Unsaved
            // edits keep the session, so Save it again can put the file back.
            if (owned.isClean()) {
              goneWithNothingUnsaved = true;
              return owned.markDeleted();
            }
            lastSaveState = "error";
            publish(() =>
              emit({ state: "error", seq: saveSeq.dirtySeq, saveFailure: { reason: "deleted" } }),
            );
          },
          async noteMovedOutside() {
            owned.noteDeletedOutside();
            // Capture records the move only once nothing holds the file at its
            // old path. A page with unsaved edits keeps it, to save it again.
            if (goneWithNothingUnsaved) await owned.provider.close();
          },
          noteEditReceived(seq: number) {
            if (seq > highestReceivedSeq) highestReceivedSeq = seq;
          },
          hasQueuedTyping: () => highestReceivedSeq > Math.max(retiredThrough, saveSeq.dirtySeq),
          isClean: () =>
            !owned.deleted &&
            !owned.objectChanged &&
            owned.ownerHandoff === undefined &&
            !shared &&
            owned.provider.ownerBound !== true &&
            !pendingShare &&
            owned.saveSeq.inFlight.size === 0 &&
            owned.saveSeq.dirtySeq === confirmedSavedSeq &&
            highestReceivedSeq <= confirmedSavedSeq &&
            (lastSaveState === null ||
              lastSaveState === "saved" ||
              lastSaveState === "saved-to-host"),
          close: (options) => {
            owned.ownerHandoff?.end(new Error("Owner session closed."));
            return provider.close(options);
          },
        };
        recordWriteHeld = () => owned.ownerHandoff !== undefined;
        markObjectChanged = () => {
          if (owned.objectChanged) return;
          owned.objectChanged = true;
          owned.deleted = true;
          owned.emit({ state: "object-changed", seq: owned.saveSeq.dirtySeq });
        };
        if (provider.contentKind === documentKind) {
          delivery = "active";
          for (const send of pending.splice(0)) send();
        } else {
          delivery = "discarded";
          pending.length = 0;
        }
        return owned;
      },
    });

    if (opened.kind === "opened") {
      const owned = opened.value;
      if (owned.provider.contentKind !== documentKind) {
        this.#onError(
          `[desktop] engine Y.Doc open for ${canonicalPath} came back ${owned.provider.contentKind}; ` +
            `the editor requested ${documentKind} (kind-mismatched lineage).`,
        );
        const release = await this.#owner.release({
          sender,
          generation,
          sessionId: input.sessionId,
        });
        return release.kind === "failed"
          ? unavailableOpen({ engineMayHoldDocument: true })
          : unavailableOpen();
      }
      // Only a note the engine holds an owner binding for can be hosted at its owner's open.
      if (!shared && owned.provider.ownerBound)
        this.#onOwnerOpened?.(workspace.workspaceId, canonicalPath);
      return OpenEngineYDocSessionResult.parse({
        available: true,
        headSha256: owned.provider.headSha256,
        initialUpdate: Y.encodeStateAsUpdate(owned.provider.doc),
        ...(owned.provider.objectId ? { objectId: owned.provider.objectId } : {}),
        ...(owned.provider.versionId ? { versionId: owned.provider.versionId } : {}),
        artifactAssets: owned.provider.artifactAssets ?? [],
        lineageGeneration: opened.lineageGeneration,
        ...(owned.provider.keptEditsPath ? { keptEditsPath: owned.provider.keptEditsPath } : {}),
      });
    }
    if (opened.kind === "cancelled") {
      return opened.release.kind === "failed"
        ? unavailableOpen({ engineMayHoldDocument: true })
        : unavailableOpen();
    }
    if (opened.reason === "session-in-use" || opened.reason === "session-unreleased") {
      return unavailableOpen({ engineMayHoldDocument: true });
    }
    if (opened.reason !== "open-refused") return unavailableOpen();

    this.#onError(`[desktop] engine Y.Doc open refused for ${canonicalPath}:`, opened.error);
    return shared
      ? unavailableOpen(
          opened.error instanceof SharedDocumentWaitingError
            ? { sharedWaiting: opened.error.waiting }
            : { liveHostUnavailable: true },
        )
      : this.#openRefusal(opened.error);
  }

  async readArtifactAsset(
    sender: EngineYDocIpcSender,
    payload: ReadArtifactPayload,
  ): Promise<ReadArtifactResult> {
    const input = ReadEngineYDocArtifactAssetPayload.parse(payload);
    const access = this.#owner.accessSession(
      this.#caller(sender, input.sessionId),
      async (owned) => {
        const requested = input.descriptor;
        const pinned = () =>
          [owned.artifactAssetsById.get(requested.id), ...owned.retiredArtifactAssets].find(
            (candidate) =>
              candidate !== undefined && sameArtifactAssetDescriptor(candidate, requested),
          );
        let descriptor = pinned();
        if (!descriptor) {
          // Another device added this image after the document opened here. The
          // engine says which images the document names now.
          for (const asset of await owned.provider.refreshArtifactAssets()) {
            owned.artifactAssetsById.set(asset.id, asset);
          }
          descriptor = pinned();
        }
        if (!descriptor) {
          throw new Error(`The live document does not reference artifact asset ${requested.id}.`);
        }
        return owned.provider.readArtifactAsset(descriptor);
      },
    );
    if (access.kind === "refused") {
      throw new Error("The live document session is no longer available. Open the file again.");
    }
    return ReadEngineYDocArtifactAssetResult.parse(await access.value);
  }

  /**
   * Store an image for a Sketch this window edits. The Sketch itself does not
   * change here: the editor adds the image once its bytes are stored.
   */
  async addImage(
    sender: EngineYDocIpcSender,
    payload: AddEngineYDocImagePayload,
  ): Promise<AddEngineYDocImageResult> {
    const { sessionId, workspaceId, ...file } = payload;
    const access = this.#owner.accessSession(
      this.#caller(sender, sessionId),
      async (owned): Promise<AddEngineYDocImageResult> => {
        if (
          owned.workspace.workspaceId !== workspaceId ||
          owned.objectChanged ||
          owned.deleted ||
          this.#isSharedView(owned.workspace)
        ) {
          return { status: "unavailable" };
        }
        let put: Awaited<ReturnType<typeof owned.provider.putSceneAsset>>;
        try {
          put = await owned.provider.putSceneAsset(file);
        } catch (error) {
          if (error instanceof YDocSessionClosedError) return { status: "unavailable" };
          throw error;
        }
        if (put.status === "tooLarge") {
          return {
            status: "too-large",
            actualBytes: put.actualBytes,
            limitBytes: put.limitBytes,
          };
        }
        owned.artifactAssetsById.set(put.asset.id, put.asset);
        return { status: "stored", asset: put.asset };
      },
    );
    return access.kind === "refused" ? { status: "unavailable" } : access.value;
  }

  // Try again on a document that couldn't save: settle the session this
  // window has open for it now, whichever of its editors opened it. The settle reports its outcome
  // as a save state. A settle that cannot start, or that fails, rejects
  // here, so the caller can say so instead of waiting.
  async retrySave(
    sender: EngineYDocIpcSender,
    payload: RetrySavePayload,
  ): Promise<RetrySaveResult> {
    const input = RetryEngineYDocSavePayload.parse(payload);
    const renderer = this.#sessionFor(sender);
    if (!renderer?.isCurrent() || renderer.workspaceId !== input.workspaceId) {
      throw new Error("This document belongs to another workspace.");
    }
    const authority = this.#acquireWorkspace(input.workspaceId);
    const of = { sender, generation: renderer.generation };
    if (input.recreateFile) {
      try {
        authority.assertCurrent();
        return await this.#saveDeletedFileAgain(authority.workspace, input.path, of);
      } finally {
        authority.release();
      }
    }
    let settle: Promise<unknown>;
    try {
      authority.assertCurrent();
      const held = this.#owner.documentSession(authority.workspace.attachmentId, input.path, of);
      if (!held || held.session.deleted) return "closed";
      if (!held.session.provider.settleNow)
        throw new Error("dohc could not start a save for this document.");
      settle = held.session.provider.settleNow(
        !this.#isSharedView(authority.workspace) && input.allowLossySourceSha256
          ? { allowLossySourceSha256: input.allowLossySourceSha256 }
          : undefined,
      );
    } finally {
      authority.release();
    }
    await settle;
    return "settled";
  }

  /**
   * Saves the editor open on a note once this computer let go of its live
   * editing. Its last save waited for the server, so the editor still reads
   * unsaved until a save finds the file written.
   */
  async settleAfterLiveStop(workspaceId: string, path: string): Promise<void> {
    const authority = this.#acquireWorkspace(workspaceId);
    let settle: Promise<unknown> | undefined;
    try {
      authority.assertCurrent();
      if (this.#isSharedView(authority.workspace)) return;
      const held = this.#owner.documentSession(authority.workspace.attachmentId, path);
      if (!held || held.session.deleted) return;
      settle = held.session.provider.settleNow?.();
    } finally {
      authority.release();
    }
    await settle;
  }

  /**
   * Runs `leave` between the edits of each editor here that edits the note
   * at `path` live, given the edits the engine has not taken from them. Once
   * it succeeds, those editors show the note as the engine holds it. `late`
   * gets the edits that reached them while `leave` ran.
   */
  async leaveLiveEditing<T>(
    workspaceId: string,
    path: string,
    leave: (unsent: Uint8Array[]) => Promise<T>,
    late?: (edits: Uint8Array) => void,
  ): Promise<T> {
    const authority = this.#acquireWorkspace(workspaceId);
    const editors: ((next: (unsent: Uint8Array) => Promise<T>) => Promise<T>)[] = [];
    try {
      authority.assertCurrent();
      if (!this.#isSharedView(authority.workspace))
        this.#owner.forEachSessionUnderPath(authority.workspace.attachmentId, path, (session) => {
          const { provider } = session;
          if (provider.path === path && provider.ownerBound && provider.leaveLiveEditing)
            editors.push((next) => provider.leaveLiveEditing!(next, late));
        });
    } finally {
      authority.release();
    }
    const run = (unsent: Uint8Array[]): Promise<T> => {
      const editor = editors[unsent.length];
      return editor ? editor((edits) => run([...unsent, edits])) : leave(unsent);
    };
    return run([]);
  }

  // Save it again, on a document whose file was deleted outside dohc. Its
  // session can outlive its tab: the close was refused, so the session still
  // holds the text, and saving lets that close finish.
  async #saveDeletedFileAgain(
    workspace: EngineYDocWorkspace,
    path: string,
    of: { sender: EngineYDocIpcSender; generation: number },
  ): Promise<RetrySaveResult> {
    const held = this.#owner.documentSession(workspace.attachmentId, path, of);
    const closed = held ? undefined : this.#owner.failedRelease(workspace.attachmentId, path, of);
    if (held?.session.deleted || !(held || closed)) return "closed";
    const capture = this.#isSharedView(workspace) ? null : this.#captureFor(workspace);
    if (!(await capture?.saveDeletedFileAgain?.(path))) return "closed";
    const release = await closed?.retry();
    if (release?.kind === "failed") throw release.error;
    return "settled";
  }

  applyUpdate(sender: EngineYDocIpcSender, payload: ApplyUpdatePayload): ApplyUpdateResult {
    const input = ApplyEngineYDocUpdatePayload.parse(payload);
    const applied = this.#owner.applyUpdate(
      {
        ...this.#caller(sender, input.sessionId),
        lineageGeneration: input.lineageGeneration,
      },
      (owned): ApplyUpdateResult => {
        if (owned.objectChanged) {
          owned.emit({ state: "object-changed", seq: input.seq });
          return { accepted: false, reason: "object-changed" };
        }
        if (owned.deleted) {
          owned.emit({ state: "deleted", seq: input.seq });
          return { accepted: false, reason: "deleted" };
        }
        if (this.#isSharedView(owned.workspace) && !owned.provider.liveWritable?.()) {
          owned.emit({ state: "read-only", seq: input.seq, readOnlyCause: owned.readOnlyCause });
          return { accepted: false, reason: "read-only" };
        }
        // A renderer editor update is this computer's person typing: agent
        // and automation writes take the collection write seam, never this
        // IPC. Main names the person; the renderer names no one.
        const person = this.#arrivals.person(
          {
            authorityId: owned.workspace.attachmentId,
            path: owned.path,
            source: arrivalSource(sender, input.sessionId),
            requestId: input.requestId,
            update: input.update,
          },
          this.#localPersonId,
        );
        const sharedView = this.#isSharedView(owned.workspace);
        const { objectId, lineageClaimId } = owned.provider;
        const paused =
          !sharedView &&
          objectId !== undefined &&
          lineageClaimId != null &&
          this.#livePaused?.(owned.workspace.workspaceId, { objectId, lineageClaimId }) === true;
        const pausedDelayMs = paused ? PAUSED_SAVE_DELAY_MS : undefined;
        const sketch = owned.provider.contentKind === "scene";
        try {
          owned.provider.applyLocalUpdate(
            input.update,
            () => noteLocalEdit(owned.saveSeq, input.seq),
            sharedView
              ? {
                  idempotencyKey: input.requestId,
                  attribution: { actorKind: "human", onBehalfOf: person },
                }
              : {
                  idempotencyKey: input.requestId,
                  actorOriginId: person,
                  attribution: { actorKind: "human", onBehalfOf: person, depth: 0 },
                  settleTiming: {
                    delayMs: sketch ? SKETCH_SAVE_DELAY_MS : pausedDelayMs,
                    maxWaitMs: sketch ? 60_000 : undefined,
                    retryFloorMs: pausedDelayMs,
                  },
                },
          );
          owned.noteEditReceived(input.seq);
        } catch (error) {
          if (error instanceof YDocSessionClosedError) {
            return { accepted: false, reason: "session-unavailable" };
          }
          throw error;
        }
        return paused
          ? { accepted: true, batchDelayMs: PAUSED_TYPING_BATCH_MS }
          : { accepted: true };
      },
    );
    if (applied.kind === "refused") {
      return ApplyEngineYDocUpdateResult.parse({
        accepted: false,
        reason: applied.reason,
      });
    }
    return ApplyEngineYDocUpdateResult.parse(applied.value);
  }

  /**
   * A live document for a main-side door, such as the CLI socket that MCP
   * also uses. The editor session that holds the document answers with its
   * encoded Y.Doc. With no editor, a shared note answers with its current
   * draft, since its file waits for the server. `state` is null for any other
   * note, and the caller reads the settled file at `path`.
   */
  async readDocument(input: {
    workspaceId: string;
    path: string;
    kind?: LiveDocumentKind;
  }): Promise<{ path: string; state: Uint8Array | null }> {
    const authority = this.#acquireWorkspace(input.workspaceId);
    try {
      authority.assertCurrent();
      const path = await this.#documentPath(
        authority.workspace,
        input.path,
        "read",
        input.kind ?? "richdoc",
      );
      authority.assertCurrent();
      if (this.#isSharedView(authority.workspace)) return { path, state: null };
      const held = this.#owner.documentSession(authority.workspace.attachmentId, path);
      if (held) return { path, state: Y.encodeStateAsUpdate(held.session.provider.doc) };
      const state = (await this.#ownerDraftState?.(authority.workspace, path)) ?? null;
      authority.assertCurrent();
      return { path, state };
    } finally {
      authority.release();
    }
  }

  /**
   * Applies a main-side edit to a live document. The editor session that
   * holds the document applies it and shows it to the person, and the edit
   * may only change text inside blocks and add blocks, so what the person
   * types meanwhile survives. With no editor open, a session opened for this
   * edit alone applies and settles it, and an editor that opens meanwhile
   * waits for that session to close.
   */
  async editDocument(input: LiveDocumentEdit): Promise<LiveDocumentEditOutcome> {
    const { path, result } = await this.editLiveDocument(
      { ...input, kind: "richdoc" },
      async (provider, resolved, session) =>
        await applyDocumentEdit(provider, resolved, input, {
          keepBlocks: session.held || session.shared || provider.lineageClaimId != null,
          hasQueuedTyping: session.hasQueuedTyping,
          assertSame: session.assertSame,
          show: session.show,
        }),
    );
    return { path, ...result };
  }

  async editLiveDocument<T>(
    input: LiveSessionEditTarget,
    apply: LiveSessionEdit<T>,
  ): Promise<{ path: string; result: T }> {
    const authority = this.#acquireWorkspace(input.workspaceId);
    try {
      authority.assertCurrent();
      const workspace = authority.workspace;
      if (this.#isSharedView(workspace) && (input.kind !== "richdoc" || !this.#sharedCaptureFor)) {
        throw new Error("Documents in a shared view change through the share, not this workspace.");
      }
      const path = await this.#documentPath(workspace, input.path, "write", input.kind);
      const key = `${workspace.workspaceId}\u0000${path}`;
      const turn = (this.#documentEdits.get(key) ?? Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
          authority.assertCurrent();
          try {
            return await this.#editResolved(workspace, path, input, apply);
          } catch (error) {
            if (!isOwnerOutboxFrozenRefusal(error)) throw error;
            this.#onLiveEditsPaused?.(workspace.workspaceId, path);
            // The editor's words for the same refusal.
            throw new Error(
              `dohc could not save this edit to "${path}". Live editing is paused for this file. Notices in dohc says why and how to resume.`,
              { cause: error },
            );
          }
        });
      this.#documentEdits.set(key, turn);
      try {
        const result = await turn;
        this.#onPendingShareMayChange?.(workspace.workspaceId);
        return { path, result };
      } finally {
        if (this.#documentEdits.get(key) === turn) this.#documentEdits.delete(key);
      }
    } finally {
      authority.release();
    }
  }

  /**
   * Opens a shared view's note through its live session on the server, for a
   * change made from main such as an agent's record fields. It is a session
   * of its own beside any editor's, and the server merges the two. It
   * refuses with the reason the editor's open gives.
   */
  async openSharedDocument(
    workspaceId: string,
    requested: string,
  ): Promise<EngineYDocSessionProvider> {
    const authority = this.#acquireWorkspace(workspaceId);
    try {
      authority.assertCurrent();
      const workspace = authority.workspace;
      if (!this.#isSharedView(workspace) || !this.#sharedCaptureFor)
        throw new Error("Only a shared view's notes open here.");
      const path = await this.#documentPath(workspace, requested, "write", "richdoc");
      const capture = await this.#sharedCaptureFor(workspace);
      authority.assertCurrent();
      if (!capture) throw new Error("dohc could not open this page for editing.");
      return await capture.openYDocSession({
        path,
        contentKind: "richdoc",
        onRemoteUpdate: () => undefined,
      });
    } finally {
      authority.release();
    }
  }

  async startLiveInBackground(input: {
    workspaceId: string;
    path: string;
  }): Promise<"seeded" | "existing" | "held"> {
    const authority = this.#acquireWorkspace(input.workspaceId);
    try {
      authority.assertCurrent();
      const workspace = authority.workspace;
      if (this.#isSharedView(workspace)) {
        throw new Error("A shared view's documents start live editing on their host.");
      }
      const path = await this.#documentPath(workspace, input.path, "write", "richdoc");
      authority.assertCurrent();
      const attachment = workspace.attachmentId;
      const ownsDocument = () => this.#owner.ownsDocument(attachment, path);
      if (ownsDocument()) return "held";
      try {
        return await this.#documentReservations.runMutation(
          attachment,
          path,
          ownsDocument,
          async () => {
            const capture = this.#captureFor(workspace);
            if (!capture) throw new Error("The workspace engine is not running.");
            const provider = await capture.openYDocSession({
              path,
              contentKind: "richdoc",
              onRemoteUpdate: () => undefined,
            });
            await provider.close();
            return provider.lineageAtOpen === "existing" ? "existing" : "seeded";
          },
        );
      } catch (error) {
        if (error instanceof LiveDocumentOwnedError) return "held";
        throw error;
      }
    } finally {
      authority.release();
    }
  }

  async #editResolved<T>(
    workspace: EngineYDocWorkspace,
    path: string,
    input: LiveSessionEditTarget,
    apply: LiveSessionEdit<T>,
  ): Promise<T> {
    await input.assertEditable?.(path);
    const attachment = workspace.attachmentId;
    const held = this.#owner.documentSession(attachment, path);
    if (held) {
      const byAgent =
        input.origin?.attribution.actorKind === "agent" && !this.#isSharedView(workspace);
      return await this.#editHeld(held, path, apply, () => {
        if (byAgent) this.#onAgentEditShown?.(workspace.workspaceId, path);
      });
    }
    try {
      return await this.#documentReservations.runMutation(
        attachment,
        path,
        () => this.#owner.ownsDocument(attachment, path),
        async () => await this.#editUnheld(workspace, path, input, apply),
      );
    } catch (error) {
      if (!(error instanceof LiveDocumentOwnedError)) throw error;
      throw new Error(
        `${path} opened in an editor as dohc began the edit, and nothing changed. Try again.`,
      );
    }
  }

  async #documentPath(
    workspace: EngineYDocWorkspace,
    requested: string,
    access: "read" | "write",
    kind: LiveDocumentKind,
  ): Promise<string> {
    const notKind = `${requested} is not a ${kind === "scene" ? "drawing" : "Markdown document"}.`;
    if (liveDocumentKindForPath(requested) !== kind) throw new Error(notKind);
    const path = await this.#resolveDocumentPath(workspace, requested, access);
    if (path === null) throw new Error(`No document at ${requested}.`);
    if (classifyEngineFilePathForRead(path, process.platform).kind === "secret")
      throw new Error(SECRET_READ_DENIED_REASON);
    if (liveDocumentKindForPath(path) !== kind) throw new Error(notKind);
    return path;
  }

  async #editHeld<T>(
    held: NonNullable<ReturnType<EngineYDocIpcSessionOwner["documentSession"]>>,
    path: string,
    apply: LiveSessionEdit<T>,
    shown: () => void,
  ): Promise<T> {
    const owned = held.session;
    // Checked again once the edit is computed: an update computed against one
    // lineage must not land on its replacement.
    const assertSame = (): void => {
      try {
        held.assertCurrent();
      } catch {
        throw new Error(
          `${path} changed hands while dohc prepared the edit, and nothing changed. Read it again, then retry.`,
        );
      }
      if (owned.deleted) throw new Error(`${path} was deleted.`);
      if (owned.ownerHandoff)
        throw new Error(
          `dohc is handing ${path} to its live session, and nothing changed. Try again.`,
        );
    };
    assertSame();
    return await apply(owned.provider, path, {
      held: true,
      shared: false,
      hasQueuedTyping: owned.hasQueuedTyping,
      assertSame,
      show: (update) => {
        owned.show(update);
        shown();
      },
    });
  }

  async #editUnheld<T>(
    workspace: EngineYDocWorkspace,
    path: string,
    input: LiveSessionEditTarget,
    apply: LiveSessionEdit<T>,
  ): Promise<T> {
    // A shared view's page opens through the share's live session on the
    // server, as its editor does, and refuses with the editor's reason.
    const shared = this.#isSharedView(workspace);
    let capture = shared ? await this.#sharedCaptureFor!(workspace) : this.#captureFor(workspace);
    if (!capture && !shared) {
      await this.#ensureCaptureFor(workspace);
      capture = this.#captureFor(workspace);
    }
    if (!capture)
      throw new Error(
        shared
          ? "dohc could not open this page for editing."
          : "The workspace engine is not running.",
      );
    const provider = await capture.openYDocSession({
      ...(input.allowLossySourceSha256
        ? { allowLossySourceSha256: input.allowLossySourceSha256 }
        : {}),
      path,
      contentKind: input.kind,
      // Nothing else reads this session's doc before it closes.
      onRemoteUpdate: () => undefined,
    });
    let applied: T;
    try {
      if (provider.contentKind !== input.kind) {
        throw new Error(`${path} opened as another kind of document.`);
      }
      applied = await apply(provider, path, {
        held: false,
        shared,
        assertSame: () => undefined,
        show: () => undefined,
      });
    } catch (error) {
      await provider.close().catch((closeError: unknown) => {
        this.#onError(
          `[desktop] engine Y.Doc close after a refused edit failed for ${path}:`,
          closeError,
        );
      });
      throw error;
    }
    // The edit is applied and saved. A failed release leaves the session to
    // the capture's own recovery; reporting it as a failed edit would bring a
    // retry that applies the edit twice.
    await provider.close().catch((closeError: unknown) => {
      this.#onError(`[desktop] engine Y.Doc close after an edit failed for ${path}:`, closeError);
    });
    return applied;
  }

  /**
   * Turning sync on claims an open document's history, then tells its session
   * to resync, which is how the session learns the claim. A registration that
   * arrives in between waits for that resync once, then checks the same
   * captured owner again. A replaced lineage or any other change refuses.
   */
  async existingOwner(binding: LiveObjectBinding) {
    const owner = this.#existingOwner(binding);
    try {
      owner.assertCurrent();
    } catch (error) {
      if (!(error instanceof OwnerClaimNotLearned)) throw error;
      await error.resync();
      owner.assertCurrent();
    }
    return owner;
  }

  #existingOwner(binding: LiveObjectBinding) {
    const authority = this.#acquireWorkspace(binding.workspaceId);
    try {
      authority.assertCurrent();
      const captured = this.#owner.documentSession(
        authority.workspace.attachmentId,
        binding.currentPath,
      );
      const owned = captured?.session;
      const native = owned?.provider.nativeOwner;
      if (!captured || !owned || !native) throw new Error("Existing owner is unavailable.");
      const renderer = this.#sessionFor(captured.caller.sender);
      const assertCurrent = () => {
        const currentAuthority = this.#acquireWorkspace(binding.workspaceId);
        try {
          currentAuthority.assertCurrent();
          if (currentAuthority.workspace.attachmentId !== owned.workspace.attachmentId)
            throw new Error("Owner workspace changed.");
        } finally {
          currentAuthority.release();
        }
        captured.assertCurrent();
        if (
          !renderer?.isCurrent() ||
          captured.caller.sender.isDestroyed() ||
          owned.deleted ||
          this.#isSharedView(owned.workspace) ||
          owned.provider.nativeOwner?.sessionId !== native.sessionId ||
          owned.provider.objectId !== binding.objectId ||
          owned.provider.versionId !== binding.mainVersionId
        )
          throw new Error("Existing owner changed.");
        const claim = owned.provider.lineageClaimId ?? null;
        if (claim === null) throw new OwnerClaimNotLearned(() => native.resyncIfNeeded());
        if (claim !== binding.lineageClaimId) throw new Error("Existing owner changed.");
      };
      return {
        nativeSessionId: native.sessionId,
        assertCurrent,
        onDurableLocalChange: (handler: () => void) => {
          assertCurrent();
          return native.onDurableLocalChange(handler);
        },
        onSettlementWanted: (handler: () => void) => {
          assertCurrent();
          return native.onSettlementWanted(handler);
        },
        prepareHandoff: async (signal: AbortSignal) => {
          assertCurrent();
          signal.throwIfAborted();
          if (owned.ownerHandoff) throw new Error("Owner handoff is already active.");
          const prepared = Promise.withResolvers<void>();
          const { promise: done, resolve: finish } = Promise.withResolvers<void>();
          const handoff = {
            ready: prepared.resolve,
            done,
            end(error: unknown) {
              prepared.reject(error);
              finish();
              if (owned.ownerHandoff === handoff) owned.ownerHandoff = undefined;
            },
          };
          owned.ownerHandoff = handoff;
          const abort = () => handoff.end(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          void done.finally(() => signal.removeEventListener("abort", abort));
          try {
            captured.caller.sender.send(
              CHANNELS.engineYDocOwnerHandoff,
              EngineYDocOwnerHandoff.parse({
                sessionId: captured.caller.sessionId,
                lineageGeneration: captured.caller.lineageGeneration,
              }),
            );
          } catch (error) {
            handoff.end(error);
          }
          await prepared.promise;
          assertCurrent();
        },
        finishHandoff: async (_adopted: boolean) => {
          owned.ownerHandoff?.end(new Error("Owner handoff ended."));
        },
        remoteApplied: async (update: Uint8Array) => {
          assertCurrent();
          await native.applyRemoteUpdate(update);
          assertCurrent();
        },
      };
    } finally {
      authority.release();
    }
  }

  /** Whether a shared view has the document open in a live session, which shows each change as it lands. */
  showsLive(authorityId: symbol, path: string): boolean {
    const owned = this.#owner.documentSession(authorityId, path)?.session;
    return (
      !!owned &&
      !owned.deleted &&
      this.#isSharedView(owned.workspace) &&
      owned.provider.liveWritable?.() === true
    );
  }

  /** Whether this window owns a clean, unshared live session for `path` that it can safely close around a batch undo. */
  isCleanWindowSession(sender: EngineYDocIpcSender, authorityId: symbol, path: string): boolean {
    const rendererSession = this.#sessionFor(sender);
    if (!rendererSession || !rendererSession.isCurrent()) return false;
    const owned = this.#owner.documentSession(authorityId, path, {
      sender,
      generation: rendererSession.generation,
    })?.session;
    return owned !== undefined && owned.isClean();
  }

  async prepareOwnerHandoff(
    sender: EngineYDocIpcSender,
    payload: EngineYDocOwnerHandoff,
  ): Promise<void> {
    const input = EngineYDocOwnerHandoff.parse(payload);
    const caller = {
      ...this.#caller(sender, input.sessionId),
      lineageGeneration: input.lineageGeneration,
    };
    const access = this.#owner.applyUpdate(caller, (owned) => owned);
    if (access.kind !== "applied") throw new Error("Owner handoff session is unavailable.");
    const owned = access.value,
      handoff = owned.ownerHandoff,
      native = owned.provider.nativeOwner;
    if (!handoff || !native || owned.deleted || this.#isSharedView(owned.workspace))
      throw new Error("Owner handoff was not requested.");
    try {
      await native.flush();
      const current = this.#owner.applyUpdate(
        caller,
        (value) =>
          value === owned &&
          value.ownerHandoff === handoff &&
          value.provider.nativeOwner?.sessionId === native.sessionId,
      );
      if (current.kind !== "applied" || !current.value)
        throw new Error("Owner handoff session changed.");
      handoff.ready();
      await handoff.done;
    } catch (error) {
      handoff.end(error);
      throw error;
    }
  }

  acknowledgeLineageReplacement(
    sender: EngineYDocIpcSender,
    payload: AcknowledgePayload,
  ): AcknowledgeResult {
    const input = AcknowledgeEngineYDocLineageReplacementPayload.parse(payload);
    const caller = this.#caller(sender, input.sessionId);
    const acknowledged = this.#owner.acknowledgeLineageReplacement(
      {
        ...caller,
        lineageGeneration: input.lineageGeneration,
      },
      (owned, replacement) => {
        for (const descriptor of owned.artifactAssetsById.values()) {
          if (
            !owned.retiredArtifactAssets.some((retired) =>
              sameArtifactAssetDescriptor(retired, descriptor),
            )
          ) {
            owned.retiredArtifactAssets.push(descriptor);
          }
        }
        owned.artifactAssetsById = new Map(
          replacement.artifactAssets.map((descriptor) => [descriptor.id, descriptor]),
        );
      },
    );
    if (acknowledged.kind === "refused") {
      return AcknowledgeEngineYDocLineageReplacementResult.parse({
        accepted: false,
        reason: acknowledged.reason,
      });
    }
    return AcknowledgeEngineYDocLineageReplacementResult.parse({
      accepted: true,
      updates: acknowledged.updates,
    });
  }

  /** Whether an editor here has `path` open as the owner of its shared note. */
  ownerHasOpen(workspaceId: string, path: string): boolean {
    let authority: ReturnType<EngineYDocSessionIpcOptions["acquireWorkspace"]>;
    try {
      authority = this.#acquireWorkspace(workspaceId);
    } catch {
      return false;
    }
    try {
      authority.assertCurrent();
      if (this.#isSharedView(authority.workspace)) return false;
      return (
        this.#owner.documentSession(authority.workspace.attachmentId, path)?.session.provider
          .ownerBound === true
      );
    } catch {
      return false;
    } finally {
      authority.release();
    }
  }

  async close(sender: EngineYDocIpcSender, payload: ClosePayload): Promise<void> {
    const input = CloseEngineYDocSessionPayload.parse(payload);
    this.#admissionWaits.get(sender)?.get(input.sessionId)?.cancel.abort();
    await this.#owner.release(this.#caller(sender, input.sessionId));
  }

  async waitForAdmission(sender: EngineYDocIpcSender, payload: OpenPayload): Promise<boolean> {
    const input = OpenEngineYDocSessionPayload.parse(payload);
    const renderer = this.#sessionFor(sender);
    if (
      !renderer?.isCurrent() ||
      !windowShowsWorkspace(renderer, input.workspaceId, this.#authorities) ||
      sender.isDestroyed()
    )
      return false;
    const authority = this.#acquireWorkspace(input.workspaceId);
    const waits = this.#admissionWaits.get(sender) ?? new Map<string, SharedAdmissionWait>();
    // Bound IPC waits too, including requests that have not reached relay authentication.
    if (waits.size >= 4 || waits.has(input.sessionId)) {
      authority.release();
      return false;
    }
    this.#admissionWaits.set(sender, waits);
    if (!this.#admissionSenders.has(sender)) {
      this.#admissionSenders.add(sender);
      sender.once("destroyed", () => {
        for (const wait of this.#admissionWaits.get(sender)?.values() ?? []) wait.cancel.abort();
      });
    }
    const cancel = new AbortController();
    waits.set(input.sessionId, {
      cancel,
      authorityId: authority.workspace.attachmentId,
      generation: renderer.generation,
    });
    try {
      if (!this.#isSharedView(authority.workspace)) return false;
      const capture = await this.#sharedCaptureFor?.(authority.workspace);
      authority.assertCurrent();
      cancel.signal.throwIfAborted();
      if (!renderer.isCurrent()) return false;
      const ready = await capture?.waitForAdmission?.(
        input.path,
        AbortSignal.any([cancel.signal, AbortSignal.timeout(45_000)]),
      );
      authority.assertCurrent();
      cancel.signal.throwIfAborted();
      return ready === true && renderer.isCurrent();
    } catch {
      return false;
    } finally {
      waits.delete(input.sessionId);
      if (waits.size === 0) this.#admissionWaits.delete(sender);
      authority.release();
    }
  }

  retireSender(
    sender: EngineYDocIpcSender,
    generation: number,
  ): Promise<EngineYDocSessionReleaseOutcome[]> {
    for (const wait of this.#admissionWaits.get(sender)?.values() ?? [])
      if (wait.generation === generation) wait.cancel.abort();
    return this.#owner.retireSender({ sender, generation });
  }

  shutdown(): Promise<EngineYDocSessionReleaseOutcome[]> {
    for (const waits of this.#admissionWaits.values())
      for (const wait of waits.values()) wait.cancel.abort();
    this.#arrivals.clear();
    return this.#owner.shutdown();
  }

  fileMutationPort(): WorkspaceFileMutationYDocPort {
    return this.#fileMutationPort;
  }

  // An open page whose file was deleted outside dohc says so now, not on its next edit.
  noteDeletedOutside(authorityId: symbol, path: string): void {
    this.#owner.forEachSessionUnderPath(authorityId, path, (session) => {
      if (session.path === path) session.noteDeletedOutside();
    });
  }

  /** Lets go of a file moved outside dohc, so the move can be recorded as a rename. */
  noteMovedOutside(authorityId: symbol, path: string): void {
    this.#owner.forEachSessionUnderPath(authorityId, path, (session) => {
      if (session.path !== path) return;
      void session
        .noteMovedOutside()
        .catch((error: unknown) =>
          this.#onError(`[desktop] could not let go of ${path} after it moved`, error),
        );
    });
  }

  /**
   * Changes a document's live editing for a main-side door, as the window
   * does once its editors closed: refused while an editor holds the
   * document, and an editor that opens meanwhile waits for the change.
   */
  async withLiveEditingChange<T>(
    workspace: EngineYDocWorkspace,
    path: string,
    change: () => Promise<T>,
  ): Promise<T> {
    // An editor has the disk's name for the file's folder, which can differ
    // from History's.
    const held = (await this.#resolveDocumentPath(workspace, path, "read")) ?? path;
    try {
      return await this.#fileMutationPort.withDocumentUnowned(workspace.attachmentId, held, change);
    } catch (error) {
      if (!(error instanceof LiveDocumentOwnedError)) throw error;
      throw new Error(
        `${held} is open in an editor in dohc, where someone may be typing. dohc won't change its live editing while it's open. Ask the person using dohc to close it, then try again.`,
        { cause: error },
      );
    }
  }

  retireAuthority(authorityId: symbol): Promise<EngineYDocSessionReleaseOutcome[]> {
    for (const waits of this.#admissionWaits.values())
      for (const wait of waits.values()) if (wait.authorityId === authorityId) wait.cancel.abort();
    // The attachment's documents and their pending updates go with it.
    this.#arrivals.retireAuthority(authorityId);
    return this.#owner.retireAuthority(authorityId);
  }
  #caller(sender: EngineYDocIpcSender, sessionId: string) {
    return {
      sender,
      generation: this.#sessionFor(sender)?.generation ?? -1,
      sessionId,
    };
  }

  #send(outbound: SessionOutbound): void {
    const rendererSession = this.#sessionFor(outbound.sender);
    if (
      !rendererSession ||
      !rendererSession.isCurrent() ||
      rendererSession.generation !== outbound.generation
    ) {
      throw new Error("The renderer generation no longer owns this session.");
    }
    const { message } = outbound;
    try {
      if (message.kind === "session-event") {
        outbound.sender.send(
          CHANNELS.engineYDocSaveState,
          EngineYDocSaveStateEvent.parse({
            sessionId: outbound.sessionId,
            workspaceId: outbound.workspaceId,
            path: outbound.path,
            ...message.event,
            typingUnresolved: isTypingSessionUnresolved(outbound.workspaceId, outbound.path),
            ...(message.closing ? { closing: true } : {}),
            ...engineSaveState(message.event.state, message.event.editRefusal),
          }),
        );
        return;
      }
      if (message.kind === "remote-update") {
        outbound.sender.send(
          CHANNELS.engineYDocRemoteUpdate,
          EngineYDocRemoteUpdateEvent.parse({
            sessionId: outbound.sessionId,
            ...message.update,
            lineageGeneration: message.lineageGeneration,
          }),
        );
        return;
      }
      outbound.sender.send(
        CHANNELS.engineYDocLineageReplacement,
        EngineYDocLineageReplacementEvent.parse({
          sessionId: outbound.sessionId,
          ...message.replacement,
          lineageGeneration: message.lineageGeneration,
        }),
      );
    } catch (error) {
      if (rendererSession.isCurrent() && rendererSession.generation === outbound.generation) {
        this.#onError(
          `[desktop] engine Y.Doc ${message.kind} delivery failed for ${outbound.path}.`,
          error,
        );
      }
      throw error;
    }
  }

  #openRefusal(error: unknown): OpenResult {
    if (isCaptureFileHeldRefusal(error)) return unavailableOpen({ captureHeld: true });
    if (error instanceof YDocOutsideWriteWaitingError)
      return unavailableOpen({ outsideWriteWaiting: true });
    if (error instanceof YDocPathNotInVersionError) {
      return unavailableOpen({ notInVersion: true });
    }
    if (error instanceof YDocRemovalInProgressError) {
      return unavailableOpen({
        removalInProgress: {
          operation: error.removalOperation,
          message: error.inProgress,
        },
      });
    }
    if (isYdocArtifactAssetsInvalidRefusal(error)) {
      return unavailableOpen({ artifactAssetsInvalid: true });
    }
    if (isEngineWorkspaceOpenRefusedError(error) || error instanceof YDocSessionUnreleasedError) {
      return unavailableOpen({ engineMayHoldDocument: true });
    }
    const held = OPEN_REFUSALS_THAT_HOLD_EDITING.find(({ refused }) => refused(error));
    return held
      ? unavailableOpen({
          engineRefusedOpen: {
            detail: held.detail,
            ...(held.message ? { message: held.message } : {}),
          },
        })
      : unavailableOpen();
  }
}

export const NOTE_FORMAT_ONE_LIVE_MESSAGE =
  "dohc could not rebuild this note in the new note format because live editing still holds it. Try again once nobody is editing it live.";

export const NOTE_FORMAT_ONE_WAITING_MESSAGE =
  "dohc could not rebuild this note in the new note format because changes to it haven't finished syncing. Try again once they sync.";

const OPEN_REFUSALS_THAT_HOLD_EDITING: readonly {
  refused: (error: unknown) => boolean;
  detail: string;
  message?: string;
}[] = [
  { refused: isOwnerOutboxFrozenRefusal, detail: "INVALID_PARAMS owner-outbox-frozen" },
  { refused: isRestoreFencedRefusal, detail: "INVALID_PARAMS restore-fenced" },
  {
    refused: isNoteFormatOneLiveRefusal,
    detail: "OVERLOADED ydoc-note-format-one-live",
    message: NOTE_FORMAT_ONE_LIVE_MESSAGE,
  },
  {
    refused: isNoteFormatOneWaitingRefusal,
    detail: "OVERLOADED ydoc-note-format-one-waiting",
    message: NOTE_FORMAT_ONE_WAITING_MESSAGE,
  },
];

export const DOCUMENT_EDIT_PENDING_WARNING =
  "Saved locally. The shared file update is pending. Do not repeat this edit.";

type DocumentEditSession = {
  keepBlocks: boolean;
  hasQueuedTyping: (() => boolean) | undefined;
  assertSame(): void;
  show(update: Uint8Array): void;
};

// Finding the same words exactly once again need not mean the same passage.
// A replacement must still remove the same Yjs items. For a pure insertion,
// compare the two neighbors of the gap where the new text starts.
function sameEditTarget(before: Uint8Array, after: Uint8Array): boolean {
  const a = Y.decodeUpdate(before);
  const b = Y.decodeUpdate(after);
  if (!Y.equalDeleteSets(a.ds, b.ds)) return false;
  if (a.ds.clients.size > 0) return true;
  const left = a.structs[0];
  const right = b.structs[0];
  return (
    left instanceof Y.Item &&
    right instanceof Y.Item &&
    (left.origin !== null || left.rightOrigin !== null) &&
    Y.compareIDs(left.origin, right.origin) &&
    Y.compareIDs(left.rightOrigin, right.rightOrigin)
  );
}

// The worker checks the whole Markdown match but returns only the characters
// that differ. A stale change from 18 to 16 applied over 19 can leave 196.
// Recheck once against concurrent typing, only before admitting any bytes.
async function admitDocumentEdit(
  provider: EngineYDocSessionProvider,
  path: string,
  input: LiveDocumentEdit,
  session: DocumentEditSession,
  settleCapacity: (consent: string) => Promise<void>,
): Promise<Uint8Array | null> {
  const deadline = performance.now() + DOCUMENT_PROJECTION_DEADLINE_MS;
  let settledCapacity = false;
  let retriedTyping = false;
  let firstUpdate: Uint8Array | undefined;
  const checkDeadline = () => {
    if (performance.now() >= deadline) {
      throw new Error(
        `Preparing the edit to ${path} took too long. Nothing was applied. Read the document again before trying again.`,
      );
    }
  };
  for (;;) {
    // Take the snapshot after any typing already received has had its
    // turn on the journal chain. Returning null journals nothing.
    if (session.hasQueuedTyping?.()) await provider.applyDecidedLocalUpdate(() => null);
    session.assertSame();
    checkDeadline();
    const doc = provider.doc;
    let changed = false;
    const markChanged = () => {
      changed = true;
    };
    // A deletion alone doesn't advance the Yjs state vector.
    doc.on("update", markChanged);
    try {
      const update = await input.change(Y.encodeStateAsUpdate(doc), {
        keepBlocks: session.keepBlocks,
        headSha256: provider.headSha256,
        deadline,
      });
      session.assertSame();
      if (update === null) return null;
      if (!input.append && firstUpdate && !sameEditTarget(firstUpdate, update)) {
        throw new Error(
          `The text to edit in ${path} is now in a different place. Nothing was applied. Read the document again.`,
        );
      }
      firstUpdate ??= update;
      let stale = false;
      let accepted: boolean;
      try {
        accepted = await provider.applyDecidedLocalUpdate(
          (current) => {
            session.assertSame();
            checkDeadline();
            // A renderer update received behind this operation is already
            // queued, even though its text isn't in the canonical doc yet.
            stale = changed || current !== doc || !!session.hasQueuedTyping?.();
            return stale ? null : update;
          },
          undefined,
          { ...input.origin, idempotencyKey: randomUUID() },
        );
      } catch (error) {
        if (settledCapacity || !input.allowLossySourceSha256 || !isYdocAuthorCapacityRefusal(error))
          throw error;
        settledCapacity = true;
        session.assertSame();
        await settleCapacity(input.allowLossySourceSha256);
        session.assertSame();
        // A definite refusal can roll back into a replacement doc. Prepare
        // fresh bytes without spending the single retry for typing.
        continue;
      }
      if (accepted) return update;
      if (!stale) throw new Error(`The engine did not accept the edit to ${path}.`);
      if (retriedTyping) break;
      retriedTyping = true;
    } finally {
      doc.off("update", markChanged);
    }
  }
  throw new Error(
    `${path} kept changing while dohc prepared the edit. Nothing was applied. Read the document again before trying again.`,
  );
}

// Only the admitted edit reaches the editor and settlement. A failed
// settlement must never trigger a second edit.
async function applyDocumentEdit(
  provider: EngineYDocSessionProvider,
  path: string,
  input: LiveDocumentEdit,
  session: DocumentEditSession,
): Promise<AppliedEdit> {
  const savedToHost = provider.savedToHost;
  const settleNow =
    provider.settleNow ??
    (savedToHost &&
      (async () => {
        await savedToHost.call(provider);
        return undefined;
      }));
  if (!settleNow) throw new Error(`${path} cannot take an edit from here.`);
  const update = await admitDocumentEdit(
    provider,
    path,
    input,
    session,
    async (allowLossySourceSha256) => {
      await settleNow.call(provider, { allowLossySourceSha256 });
    },
  );
  if (update === null) return { changed: false };
  let pending = false;
  session.show(update);
  try {
    await settleNow.call(
      provider,
      input.allowLossySourceSha256
        ? { allowLossySourceSha256: input.allowLossySourceSha256 }
        : undefined,
    );
  } catch (error) {
    if (error instanceof YdocOwnerDraftPendingError) {
      pending = true;
    } else {
      // The session's journal holds the edit and a later settle saves it.
      // Sending the edit again could apply it twice.
      const cause = error instanceof Error ? error.message : String(error);
      // Over a change made outside dohc, the disk version stands when the
      // document reloads or closes, and the edit stays in History.
      throw new LiveDocumentEditAppliedError(
        isConflictStaleTargetCause(error)
          ? `${path} changed outside dohc, so dohc did not save the edit to the file. The edit stays in the open document, and in History once the document reloads or closes. Read the document before you retry.`
          : isDocumentTooDenseCause(error)
            ? `The edit is in ${path}. ${DOCUMENT_TOO_DENSE_WORDS} Retrying won't help.`
            : `The edit is in ${path}, but dohc has not saved it to the file yet (${cause}). Read the document before you retry.`,
        { cause: error },
      );
    }
  }
  // Someone who removed or reshaped a block while the edit went into it takes
  // the edit's text with the block. That merge is correct for the document,
  // but the agent must not hear that its text is there.
  if (!editLanded(provider.doc, update)) {
    throw new LiveDocumentEditAppliedError(
      `Someone changed the blocks this edit went into at the same moment, so some or all of this edit is not in ${path}. Read the document again and redo what is missing.`,
    );
  }
  // This checks the document as main holds it. A change the person made just
  // before the edit can still be on its way from their editor, and waiting
  // for it would only move the moment: they can change the block again right
  // after. So the answer says so instead of promising the text stays.
  if (pending)
    return {
      changed: true,
      warning: session.keepBlocks
        ? `${DOCUMENT_EDIT_PENDING_WARNING} ${DOCUMENT_EDIT_SHARED_WARNING}`
        : DOCUMENT_EDIT_PENDING_WARNING,
    };
  return session.keepBlocks
    ? { changed: true, warning: DOCUMENT_EDIT_SHARED_WARNING }
    : { changed: true };
}

type AppliedEdit = Omit<LiveDocumentEditOutcome, "path">;

// Whether everything `update` inserted is still inside the document: no
// block it went into was removed. Text someone deleted from the edit
// afterwards still landed; that is an edit to it. Reads only the edit's own
// items. An item whose block was removed and collected is no longer an Item.
function editLanded(doc: Y.Doc, update: Uint8Array): boolean {
  for (const inserted of Y.decodeUpdate(update).structs) {
    if (!(inserted instanceof Y.Item) || !inserted.countable) continue;
    const { client } = inserted.id;
    const end = inserted.id.clock + inserted.length;
    for (let clock = inserted.id.clock; clock < end;) {
      if (Y.getState(doc.store, client) <= clock) return false;
      const item: unknown = Y.getItem(doc.store, Y.createID(client, clock));
      if (!(item instanceof Y.Item) || !insideDocument(item)) return false;
      clock = item.id.clock + item.length;
    }
  }
  return true;
}

function insideDocument(item: Y.Item): boolean {
  let block = item.parent instanceof Y.AbstractType ? item.parent._item : null;
  while (block !== null) {
    if (block.deleted) return false;
    block = block.parent instanceof Y.AbstractType ? block.parent._item : null;
  }
  return true;
}

export function createEngineYDocSessionIpc(
  options: EngineYDocSessionIpcOptions,
): EngineYDocSessionIpc {
  return new EngineYDocSessionIpc(options);
}

function unavailableOpen(details: Omit<OpenResult, "available"> = {}): OpenResult {
  return OpenEngineYDocSessionResult.parse({ available: false, ...details });
}
