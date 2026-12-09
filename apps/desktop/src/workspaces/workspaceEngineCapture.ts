import type { OutsideChange } from "@dohc/workspace-contracts/outside-changes";
import type { CaptureFileHold } from "../ipc/bridgeContract";
import type { HeldNoteChangeInput, HeldNoteChangeResult } from "@dohc/workspace-engine-client";
import { duplicateWithRecovery } from "./workspaceDuplicateOutcome";
import { resolveEngineFileTargets } from "./resolveEngineFiles";
import { SyncedDeletionRevivalError } from "./syncedDeletionRefusal";
import {
  MAX_FILE_RESOLVE_BYTES,
  MAX_FILE_RESOLVE_TARGETS,
} from "@dohc/workspace-engine-client/daemon";
import type { HistoryCursor, WatcherStatusResult } from "@dohc/workspace-engine-client";
import { createTypingCheckpointWriter } from "./typingCheckpointWriter";
import {
  registerTypingCheckpoint,
  typingRecoveryStateVectorSha256,
  type OutageTypingCheckpoint,
} from "./outageTypingRecovery";
import type { RecordEditSession } from "@dohc/automation-executor/collection-record-edits";
import { isCaptureRecoveryOrigin } from "@dohc/workspace-contracts/engine";
import { errorMessage } from "./workspaceError";
import {
  HistoryStillPausedError,
  livePageBody,
  livePageTitle,
  type LivePageAction,
} from "../ipc/errorWords";
import { findRestoreReceipt, restoreRequestId } from "./restoreWriteIdentity";
import {
  AGENT_RUN_SCAN_MAX_PAGES,
  AGENT_RUN_UNDO_CORRELATION_PREFIX,
  MAX_AGENT_RUN_UNDO_FILES,
  REVERSE_AGENT_RUN_UNDO_CORRELATION_PREFIX,
  isReversibleRestoreBatchCorrelationId,
  type AgentRunUndoKind,
  type AgentRunUndoPlanItem,
  type AgentRunUndoSkippedItem,
  type PlanUndoAgentRunResult,
  type UndoAgentRunFailedItem,
  type UndoAgentRunRestoredItem,
  type UndoAgentRunResult,
  type UndoAgentRunTarget,
} from "@dohc/workspace-contracts/agent-run-undo";
import type { AppResponseUndoSelection, AppResponseUndoResult } from "./ownerAppResponseModeration";
import type { WorkspacePolicyPath } from "@dohc/security-contract/effective-policy";
import type { WatcherEvent } from "@dohc/workspace-core";
import { validateUserMaterializePath, validateUserWritePath } from "@dohc/workspace-core";
import {
  compareEnginePaths,
  compareVersionFilesPage,
  type VersionFileChange,
} from "@dohc/workspace-core/versionCompare";
import { resolveEffectivePolicy } from "@dohc/security-contract/effective-policy";
// The path floor is a cross-process security contract with a Rust twin, not
// engine state — the same reason workspaceFiles/workspaceSearch
// and the relay's shareFilter already read it from here.
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { likelySecretPrefix, type SecretPrefix } from "@dohc/security-contract/secret-prefix";
import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import {
  VersionedTextStoreError,
  refuseCallerOperationId,
  type ActorNeutralWriteMetadata,
  type MomentAuthor,
  type MomentWriteAuthor,
  type MomentMetadata,
  type SecretFileComparePage,
  type SecretFileMoment,
  type SecretFileStore,
  type VersionRecord,
  type VersionedTextConflictRecord,
  type VersionedTextMoment,
  type VersionedTextStore,
} from "@dohc/workspace-contracts/engine";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import type { MaterializeRelayPullPage } from "@dohc/workspace-contracts/relay";
import {
  openEngineYdocProviderSession,
  DaemonRefusalError,
  engineStoreRefusalDetailOf,
  engineStoreRefusalOf,
  isConflictStaleTargetRefusal,
  isEngineStoreBusyRefusal,
  isFileLockedRefusal,
  isVolumeSharesNewFilesRefusal,
  isDocumentTooDenseRefusal,
  isYdocUpdateAdmissionRefusal,
  ydocUpdateDependsOn,
  isTransientEngineRefusal,
  isYdocAuthorCapacityRefusal,
  isYdocRemoteUpdatesPendingRefusal,
  isYdocObjectChangedRefusal,
  isYdocUnsettledCloseRefusal,
  isWorkspaceUpdatingRefusal,
  YdocReleasedWithSettleFailureError,
  YdocAdapterError,
  YdocOwnerDraftPendingError,
  YdocUpdateNotRecordedError,
  YDOC_PENDING_MAX_BYTES,
  YDOC_PENDING_MAX_RECORDS,
  type EngineStoreRefusal,
  type CollectionPendingAdoptionCursor,
  type CollectionPendingAdoptionsPage,
  type EngineYdocProviderSession,
  type EngineYdocProviderSessionOptions,
  type EngineTransport,
  type ArtifactAssetDescriptor,
  type ChangeAttributionWire,
  type KeptCopy,
  type KeptCopySaveResult,
  type RetainedCopiesDeleteResult,
  type RetainedCopiesListResult,
  type RetainedCopiesSummary,
  type RetainedCopy,
  type YdocContentKind,
  type YdocDeliveredHead,
} from "@dohc/workspace-engine-client";
import { MAX_DESKTOP_CAPTURE_TEXT_BYTES } from "@dohc/workspace-engine-client/limits";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { exportPortableScene } from "@dohc/excalidraw-scene";
import { isTextMediaType, mediaTypeForPath } from "@dohc/workspace-fs";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  type FileHandle,
} from "node:fs/promises";
import { atomicReplaceFile } from "../atomicReplaceFile";
import { SECRET_KEY_RELATIVE_PATH } from "./workspaceDataKey";
import { folderEntriesOrNone } from "./folderEntries";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isInside } from "../security/pathContainment";
import { outsideWriteCopies, OutsideWriteCopyError } from "./outsideWriteCopies";
import {
  MAX_PROTECTED_HISTORY_BYTES,
  PROTECTED_COPIES_PATH,
  ProtectedCopyFinalError,
  protectedWriteCopies,
  type ProtectedCopyRow,
} from "./protectedWriteCopies";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";
import { createFile } from "./workspaceFiles";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "./workspaceTextLimits";
import { type ActiveAgentRun } from "../agents/activeAgentRun";
import {
  historyMomentPathsAdmitted,
  historyPathAdmission,
  readWorkspaceEnginePolicy,
  type WorkspaceEnginePolicySnapshot,
} from "./workspaceEnginePolicyFile";
import {
  EngineDaemonUnavailableError,
  EngineClientError,
  EngineRequestDeadlineError,
  EngineWorkspaceSessionsClosedError,
  EngineWorkspaceShuttingDownError,
  isEngineSessionReconnectError,
  isEngineWorkspaceOpenRefusedError,
  TRANSPORT_REBIND_MAX_BACKOFF_MS,
  WORKSPACE_OPEN_DEADLINE_MS,
  type AttachedEngineWorkspace,
  type EngineWorkspaceBinding,
  type EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";
import {
  createCaptureLiveStores,
  EngineCaptureNotSettledError,
  type CaptureTextFileMetadata,
  type CaptureVersionedTextStore,
} from "./workspaceEngineCaptureLiveStore";
import {
  MAX_ENGINE_CAPTURE_BINARY_BYTES,
  MAX_ENGINE_CAPTURE_TEXT_BYTES,
} from "./workspaceEngineCaptureLimits";
export {
  MAX_ENGINE_CAPTURE_BINARY_BYTES,
  MAX_ENGINE_CAPTURE_TEXT_BYTES,
} from "./workspaceEngineCaptureLimits";

function pathIsAtOrUnder(path: string, pathOrPrefix: string): boolean {
  return path === pathOrPrefix || path.startsWith(`${pathOrPrefix}/`);
}

function liveDocumentMutationRefusal(
  error: unknown,
  path: string,
  action: "move" | "delete" | "restore" | "duplicate",
): Error | null {
  if (!(error instanceof DaemonRefusalError)) return null;
  if (action !== "duplicate" && error.message === "live-page-owned")
    return livePageRefusal(error, path, action);
  if (action === "delete" && error.message === "live-folder-page-owned")
    return liveFolderRefusal(error, path, "delete");
  if (error.message !== "live-document-binding-active") return null;
  return new LiveDocumentMutationError(
    `dohc could not ${action} ${path}. This action is unavailable for shared live files. Continue editing at the current location.`,
    { cause: error },
  );
}

// A move, delete, or restore the engine refuses because the file is a shared
// live document.
export class LiveDocumentMutationError extends Error {
  override name = "LiveDocumentMutationError";
}

type LiveFolderAction = "move" | "delete" | "replace";

export function liveFolderBody(action: LiveFolderAction): string {
  if (action === "replace")
    return "In Live documents, stop live editing for every page in this folder, then try again.";
  return `In Live documents, stop live editing for every page in this folder, then ${action} the folder again.`;
}

export function liveFolderTitle(folder: string, action: LiveFolderAction): string {
  return `dohc cannot ${action} "${folder}" while a page in it has live editing on`;
}

// A folder move or delete the engine refuses because a page under the folder
// is live on this computer. The message is the title, a line break, then the body.
export class LiveFolderError extends LiveDocumentMutationError {
  override name = "LiveFolderError";
}

function liveFolderRefusal(
  error: DaemonRefusalError,
  folder: string,
  action: LiveFolderAction,
): Error {
  return new LiveFolderError(`${liveFolderTitle(folder, action)}\n${liveFolderBody(action)}`, {
    cause: error,
  });
}

// A change the engine refuses because this computer owns the page live. The
// message is the title, a line break, then the body.
export class LivePageOwnedError extends LiveDocumentMutationError {
  override name = "LivePageOwnedError";
}

function livePageRefusal(error: DaemonRefusalError, path: string, action: LivePageAction): Error {
  return new LivePageOwnedError(`${livePageTitle(path, action)}\n${livePageBody(action)}`, {
    cause: error,
  });
}

function replaceRefusal(error: unknown, destination: string): Error | null {
  if (!(error instanceof DaemonRefusalError)) return null;
  if (error.message === "live-page-owned") return livePageRefusal(error, destination, "replace");
  if (error.message === "live-folder-page-owned")
    return liveFolderRefusal(error, destination, "replace");
  return liveDocumentMutationRefusal(error, destination, "move");
}

function moveRefusal(error: unknown, path: string, folder: boolean): Error | null {
  // A hosted page and an owned page under a folder read the same.
  if (
    folder &&
    error instanceof DaemonRefusalError &&
    ["live-document-binding-active", "live-folder-page-owned"].includes(error.message)
  ) {
    return liveFolderRefusal(error, path, "move");
  }
  return liveDocumentMutationRefusal(error, path, "move");
}

export const DAEMON_CAPTURE_HEALTH_POLL_MS = 5_000;

export async function probeEngineStoreRefusal(
  workspace: AttachedEngineWorkspace,
  rustEngineSessions: EngineWorkspaceSessions,
): Promise<EngineStoreRefusal | null> {
  try {
    await createCaptureLiveStores(workspace, rustEngineSessions).store.ensureMainVersion({
      workspaceId: workspace.workspaceId,
    });
    return null;
  } catch (error) {
    const refusal = engineStoreRefusalOf(error);
    if (refusal !== null) return refusal;
    throw error;
  }
}

// Capture, named-version operations, and history/restore for one workspace.
// The Rust daemon watches the folder, ingests it, recognizes its own writes,
// and materializes versions. Engine state lives under `<root>/.dohc/engine/`,
// and the folder on disk always materializes the active version (default
// Main).
//
// All engine work here runs on one promise chain in the main process, off the
// IPC hot path, so version operations (create/switch/compare/merge/resolve),
// Y.Doc session work, and relay materialization never interleave. A failed
// background task logs through onError and the chain stays alive; version and
// restore operations reject to their caller so the UI can surface the failure.
//
// resolveEffectivePolicy (@dohc/security-contract) decides engine ownership:
// the classifyEngineFilePath hard floor (ignored segments, `.env`-style
// secret paths, the same floor engine search uses), which .dohc policy files
// can never override, plus .dohc/files.toml, which can only narrow (tracked =
// false). `.dohc/files.toml` and `.dohc/visibility.toml` are re-read at the
// top of every serialized task.
//
// The chain still writes the folder for restore, merge, relay
// materialization, and coordinated renames. A removal it makes is registered
// as an expected engine event, with expiry, so the detached-debt cleanup and
// a failing-close session can tell dohc's own removal from an external delete.

export const EXPECTED_ENGINE_EVENT_EXPIRY_MS = 10_000;
export const YDOC_UNCERTAIN_FAILURE_BACKOFF_MS = TRANSPORT_REBIND_MAX_BACKOFF_MS;

export const YDOC_OPEN_RETRY_DEADLINE_MS =
  2 * (WORKSPACE_OPEN_DEADLINE_MS + TRANSPORT_REBIND_MAX_BACKOFF_MS);
// How long a close waits for capture to record a change made outside dohc
// to its file, after the close released the file.
const OUTSIDE_WRITE_RECORD_DEADLINE_MS = 10_000;
// An engine-originated removal the chain is about to make on disk. The
// detached-debt cleanup reads it to tell dohc's own removal from an external
// delete; a failing-close session reads it to arm its removal suppression.
export interface ExpectedEngineEvent {
  path: string;
}

export interface WorkspaceVersionsSnapshot {
  versions: VersionRecord[];
  activeVersionId: string;
}

export interface WorkspaceVersionSwitchResult {
  activeVersionId: string;
  changedFileCount: number;
}

// One page of the compare surface's rows: hydrated text changes and
// protected (secret) rows merged in path order, with a path continuation.
export interface WorkspaceVersionComparePage {
  files: VersionFileChange[];
  nextAfterPath: string | null;
}

export interface WorkspaceVersionMergeResult {
  mergedFileCount: number;
  unchangedFileCount: number;
  // How many files this merge left in conflict (new and re-surfaced). The
  // rows themselves are open conflicts in the engine; readers page them
  // through listOpenConflictsPage instead of carrying them here.
  conflictCount: number;
  // Protected files whose copy in the target this merge replaced, in merge
  // order. They never conflict, so the result has to name them.
  replacedProtectedPaths: string[];
  // Protected files both sides changed, which an update leaves as they were.
  skippedProtectedPaths: string[];
}

// One page of open conflicts, the engine's own `conflicts.list` page passed
// through: the daemon bounds a page by byte budget, and nothing on the
// desktop side re-drains it into one array.
export interface WorkspaceVersionConflictPage {
  conflicts: VersionedTextConflictRecord[];
  nextAfterConflictId: string | null;
}

// One timeline row for the history UI: text moments and protected (secret)
// moments share this shape. Protected rows are metadata-only by construction
// (SecretFileMoment has no content field) and carry no objectId/author.
export interface WorkspaceEngineMomentSummary {
  id: string;
  versionId: string;
  objectId?: string;
  path: string;
  beforePath?: string;
  recordedAtMs: number;
  operation: "write" | "rename" | "delete";
  contentKind?: "text" | "binary";
  byteLength?: number;
  metadata: MomentMetadata;
  authors?: MomentAuthor[];
  momentOrder: number;
  protected: boolean;
}

export interface WorkspaceEngineMomentPage {
  moments: WorkspaceEngineMomentSummary[];
  startCursor: HistoryCursor;
  nextCursor: HistoryCursor | null;
  versionMarkers: VersionRecord[];
  latestMomentOrder: number;
  activeVersionId: string;
}

// The diff page's payload: a text moment carries its full before/after
// payload; a protected moment is metadata-only ("Contents are protected").
export type WorkspaceEngineMomentDetail =
  | { protected: false; moment: VersionedTextMoment }
  | { protected: true; moment: SecretFileMoment };

export interface WorkspaceEngineRestoreResult {
  // "text" wrote the pre-moment snapshot back; "deleted" removed a file the
  // moment had created.
  restored: "text" | "deleted";
  // The forward moment the restore recorded (restore never rewrites history).
  // Undo = restore to before this moment through the same API.
  restoredMomentId: string;
  path: string;
}

export interface WorkspaceGeneratedTextWriteResult {
  path: string;
  objectId: string;
  changed: boolean;
}

export interface WorkspaceGeneratedTextArchiveResult {
  fromPath: string;
  path: string;
  objectId: string;
  changed: boolean;
}

export type WorkspaceGeneratedTextIdentityValidator = (text: string) => boolean;

// Finishes an engine-coordinated single-file rename: call with ok=true after
// the disk move succeeded, ok=false to roll the engine rename back.
export type WorkspaceEngineRenameFinisher = (ok: boolean) => Promise<void>;

// What an authored path change records while capture is held. Every path
// is workspace-relative.
export interface AuthoredPathChanges {
  // The workspace file policy, read once for this change after it left the
  // queue, so admission and recording judge the same files.toml.
  policy: WorkspaceEnginePolicySnapshot;
  // Records what the disk holds for `files`, the whole list of files at or
  // under `path`, as capture would and without an author: a new or changed
  // file is written and one gone from disk is deleted. A file capture had not
  // seen yet lands as its own row. Answers the files History holds afterward,
  // with their bytes: a regular file over the size History keeps is left out,
  // and any head History had for it is deleted. Refuses a file that is not a
  // regular file.
  recordDisk(path: string, files: readonly string[]): Promise<string[]>;
  // Whether History holds exactly `bytes` as the protected file at `path`,
  // so Restore could bring them back. Never throws.
  keepsProtectedBytes?(path: string, bytes: Buffer): Promise<boolean>;
  orderFilePaths?(paths: string[], deleting: boolean): Promise<string[]>;
  readDuplicate(operationId: string, path: string): Promise<{ path: string } | null>;
  hasPath(path: string): Promise<boolean>;
  duplicateFile(fromPath: string, toPath: string): Promise<{ path: string; materialized: boolean }>;
  // Moves one visible regular file to an empty name in one rename that
  // refuses to replace. Answers false where this filesystem has no such
  // rename, and the caller moves the file another way. Throws when the
  // destination is taken or the source is gone.
  moveFile(fromPath: string, toPath: string): Promise<boolean>;
  rename(fromPath: string, toPath: string): Promise<void>;
  // Records a delete of a file already gone from disk. Answers its row's id.
  delete(path: string): Promise<string>;
  // Puts back a file `delete` recorded, after the file is back on disk.
  undoDelete(path: string, momentId: string): Promise<void>;
}

export type WorkspaceVersionConflictResolution =
  | { kind: "keep-current" }
  | { kind: "apply-incoming" }
  | { kind: "apply-merged"; text: string };

export interface WorkspaceVersionConflictResolveOutcome {
  conflict: VersionedTextConflictRecord;
  // The first page of the conflicts still open after this resolution.
  remaining: WorkspaceVersionConflictPage;
}

// The save state of a live engine Y.Doc, derived from real settle outcomes.
// "saved" means the projection committed and the .md landed — nothing else may
// claim it. "changed-on-disk" means the settle committed but the FILE holds an
// edit made outside dohc, which the settle must not overwrite; the
// advice "error" carries (try another edit) is wrong there, so it gets its own
// state, exactly like "read-only".
// "file-locked" is transient by contract: another program holds the file's
// handle, the settle committed, and the provider retries with backoff until
// the handle releases — distinct from "error" so the surface can say
// what blocks the disk and that no user action is needed.
export type EngineYDocSaveState =
  | "saved-to-host"
  | "pending-share"
  | "settling"
  | "saved"
  | "error"
  | "file-locked"
  | "changed-on-disk";

export type EngineYDocSaveEvent = "start" | "outcome" | "status";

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
> & {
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
      settleDelayMs?: number;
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

export type WorkspaceEngineYDocOpenedSession = WorkspaceEngineYDocProviderSession & {
  readonly lineageAtOpen: "existing" | "absent";
};

// The session this layer holds, which keeps the evict the public one drops.
// `setTextAside` puts the text of a document whose file was deleted outside
// dohc in Notices and answers a handle to that write, or null without a draft
// store.
// `releaseIf` is asked as the daemon release starts; false refuses the close.
type RestartSafeYDocSession = WorkspaceEngineYDocProviderSession & {
  evict(): Promise<void>;
  setTextAside(): Promise<string | null>;
  close(options?: WorkspaceEngineYDocCloseOptions & { releaseIf?: () => boolean }): Promise<void>;
};

export interface WorkspaceEngineCapture {
  // Cancel convergence waits before producers and live sessions drain.
  beginShutdown(): void;
  // Starts the daemon capture health poll on the capture chain.
  start(): void;
  noteWriteDeferred(path: string): void;
  // Enqueues a settled watcher batch for engine capture. Synchronous and
  // non-throwing: the watcher's record chain never waits on the engine.
  observeFileEvents(events: readonly WatcherEvent[]): void;
  resyncFileObservation(): Promise<void>;
  observationDrainFailed(): void;
  // Restarts daemon capture that stopped and publishes a healthy outcome
  // only once capture runs again. Rejects with HistoryStillPausedError while
  // History is still paused.
  retryHistoryCapture(): Promise<void>;
  // Updates the daemon capture owner's live authorship state. Starting a run
  // is ordered before the caller launches agent work; clearing first flushes
  // the daemon so every write observed during the run retains its author.
  setActiveAgentRun(run: ActiveAgentRun | null): Promise<void>;
  // Registers engine-originated disk writes the watcher is about to observe;
  // matching observations skip engine re-capture. Returns a cancel function.
  registerExpectedEngineEvents(events: readonly ExpectedEngineEvent[]): () => void;
  // Writes text or bytes with an explicit per-operation author. This never changes the
  // workspace's ambient agent slot. Returns the resolved path where the
  // write landed. With `expectedContentHash`, it first settles every change
  // the daemon has seen, so none lands over this write, then writes only
  // while the file on disk still hashes to it, and otherwise throws
  // AuthoredTextChangedError. A caller that replaces a file the editor can
  // save holds that file's editor ordering around this call.
  writeAuthoredFile(
    absolutePath: string,
    content: string | Uint8Array,
    author: MomentWriteAuthor,
    options?: {
      createOnly?: boolean;
      signal?: AbortSignal;
      expectedContentHash?: string;
      requestId?: string;
      momentId?: string;
      versionId?: string;
      correlationId?: string;
      beforeWrite?: (resolvedAbsolutePath: string) => Promise<void>;
    },
  ): Promise<{
    resolvedAbsolutePath: string;
    materializeOutcome: string | undefined;
    objectId: string;
    momentId: string;
    deduped: boolean;
  }>;
  // Opens a live engine Y.Doc session for one rich file. The session journals
  // editor edits as ydoc.update ops and, on each debounced settle, projects
  // the Markdown in the daemon and writes the on-disk .md. While it is live
  // its path is marked live-ydoc-driven, so the watcher's observation of the
  // settle's own .md write is deferred. Re-captured as a moment.append, that
  // write would double-replicate on a shared workspace and collide with the
  // ydoc.update stream. The returned session's close() lifts the guard.
  // Rejects (secret path, already-live) propagate to the caller, which uses
  // the plain editor. A path-not-in-version reject must surface as a refusal,
  // never as a writable fallback.
  // Runs on the capture chain, so a version operation either vacates this
  // session or runs after it, never around it.
  //
  // Absent-head contract (canonical; the daemon and the client both point
  // here). The daemon does not refuse an open for a path the entered version
  // has no snapshot for: it binds an empty doc, which makes a just-created
  // file editable before capture ingests it. This layer owns the decision.
  // The bind is empty only with `head "absent"` and `lineage "absent"`. A
  // head-absent open with a lineage is a crash-orphaned draft whose CRDT rows
  // are the only copy of those edits, so it binds. For an empty bind, the
  // file on disk decides:
  //
  //   empty file         -> creation. Bind it. `createFile` writes "" with
  //                         `wx` and opens straight after.
  //   nothing on disk    -> the path is not in this version. Refuse, and the
  //                         caller must not downgrade to the plain editor.
  //   file with content  -> an uncaptured artifact. The empty bind carries no
  //                         seed, so settling it would erase the file. Refuse
  //                         the session only; the plain editor shows and
  //                         writes the real bytes.
  //
  // Size decides, not existence: on Windows `lstat` matches without regard to
  // case, so an open of `notes/CASEONLY.md` finds `notes/caseOnly.md` while
  // the daemon's case-sensitive head lookup does not, and existence alone
  // would settle an empty doc over the real file. The disk check runs on the
  // capture chain with the version binding, so a version switch cannot remove
  // the path between them and leave an empty writable editor over it.
  openRecordSession(path: string): Promise<RecordEditSession>;
  openYDocSession(input: {
    allowLossySourceSha256?: string;
    path: string;
    assertRecordWritable?: () => void;
    // `head` is the file head this state was read with, when the engine sent
    // one. An update with a head may be empty.
    onRemoteUpdate: (update: Uint8Array, head?: YdocDeliveredHead) => void;
    onLineageReplaced?: (
      update: Uint8Array,
      recoveredPaths: string[],
      head?: YdocDeliveredHead,
    ) => void;
    // `paused`: this file's queue for the server takes no more edits.
    onEditRefused?: (requestId: string, message: string, paused?: boolean) => void;
    // An edit of this owner's shared note is in its queue for the server.
    onOwnerEditQueued?: () => void;
    // A reopen found another object at this path: this document was moved,
    // or deleted and replaced. The session stops reopening and saves nothing
    // more, so the caller sets the editor's text aside.
    onObjectChanged?: () => void;
    // The file changed outside dohc, and capture holds that change until
    // this session closes. `unsaved` is whether the document has edits no
    // save carried. Called once per session.
    onChangedOutside?: (unsaved: boolean) => void;
    // Someone else's change removed text this device typed, without having
    // seen it. Only a shared session reports it; the engine keeps the
    // owner's copy.
    onTextRemoved?: (text: string) => void;
    contentKind?: YdocContentKind;
    // The honest save state for this document, reported on every settle:
    // "settling" when one starts, "saved" only when the projection and the.
    // Md actually landed, "error" when the settle failed and the file on
    // disk is therefore behind the editor. A failed settle must report: a
    // doc that keeps reading "Saved" over a stale (or empty) file is silent
    // data loss.
    // Tokens identify settles across daemon generations. Lifecycle events are
    // separate from visible state: a busy outcome still reports "settling".
    // Opening and corrective status reports claim no edits. `failure` is the
    // error a failed settle met; capture sends no read-only cause.
    onSaveState?: (
      state: EngineYDocSaveState,
      token: number,
      event: EngineYDocSaveEvent,
      authorCapacity?: boolean,
      readOnlyCause?: undefined,
      failure?: unknown,
      secret?: SecretPrefix | null,
    ) => void;
  }): Promise<WorkspaceEngineYDocOpenedSession>;
  // Save it again: the person chose to write a document back to its file
  // after the file was deleted outside dohc. The engine refuses every other
  // save over a deleted file, so this is the one thing that brings it back.
  // Puts back the file the engine last recorded at the path, empty when it
  // recorded none as New File leaves it, then saves the document over it.
  // A file that is there again is left as it is, and the save decides. A
  // session whose tab closed still holds the document when its close was
  // refused. Answers false, writing nothing, when no session holds it.
  saveDeletedFileAgain(path: string): Promise<boolean>;
  // Keep a copy: the person keeps a live note's outside change as a copy.
  // Puts the note's last saved text back in its file; that write keeps the
  // outside bytes first, as every write over bytes History lacks does.
  // Answers false, writing nothing, when no outside change is held there.
  keepOutsideChange(path: string): Promise<boolean>;
  // Flush + release any live Y.Doc session at or under a
  // path before a destructive op that does not run through the capture chain
  // itself (the delete IPC deletes on disk directly). Without this, a later
  // settle would resurrect the deleted file / orphan the object. No-op when
  // nothing is live at the path.
  // Answers a finisher the caller must call with the removal's outcome:
  // `true` when the path is gone, `false` when the removal failed. Only the
  // outcome decides whether a pending locked-write debt for that path is
  // cancelled or restored.
  settleAndCloseLiveSessionsForPath(pathOrPrefix: string): Promise<(removed: boolean) => void>;
  // Workspace lifecycle close: flush and retire every live editor session
  // before the capture releases its store.
  settleAndCloseAllLiveSessions(): Promise<void>;
  settleAndCloseLiveSessionsForSyncPause(): Promise<() => void>;
  // Version operations. Mutating operations run on the capture
  // chain; reads are served directly by the store (which already orders
  // reads after its own writes). All reject to the caller on failure.
  listVersions(options?: { includeArchived?: boolean }): Promise<WorkspaceVersionsSnapshot>;
  // Creates a named version forked from the active version's current disk
  // state and makes it active. Disk content is untouched (the fork starts as
  // an identical copy).
  createVersion(name: string): Promise<WorkspaceVersionsSnapshot>;
  // Captures current disk state into the active version, then rewrites the
  // workspace folder to the target version's engine-owned text files.
  switchVersion(versionId: string): Promise<WorkspaceVersionSwitchResult>;
  // One page of changed files between a version and a target (default Main),
  // with text sides hydrated for diffing. The first page (no afterPath)
  // captures the latest disk edits first so the answer is never stale; later
  // pages continue that same comparison.
  compareVersions(
    sourceVersionId: string,
    options?: { targetVersionId?: string; afterPath?: string },
  ): Promise<WorkspaceVersionComparePage>;
  // How many files differ between a version and Main (text and protected),
  // computed from the metadata listing without hydrating any text.
  compareVersionsChangedCount(sourceVersionId: string): Promise<number>;
  // Merges a named version into Main through the engine merge API. When Main
  // is the active version, merged results are materialized to disk.
  mergeVersionIntoMain(sourceVersionId: string): Promise<WorkspaceVersionMergeResult>;
  // Brings Main's changes into a named version made from Main, the same way.
  updateVersionFromMain(versionId: string): Promise<WorkspaceVersionMergeResult>;
  setVersionArchived(versionId: string, archived: boolean): Promise<void>;
  // One page of open conflicts; pass the previous page's nextAfterConflictId
  // to continue.
  listOpenConflictsPage(
    afterConflictId?: string,
    pair?: { sourceVersionId: string; targetVersionId: string },
  ): Promise<WorkspaceVersionConflictPage>;
  countOpenConflicts(): Promise<number>;
  // Open conflicts a merge left, per version they came from, read from at most
  // `pageLimit` pages without any conflict's text. `more` says the list ran on.
  countOpenMergeConflicts(
    pageLimit: number,
  ): Promise<{ versions: { versionId: string; count: number }[]; more: boolean }>;
  // Files dohc moved aside while saving because another program changed them
  // meanwhile. Each waits at a hidden name until saveKeptCopy moves it to a
  // visible copy beside its file.
  listKeptCopies(): Promise<{
    keptCopies: KeptCopy[];
    more: boolean;
    outsideWriteCopies?: [string, string, string][];
    protectedCopies?: ProtectedCopyRow[];
  }>;
  saveKeptCopy(id: number): Promise<KeptCopySaveResult>;
  // Protected text a sync replaced, kept on this computer until one of these
  // runs. Restore writes it back as a new change in protected History, so
  // History's restore reverses it; Discard removes it for good.
  restoreProtectedCopy(
    id: string,
    restoredBy?: "you" | "agent",
  ): Promise<{ path: string; status: "restored" }>;
  discardProtectedCopy(id: string): Promise<{ path: string; status: "discarded" }>;
  // Old versions of files kept on a drive that cannot tell dohc whether a
  // program still has one open. dohc never deletes them itself; these list
  // and delete them for a person or agent who accepted that risk.
  heldNoteChange(input: HeldNoteChangeInput): Promise<HeldNoteChangeResult>;
  listRetainedCopies(): Promise<RetainedCopiesListResult>;
  deleteRetainedCopies(copies: readonly RetainedCopy[]): Promise<RetainedCopiesDeleteResult>;
  resolveConflict(
    conflictId: string,
    resolution: WorkspaceVersionConflictResolution,
    pair?: { sourceVersionId: string; targetVersionId: string },
  ): Promise<WorkspaceVersionConflictResolveOutcome>;
  // History reads: the active version's moment timeline and one
  // moment's full payload. Reads drain the capture chain first so the
  // timeline the UI paints always includes the batch whose onRecorded
  // notification triggered the refresh (read-your-writes; the chain never
  // rejects, so this can only wait, not fail).
  // With objectId, the page holds only that file's moments in the active
  // version, across its renames.
  listMoments(input?: {
    versionId?: string;
    limit?: number;
    cursor?: HistoryCursor;
    objectId?: string;
    pathPrefix?: string;
  }): Promise<WorkspaceEngineMomentPage>;
  readMoment(momentId: string): Promise<WorkspaceEngineMomentDetail | null>;
  findRestoreReceipt(
    momentId: string,
    requestId: string,
  ): Promise<WorkspaceEngineRestoreResult | null>;
  // Whether keyed restore `requestId`, which recorded `momentId`, reached disk.
  publicationApplied(momentId: string, requestId: string): Promise<boolean>;
  // The ids of a file's moments in the active version after `momentId`,
  // newest first, deletes and renames included. Record-only sync rows never
  // touched the file, so they are passed over.
  listObjectMomentsAfter(objectId: string, momentId: string): Promise<string[]>;
  // Engine restore: returns the file to its state before the given
  // moment. Runs on the capture chain; records a forward "Restored <file>"
  // moment (history is never rewritten) and materializes the result to disk
  // with expected-event registration so the watcher's observation of our own
  // write is not re-captured. Undo = call again with the returned
  // restoredMomentId.
  // `expectedHeadMomentId` restores only while the file's newest moment,
  // after its disk state is captured, is still that one; otherwise it throws
  // RestoreHeadChangedError and changes nothing. `aloneInFolder` removes a
  // file the moment created only while nothing else is in its folder;
  // otherwise it throws RestoreFolderInUseError. `person` is who restores, as
  // desktop main read them when the request arrived; the restore moment names
  // them. A protected file's restore names nobody, as its other moments do.
  // A keyed restore names its expected head, so its delete publishes through
  // the engine's checked preimage and a retry can confirm it reached disk.
  restoreFileToBeforeMoment(
    momentId: string,
    person: Extract<MomentWriteAuthor, { kind: "human" }>,
    options?:
      | { expectedHeadMomentId?: string; aloneInFolder?: true; requestId?: undefined }
      | { expectedHeadMomentId: string; aloneInFolder?: true; requestId: string },
  ): Promise<WorkspaceEngineRestoreResult>;
  planUndoAgentRun(
    agentRunId: string,
    options?: {
      kind?: AgentRunUndoKind;
      hasOtherWindow?: () => boolean;
      reviewPaths?: readonly string[];
      isClosableLiveSession?: (path: string) => boolean;
      resolveAgentName?: (author: Extract<MomentAuthor, { kind: "agent" }>) => string;
    },
  ): Promise<PlanUndoAgentRunResult>;
  undoAgentRun(
    agentRunId: string,
    author: MomentWriteAuthor,
    options: (
      | { expectedTargets: readonly UndoAgentRunTarget[]; expectedPlanToken?: undefined }
      | { expectedPlanToken: string; expectedTargets?: undefined }
    ) & {
      kind?: AgentRunUndoKind;
      hasOtherWindow?: () => boolean;
      reviewPaths?: readonly string[];
    },
  ): Promise<UndoAgentRunResult>;
  // `author` names an agent's removal during a run an automation started, so
  // the removed record's claims carry the run's chain depth.
  undoAcceptedAppResponse(
    input: AppResponseUndoSelection,
    author?: MomentWriteAuthor,
  ): Promise<Omit<AppResponseUndoResult, "acceptanceId">>;
  // Stable-identity seam for the linked-chat rail: the active version's
  // engine object id for a path, or null when the engine does not own it.
  fileObjectIdForPath(path: string): Promise<string | null>;
  // The files on disk, of those `files` lists, that the active version does
  // not track, such as files over History's size limit or ones its rules
  // leave out. They have one copy for every version, so a change to one
  // changes it in Main too. null on Main, which never lists the files.
  notVersioned(files: () => Promise<readonly string[]>): Promise<string[] | null>;
  resolveFileForPath(path: string): Promise<{ objectId: string; path: string } | null>;
  // Reverse lookup for projections that must name a linked object's current
  // active-version path after renames.
  filePathForObjectId(objectId: string): Promise<string | null>;
  // Writes a generated Markdown artifact through this capture's canonical
  // VersionedTextStore and then materializes it to disk on the same serialized
  // chain as capture/version work. `expectedObjectId` is the update authority:
  // callers omit it only on first creation or an identical crash-retry.
  writeGeneratedTextFile(input: {
    path: string;
    text: string;
    expectedObjectId?: string;
    // Strict first-create mode: any existing engine object or disk file is a
    // collision, even when its bytes happen to equal the generated text.
    createOnly?: true;
    // Marker-validated recovery for legacy or crash-interrupted generated
    // files whose stable object id was not persisted by the caller. Existing
    // engine and disk text must both pass inside the serialized write.
    recoverExistingText?: WorkspaceGeneratedTextIdentityValidator;
    metadata?: ActorNeutralWriteMetadata;
  }): Promise<WorkspaceGeneratedTextWriteResult>;
  // Moves a generated Markdown artifact to another visible Markdown path,
  // preserving its stable engine object id. Repeating a completed archive is
  // a no-op that also repairs any unfinished disk materialization.
  archiveGeneratedTextFile(input: {
    fromPath: string;
    toPath: string;
    expectedObjectId?: string;
    // When expectedObjectId was not durably recorded, recover it atomically
    // from either the live source or an already-renamed archive destination.
    recoverExistingText?: WorkspaceGeneratedTextIdentityValidator;
    metadata?: ActorNeutralWriteMetadata;
  }): Promise<WorkspaceGeneratedTextArchiveResult>;
  // Refuses to archive a page this computer owns live, before anything
  // changes. archiveGeneratedTextFile checks again.
  checkGeneratedTextArchive(path: string): Promise<void>;
  // Whether an archive already moved a generated page in the engine: nothing
  // heads fromPath, and the page's object heads toPath.
  generatedTextArchiveMoved(input: {
    fromPath: string;
    toPath: string;
    expectedObjectId?: string;
  }): Promise<boolean>;
  // Engine-coordinated single-file rename (product rename flows call this
  // before moving the file on disk). When both sides are engine-owned text,
  // the engine records a rename moment — preserving the stable object id the
  // linked-chat rail keys on — and registers the expected watcher
  // observations. All other shapes (folders, binary, untracked) return a
  // no-op finisher and are captured as delete+write by the normal path.
  // `folder`: the source is a folder, so a page this computer owns under it refuses the move too.
  beginFileRename(
    fromPath: string,
    toPath: string,
    folder?: boolean,
  ): Promise<WorkspaceEngineRenameFinisher>;
  // Refuses as the move of `folder` would, while a page under it is live on
  // this computer. It changes nothing. A move checks this before it catches up.
  checkFolderMove(folder: string): Promise<void>;
  // Refuses as the move of the page at `path` would, while this computer owns it live. It changes nothing.
  checkPageMove(path: string): Promise<void>;
  // Runs an author's move or delete of `paths` while capture records nothing,
  // so the rows `work` records are the only rows the change leaves. Live
  // documents at or under the paths settle and close first. A move first
  // lands pending document writes on its source, as beginFileRename does.
  // `work` admits the paths, records the disk with recordDisk, changes the
  // disk, and then records the change; it undoes the disk change when a
  // record fails. `removed` names the paths the result left, so pending
  // document writes there are cancelled and the rest are restored.
  changePathsAs<Result>(
    paths: readonly string[],
    authored: {
      operation: "move" | "delete" | "duplicate";
      author: MomentWriteAuthor;
      operationId: string;
      folder?: boolean;
    },
    work: (engine: AuthoredPathChanges) => Promise<Result>,
    removed: (result: Result) => readonly string[],
  ): Promise<Result>;
  // Apply runs on the same capture chain as local batch capture and version
  // operations. The task owns apply, materialization, and the cursor commit.
  // Fetch and push run off the chain. Returned
  // active-version paths are materialized with expected-event suppression so
  // watcher observations of sync writes never become new local moments.
  // Data-safety contract: the task must give every pull page to the supplied
  // materializer before it commits that page's relay cursor. A failed page
  // remains available to the next pass instead of being skipped forever.
  runRelaySync<T>(task: (materializePage: MaterializeRelayPullPage) => Promise<T>): Promise<T>;
  withVersionLock<T>(work: () => Promise<T>): Promise<T>;
  restoreLockedProtectedFiles(): Promise<void>;
  // Journaled edits only. Owner-outbox acknowledgements use their live lane.
  onDurableLocalChange(handler: (path: string) => void): () => void;
  readonly shuttingDown: boolean;
  // Resolves when everything enqueued so far has been captured.
  flush(): Promise<void>;
  // Captures files the watcher has not reported yet. It scans the whole folder.
  captureUnreported(): Promise<void>;
  // Stops accepting work and resolves once in-flight capture is durably
  // written — the workspace shutdown chain awaits this so the last capture
  // is never dropped.
  stop(): Promise<void>;
}

export interface WorkspaceEngineCaptureOptions {
  workspaceId: string;
  rootPath: string;
  attachmentId: symbol;
  // Injectable for tests; production uses the required Rust workspace sessions.
  store?: CaptureVersionedTextStore;
  secretStore?: SecretFileStore;
  // Milliseconds on a monotonic clock, which times when the capture's delete
  // records and expected removals expire. A wall clock that steps forward
  // would expire them early. Injectable for tests; production reads
  // performance.now().
  monotonic?: () => number;
  // Injectable id seam (oracle/tests) for the correlationId stamped on every
  // capture/version/restore write. Omitted ⇒ a real randomUUID, identical to
  // today's behavior.
  createId?: () => string;
  // Test seams, set only by the desktop's DOHC_TEST_* switches. How long an
  // edit waits before its settle (omitted uses the provider's default), and a
  // gate the open-time settle of an unsettled document waits on.
  settleDebounceMs?: number;
  openSettleGate?: () => Promise<void>;
  onError?: (context: string, error: unknown) => void;
  // Sets a document's text aside in Notices and answers a handle to that
  // write. `discardUnsentState` removes the draft by that handle once a save
  // wrote the text, unless a later write wrote the same draft again.
  // `reason` says why the text is set aside, when that is not that a save was
  // interrupted.
  preserveUnsentState?: (input: {
    path: string;
    objectId: string;
    contentKind: YdocContentKind;
    doc: Y.Doc;
    reason?: "deleted";
  }) => Promise<string>;
  discardUnsentState?: (draftId: string) => Promise<void>;
  hasRetainedLiveDraft?: (path: string, objectId: string) => Promise<boolean>;
  waitForTypingRecovery?: () => Promise<void>;
  aroundVersionSwitch?: <T>(work: () => Promise<T>) => Promise<T>;
  writeTypingCheckpoint?: (checkpoint: OutageTypingCheckpoint) => Promise<void>;
  writeTypingCheckpointSync?: (checkpoint: OutageTypingCheckpoint) => void;
  onTypingCheckpointRecovered?: (path: string) => void;
  retireTypingCheckpoint?: (checkpoint: OutageTypingCheckpoint) => Promise<void>;
  // Outcome of each background HISTORY-CAPTURE task (batch capture and
  // reconciliation passes). With the engine as the workspace's sole
  // recorder, a persistently failing store means history capture fails
  // silently — this hook lets the product raise a capture-failure notice on
  // ok:false and clear it when a later pass succeeds. Deliberately narrower
  // than onError: version/restore operations reject to their caller (the UI
  // surfaces those directly) and best-effort rename coordination falls back
  // to plain capture, so neither means history is silently missing.
  // `detail` is the engine's own words for a store refusal, for a report.
  onCaptureOutcome?: (failure: WorkspaceEngineCaptureFailure, detail?: string | null) => void;
  // The engine found that this workspace's drive has no rename that refuses
  // to replace, so a save can lose another program's change made at the same
  // moment. Sticky: the drive does not change while the workspace is open.
  onAtomicPlacementUnavailable?: () => void;
  onRecoveryUnavailable?: (unavailable: boolean) => void;
  // Why protected files such as `.env` wait on the workspace secret key, such
  // as `key-missing`, or null while the key works.
  onSecretKeyUnavailable?: (reason: string | null) => void;
  onProtectedFilesLocked?: (locked: boolean) => void;
  onOutsideWriteCopies?: (
    paths: readonly (readonly [string, string, string])[] | null,
    readError: string | null,
  ) => void;
  // Protected text a sync replaced, kept on this computer: [path, id, keptAtMs].
  onProtectedCopies?: (
    copies: readonly (readonly [string, string, number])[] | null,
    readError: string | null,
  ) => void;
  onKeptFiles?: (paths: readonly (readonly [string, string])[]) => void;
  onRetainedCopies?: (summary: RetainedCopiesSummary) => void;
  onHeldFiles?: (files: CaptureFileHold[]) => void;
  onOutsideChanges?: (changes: OutsideChange[]) => void;
  onOutsideChangeTaken?: () => void;
  // Injectable disk mutation seam so tests can exercise mid-switch failures
  // without real fs faults. Defaults to careful direct fs writes with
  // containment checks.
  diskWriter?: EngineDiskWriter;
  // The reconnect-safe session owner supplies the daemon-backed text, secret,
  // and Y.Doc paths. Production cannot construct a capture without it.
  // Injectable stores still take precedence in focused tests.
  rustEngineSessions: EngineWorkspaceSessions;
  // Injectable only to simulate daemon generations in focused restart tests.
  openRustYDocProviderSession?: (options: EngineYdocProviderSessionOptions) => Promise<
    Omit<EngineYdocProviderSession, "artifactAssets"> & {
      artifactAssets?: EngineYdocProviderSession["artifactAssets"];
    }
  >;
  // The close-retry ladders' first delay and cap. Tests shrink them so a
  // retry window is milliseconds, not seconds.
  teardownRetryMs?: { initial: number; cap: number };
}

export type WorkspaceEngineCaptureFailure = EngineStoreRefusal | "other" | null;

export interface EngineDiskWriter {
  writeTextFile(absolutePath: string, text: string): Promise<void>;
  writeBinaryFile(absolutePath: string, bytes: Uint8Array): Promise<void>;
  deletePath(absolutePath: string): Promise<void>;
}

const ENGINE_MAIN_VERSION_ID = "main";

// The capture layer's schedule for retrying a teardown blocked by something
// that clears on its own. Mirrors the provider's settle-retry
// posture: the delay doubles up to the cap, which bounds how long the pending
// write stays disk-stale after the blocker lets go. Both teardown ladders —
// the close retry and the detached debt's payment — start from it.
const TEARDOWN_RETRY_INITIAL_MS = 1_000;
const TEARDOWN_RETRY_CAP_MS = 10_000;

// The lock can sit at any depth of a teardown failure: the escalated
// settling close's own refusal, or the pre-close settle failure carried as
// `cause` (YdocReleasedWithSettleFailureError wraps it, and wrappers above
// may add another layer).
function hasRefusalInCauseChain(error: unknown, refusal: (candidate: unknown) => boolean): boolean {
  let candidate = error;
  for (let depth = 0; depth < 4 && candidate != null; depth += 1) {
    if (refusal(candidate)) return true;
    candidate = (candidate as { cause?: unknown }).cause;
  }
  return false;
}

function isFileLockedCause(error: unknown): boolean {
  return hasRefusalInCauseChain(error, isFileLockedRefusal);
}

// The volume adds sharing permissions to new files, so the engine refused to
// write this one.
export function isVolumeSharesNewFilesCause(error: unknown): boolean {
  return hasRefusalInCauseChain(error, isVolumeSharesNewFilesRefusal);
}

// The engine refused to save the note because it is too dense to check.
export function isDocumentTooDenseCause(error: unknown): boolean {
  return hasRefusalInCauseChain(error, isDocumentTooDenseRefusal);
}

// Blocked by something that clears on its own — a program outside dohc
// holding the artifact, or dohc's own writers meeting inside SQLite. The same
// answer as the capture ladder's, and deliberately the same set the
// provider's own settle ladder re-arms on (`isTransientEngineRefusal`): every
// reader of this predicate is deciding whether something else is already
// retrying. Narrower than the provider's set and this cancels a live retry;
// wider and a failure nobody retries goes quiet.
//
// The two classes are still named apart wherever the answer differs: only the
// file lock leaves a durably pending write for the detached debt registry.
function isTransientEngineCause(error: unknown): boolean {
  return hasRefusalInCauseChain(error, isTransientEngineRefusal);
}

// An engine still taking in files: it refused the read, or its capture pass
// outlasted the settle budget.
function isCaptureBusy(error: unknown): boolean {
  return isWorkspaceUpdatingRefusal(error) || error instanceof EngineCaptureNotSettledError;
}

// Capture works unless it stopped. A deliberate rescan, such as a due
// refresh, `capture.reconcile` or a tracking-rule edit, replaces the watching
// layer: for a moment it reads not running while ready and neither degraded
// nor terminal (capture_driver.rs `PolicyChanged`). A failure reads degraded,
// and a stopped task degraded and terminal.
function outsideChangesOf(status: WatcherStatusResult): OutsideChange[] {
  return status.outsideChanges.map(({ path, firstObservedAtMs }) => ({ path, firstObservedAtMs }));
}

function captureWorks(status: WatcherStatusResult | undefined): boolean {
  return (
    status === undefined ||
    ((status.running || status.phase === "ready") && !status.degraded && !status.terminal)
  );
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
 * What the document may claim after a settle failed.
 *
 * `file-locked`: the settle committed and the write job is durably pending,
 * so the write outlives this attempt — the provider retries it while the
 * session lives and the detached debt registry pays it after close. Name the
 * blocker; the user's own file is held and no user action helps.
 *
 * `engine-store-busy`: dohc's own database was busy. Nothing of the user's is
 * held, nobody can act, and the provider's ladder retries — so the document is
 * still settling, and any other word would report a failure that has not
 * happened. This is the deliberate decision to stay quiet: store
 * contention gets no state of its own and no copy of its own, because there
 * is nothing to tell the user.
 *
 * A close is no exception: a teardown that meets a transient blocker either
 * keeps the session and is retried by the close ladder, or releases only
 * once the engine has the text and hands the artifact to the detached debt.
 * Either way a retry is coming, so the answer does not depend on where the
 * failure was raised.
 */
function settleFailureSaveState(error: unknown): EngineYDocSaveState {
  if (error instanceof YdocOwnerDraftPendingError) {
    return error.draft.pendingBytes === 0 &&
      (error.draft.state === "active" || error.draft.state === null) &&
      error.draft.acceptedCursor > 0
      ? "saved-to-host"
      : "pending-share";
  }
  if (isFileLockedRefusal(error)) return "file-locked";
  if (isEngineStoreBusyRefusal(error)) return "settling";
  return "error";
}

// The engine refuses a pending write whose preimage no longer matches the
// file: the external program edited it before releasing its lock. No amount
// of waiting changes that, so a retry ladder aimed at the lock has nothing
// left to wait for. A settle over a file deleted outside dohc gets the same
// refusal.
export function isConflictStaleTargetCause(error: unknown): boolean {
  return hasRefusalInCauseChain(error, isConflictStaleTargetRefusal);
}

// Peers outran this settle: remote edits drained under the session's lease, so
// the engine refuses rather than materializing a projection this session never
// saw. The adapter already resynced and settled once (`YdocLiveAdapter.settle`);
// a second refusal means the race is still on, and the answer to a race is to
// wait and try again. It rides the same INVALID_PARAMS/`retry: "no"` shape as a
// terminal refusal, so only this discriminator keeps the ladder from cancelling
// a write that would have landed.
function isRemoteUpdatesPendingCause(error: unknown): boolean {
  return hasRefusalInCauseChain(error, isYdocRemoteUpdatesPendingRefusal);
}

// The wire's own "do not try again" (`retry: no`). Read from a settle, that is
// a definite answer that this write cannot land — a preimage that no longer
// matches, a target turned read-only, an ACL that denies the replace. It is
// the opposite of a busy engine or a dropped transport, which answer nothing
// about the write and must keep retrying.
//
// Read from a close it would mean something else entirely (a refused release
// is terminal on the wire and still has to be retried), so every caller must
// know which call raised it.
function isTerminalRefusal(error: unknown): boolean {
  return error instanceof DaemonRefusalError && error.disposition === "terminal";
}

interface RegisteredExpectedEngineEvent extends ExpectedEngineEvent {
  expiresAtMs: number;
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
  return sha256Bytes(Y.encodeStateAsUpdate(doc)) === claimId;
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

function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// A settled projection is capped at MAX_PROJECTION_BYTES
// (crates/dohc-engine-collab/src/limits.rs), so a file bigger than that cannot
// be the settled artifact whatever its bytes are — the size alone answers the
// question. Hashing it anyway would hold a close open over a read as long as
// the file.
export const MAX_SETTLED_FILE_BYTES = 16 * 1024 * 1024;
const SECRET_SCAN_OVERLAP = 64;

type SettledFileDigest =
  // The file's bytes, hashed. Compare it with the settle's sha. `secret` is
  // the likely secret token the file holds, when the caller asked for a scan.
  | { kind: "sha256"; sha256: string; secret?: SecretPrefix | null }
  // The file cannot BE the settled artifact: gone, not a regular file, or
  // past the largest projection the engine can produce.
  | { kind: "changed" }
  // dohc could not check. This says nothing about the file's content, so the
  // caller must not report either a save or a change from it.
  | { kind: "unverifiable"; reason: string };

// Hash the workspace file a settle claims to have written. Streamed and
// bounded, and it refuses to read through a path that leaves the workspace.
async function digestSettledFile(
  rootPath: string,
  path: string,
  scan = false,
): Promise<SettledFileDigest> {
  const absolute = join(rootPath, path);
  // Containment first, the same check the disk writer runs before it writes
  // (createDefaultDiskWriter's assertContainedDir): a parent directory
  // replaced by a symlink redirects this read outside the workspace, and a
  // file out there that happened to match would report a save for an artifact
  // that is not in the workspace at all.
  let realRoot: string;
  let realParent: string;
  try {
    [realRoot, realParent] = await Promise.all([
      realpath(resolve(rootPath)),
      realpath(dirname(absolute)),
    ]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "changed" };
    return { kind: "unverifiable", reason: `the folder could not be read (${code ?? "unknown"})` };
  }
  if (!isInside(realRoot, realParent)) {
    return {
      kind: "unverifiable",
      reason: "the folder now resolves outside the workspace",
    };
  }
  try {
    const info = await lstat(absolute);
    // A symlink leaf is never an engine artifact — the disk writer refuses to
    // write through one — so the artifact is not here.
    if (info.isSymbolicLink() || !info.isFile()) return { kind: "changed" };
    if (info.size > MAX_SETTLED_FILE_BYTES) return { kind: "changed" };
    const hash = createHash("sha256");
    const decoder =
      scan && classifyEngineFilePath(path).kind === "tracked" ? new TextDecoder() : null;
    let secret: SecretPrefix | null = null;
    let tail = "";
    let read = 0;
    for await (const chunk of createReadStream(absolute)) {
      const bytes = chunk as Uint8Array;
      read += bytes.byteLength;
      // The file grew past the bound after its size was taken. Same answer,
      // and the read stops here rather than following it.
      if (read > MAX_SETTLED_FILE_BYTES) return { kind: "changed" };
      hash.update(bytes);
      if (decoder && secret === null) {
        const text = tail + decoder.decode(bytes, { stream: true });
        secret = likelySecretPrefix(text);
        tail = text.slice(-SECRET_SCAN_OVERLAP);
      }
    }
    const sha256 = hash.digest("hex");
    return scan ? { kind: "sha256", sha256, secret } : { kind: "sha256", sha256 };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "changed" };
    return { kind: "unverifiable", reason: `the file could not be read (${code ?? "unknown"})` };
  }
}

function pathBasename(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(index + 1) : path;
}

// A materialize/write refused solely because the filename is not writable on
// this host (a Windows-illegal name — colon/ADS, device name, 8.3 alias —
// arriving from a sync peer, or generated for one). Distinct from a generic
// "unsafe path" so the desktop can surface it as an actionable, user-facing
// diagnostic ("unsupported filename for this platform") instead of a silent
// console line. The file stays safe in engine state; only this host's disk
// cannot represent the name.
// A guarded restore that would remove a file found something else in its
// folder, so it removed nothing.
export class RestoreFolderInUseError extends Error {
  constructor(readonly path: string) {
    super(`${path} shares its folder with other files.`);
    this.name = "RestoreFolderInUseError";
  }
}

// A merge failed after some of the version's files were already in Main.
// Its message is the failure's own, for Copy details.
export class MergeStoppedPartwayError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause), { cause });
    this.name = "MergeStoppedPartwayError";
  }
}

// History's current rules refused a restore. An unreadable rules file's
// message leads with the files dohc could not read, so the error map names
// them after IPC turns the error into one string. The parser's text follows,
// for Copy details only.
export class RestorePolicyRefusalError extends Error {
  readonly reason: "path-not-admitted" | "policy-unreadable";
  readonly unreadable: readonly WorkspacePolicyPath[];
  constructor(
    refusal:
      | { reason: "path-not-admitted" }
      | { reason: "policy-unreadable"; unreadable: readonly WorkspacePolicyPath[]; detail: string },
  ) {
    super(
      refusal.reason === "policy-unreadable"
        ? `${refusal.unreadable.join(" and ")}: ${refusal.detail}`
        : "This history moment is no longer available.",
    );
    this.name = "RestorePolicyRefusalError";
    this.reason = refusal.reason;
    this.unreadable = refusal.reason === "policy-unreadable" ? refusal.unreadable : [];
  }
}

export function requirePublishedWrite(path: string, result: { materializeOutcome?: string }): void {
  if (result.materializeOutcome === "conflict" || result.materializeOutcome === "superseded") {
    throw new AuthoredTextChangedError(path);
  }
  if (result.materializeOutcome !== "applied") {
    throw new VersionedTextStoreError(
      "persist-failed",
      `dohc could not publish ${path}. Retry the write.`,
    );
  }
}

// A guarded restore found the file changed since its caller checked it.
export class AuthoredTextChangedError extends Error {
  constructor(readonly path: string) {
    super(`${path} changed since dohc read it.`);
    this.name = "AuthoredTextChangedError";
  }
}

export class RestoreHeadChangedError extends Error {
  constructor(readonly path: string) {
    super(`${path} changed since dohc checked it.`);
    this.name = "RestoreHeadChangedError";
  }
}

export class RestoreLocalChangesError extends Error {
  constructor(
    readonly path: string,
    detail = "Changed on this device since the last saved version.",
  ) {
    super(detail);
    this.name = "RestoreLocalChangesError";
  }
}

class RestorePathCollisionError extends Error {
  constructor(readonly path: string) {
    super(
      "Another file used this path while undoing this agent run. Review it in History instead.",
    );
    this.name = "RestorePathCollisionError";
  }
}

class RestoreOtherWindowError extends Error {
  constructor(readonly path: string) {
    super("Open in another window. Close that window and try again.");
    this.name = "RestoreOtherWindowError";
  }
}

export class UnsupportedWorkspacePathError extends Error {
  readonly code = "unsupported-name" as const;
  constructor(readonly workspacePath: string) {
    super(
      `This filename can't be written on this platform and was skipped on disk: ${workspacePath}`,
    );
    this.name = "UnsupportedWorkspacePathError";
  }
}

/** The workspace's write policy refuses this path; the same write cannot succeed later. */
export class EngineWritePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineWritePolicyError";
  }
}

// The refusal half of the absent-head contract stated on
// `WorkspaceEngineCapture.openYDocSession`: the entered version has no snapshot
// for this path and no artifact on disk, so the path is not in this version.
// Distinct from every other open refusal because the caller must not fall back
// to a writable plain editor — that editor would write the same phantom file
// the engine refusal just prevented.
export class YDocPathNotInVersionError extends Error {
  readonly code = "path-not-in-version" as const;
  constructor(
    readonly workspacePath: string,
    readonly versionId: string,
  ) {
    super(`${workspacePath} is not in version ${versionId}, so it cannot open for editing.`);
    this.name = "YDocPathNotInVersionError";
  }
}

export function isYDocPathNotInVersionError(error: unknown): error is YDocPathNotInVersionError {
  return error instanceof YDocPathNotInVersionError;
}

// The other half of the absent-head contract: the artifact IS on disk and
// holds content, but the entered version has no snapshot for it yet. The
// daemon seeds an absent-head bind from the head (actor.rs), so the doc would
// come up empty and the first settle would erase the file. Unlike
// YDocPathNotInVersionError this is an ordinary refusal: the file is really
// there, so the plain editor shows and writes its real bytes, and telling the
// user it is not in this version would be false.
export class YDocUncapturedArtifactError extends Error {
  readonly code = "uncaptured-artifact" as const;
  constructor(readonly workspacePath: string) {
    super(
      `${workspacePath} is on disk but not yet recorded in this version, so it cannot open a live session.`,
    );
    this.name = "YDocUncapturedArtifactError";
  }
}

// The absent-head decision raced a writer and its answer is already stale. Two
// ways in: content arrived while the release was in flight, leaving a session
// that can be neither handed back (the provider closed itself and dropped its
// subscriptions before the daemon refused) nor reopened (the refusal reinserts
// the daemon entry with its lease held); or the artifact appeared on disk while
// the release ran. Deliberately not a YDocPathNotInVersionError in either case:
// something is writing this path, so telling the user their version does not
// have it would be false.
export class YDocOpenRacedError extends Error {
  readonly code = "open-raced" as const;
  constructor(readonly workspacePath: string) {
    super(
      `${workspacePath} changed while it was opening, so this open's answer is already stale. Open it again.`,
    );
    this.name = "YDocOpenRacedError";
  }
}

export class YDocSessionClosedError extends Error {
  constructor(path: string, cause?: unknown) {
    super(`Y.Doc session for ${path} is closed.`, cause === undefined ? {} : { cause });
    this.name = "YDocSessionClosedError";
  }
}

// The open refused, and its session was not released. The daemon reinserts a
// refused close's entry with its lease held (ydoc_close_inner), so it may
// still own this document — which makes every refusal that describes the disk
// false, whatever the disk says. `main` answers this with `engineMayHoldDocument`: the
// document stays read-only with a retry, and the next open discharges the
// orphan this left behind.
export class YDocSessionUnreleasedError extends Error {
  readonly code = "session-unreleased" as const;
  constructor(
    readonly workspacePath: string,
    cause: unknown,
  ) {
    super(
      `${workspacePath} could not be released after the engine refused to open it, so the engine may still hold the document. It is read-only until a retry releases it.`,
      { cause },
    );
    this.name = "YDocSessionUnreleasedError";
  }
}

export function isYDocSessionUnreleasedError(error: unknown): error is YDocSessionUnreleasedError {
  return error instanceof YDocSessionUnreleasedError;
}

export class YDocRemovalInProgressError extends Error {
  readonly code = "removal-in-progress" as const;
  constructor(
    readonly workspacePath: string,
    readonly inProgress: string,
    readonly operation: "open" | "settle",
    readonly removalOperation: "delete" | "move",
  ) {
    super(
      operation === "open"
        ? `dohc could not open ${workspacePath}. ${inProgress}`
        : `dohc could not save ${workspacePath}. ${inProgress} Wait for that to finish. Then save again.`,
    );
    this.name = "YDocRemovalInProgressError";
  }
}

// A close released this file, but capture has not recorded the change made
// outside dohc to it. Opening now would take the file back and show the old
// version, so the open waits for capture.
export class YDocOutsideWriteWaitingError extends Error {
  readonly code = "outside-write-waiting" as const;
  constructor(
    readonly workspacePath: string,
    cause?: unknown,
  ) {
    super(
      `${workspacePath} changed outside dohc, and capture has not recorded that version yet.`,
      cause === undefined ? undefined : { cause },
    );
    this.name = "YDocOutsideWriteWaitingError";
  }
}

export function isYDocOutsideWriteWaitingError(
  error: unknown,
): error is YDocOutsideWriteWaitingError {
  return error instanceof YDocOutsideWriteWaitingError;
}

export function isYDocRemovalInProgressError(error: unknown): error is YDocRemovalInProgressError {
  return error instanceof YDocRemovalInProgressError;
}

// A detached locked-write payment that was cancelled after it started. The
// payment runs on the capture chain; the edges that cancel it do not, so a
// delete or move finisher can land while the payment sits in an awaited RPC.
// Internal to the retry ladder — it never reaches a caller.
class DetachedPaymentCancelledError extends Error {
  constructor(readonly workspacePath: string) {
    super(`locked-write payment for ${workspacePath} was cancelled before its settle could land`);
    this.name = "DetachedPaymentCancelledError";
  }
}

// What the on-disk artifact says about an otherwise-empty bind. "missing" is
// the only state that proves the path is not in this version; every other
// answer, including an unreadable one, refuses the session without making that
// claim.
type AbsentHeadDiskState = "missing" | "empty" | "content";

function startNoteInFormatTwo(doc: Y.Doc): Uint8Array | null {
  if (doc.store.clients.size > 0) return null;
  const note = markdownToYDoc("");
  try {
    return Y.encodeStateAsUpdate(note);
  } finally {
    note.destroy();
  }
}

async function absentHeadDiskState(rootPath: string, path: string): Promise<AbsentHeadDiskState> {
  // lstat, never stat: a symlink LEAF resolves outside the workspace, and the
  // rest of capture already refuses those. It reports as content so the engine
  // session is refused without claiming the path is gone.
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(join(rootPath, path));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    // Unreadable is not gone. Refuse the session, but never tell the user the
    // version does not have a file we simply could not read.
    return "content";
  }
  if (info.isSymbolicLink() || !info.isFile()) return "content";
  return info.size === 0 ? "empty" : "content";
}

// Exported for direct tests of the typed host-unsafe rejection; production
// callers omit `platform` so it defaults to the real host. This is a
// materialize boundary (generated Markdown is written to the local disk), so
// it opts into the host-unsafe-name check, gated to Windows.
export function assertGeneratedMarkdownPath(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const check = validateUserMaterializePath(path, { platform });
  if (!check.ok && check.reason === "unsupported-name") {
    throw new UnsupportedWorkspacePathError(path);
  }
  if (
    !check.ok ||
    check.normalized !== path ||
    !check.normalized.toLocaleLowerCase("en-US").endsWith(".md")
  ) {
    throw new Error(`Generated text must use a safe visible Markdown path: ${path}`);
  }
  return check.normalized;
}

function assertGeneratedTextRecoveryIdentity(
  path: string,
  text: string,
  validate: WorkspaceGeneratedTextIdentityValidator,
): void {
  let matches = false;
  try {
    matches = validate(text);
  } catch {
    // A recovery validator is evidence, not an execution surface: any parser
    // failure is simply a non-match and must fail closed.
  }
  if (!matches) {
    throw new Error(`Generated Markdown ownership marker does not match: ${path}`);
  }
}

export type DiskTextState =
  // Confirmed absent (ENOENT/ENOTDIR): the engine file, if any, was deleted.
  | { kind: "absent" }
  // Engine-ownable UTF-8 text within the size cap.
  | { kind: "text"; text: string; sha256: string }
  // Engine-ownable binary content within the binary cap.
  | { kind: "binary"; bytes: Buffer; sha256: string; byteLength: number }
  // Present but not engine-ownable (binary, oversized, or non-UTF-8 text).
  // `sha256` is carried only for genuine UTF-8 text that is merely over the
  // text cap: a Y.Doc settle is not bounded by that cap, so its own
  // materialization can land here, and the self-write check needs the same
  // sha-precise identity every other branch uses.
  | {
      kind: "untracked-content";
      sha256?: string;
      reason: "oversized-text" | "oversized-binary" | "non-utf8" | "non-file";
    }
  // Transiently unreadable (EACCES/EBUSY/...): leave engine state alone.
  | { kind: "unreadable" };

/**
 * What the engine can own of a file the caller names ABSOLUTELY, for an
 * import into a share view's store.
 *
 * The rule is the capture's, not a second copy of it: the same media-type
 * test, the same UTF-8 round trip, the same caps. An import that classified
 * content its own way would disagree with the capture about the same bytes.
 * A symlink source reads as `untracked-content` here, so a share view refuses
 * to propose content reached through a link.
 */
export function readDiskContent(absolutePath: string): Promise<DiskTextState> {
  return readDiskTextState(dirname(absolutePath), basename(absolutePath));
}

/**
 * The same rule for a file the caller has opened and identified, such as a
 * dropped file: the bytes come from the handle, never from the path again.
 * `path` names the file for the media-type test.
 */
export async function readOpenedDiskContent(
  handle: FileHandle,
  path: string,
): Promise<DiskTextState> {
  const info = await handle.stat();
  if (!info.isFile()) return { kind: "untracked-content", reason: "non-file" };
  return diskContentOf(path, info.size, () => handle.readFile());
}

async function readDiskTextState(rootPath: string, path: string): Promise<DiskTextState> {
  const absolute = join(rootPath, path);
  try {
    // lstat, never stat: a symlink LEAF dereferences outside the workspace
    // (notes/today.md -> /outside/secret.md), and capturing its target would
    // record foreign content into durable engine history as owned text. The
    // scan path (scanWorkspaceFiles) and versionedFileWorkspace already
    // refuse symlinks; the live watcher can still emit the symlink path
    // itself, so this shared read refuses it too.
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      return { kind: "untracked-content", reason: "non-file" };
    }
    if (!info.isFile()) {
      return { kind: "untracked-content", reason: "non-file" };
    }
    return await diskContentOf(path, info.size, () => readFile(absolute));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    return { kind: "unreadable" };
  }
}

// The capture's rule for a regular file's bytes: media type, size caps and
// the UTF-8 round trip. `size` comes from the stat that found the file, and
// `read` reads its bytes.
async function diskContentOf(
  path: string,
  size: number,
  read: () => Promise<Buffer>,
): Promise<DiskTextState> {
  if (!isTextMediaType(mediaTypeForPath(path), path)) {
    if (size > MAX_ENGINE_CAPTURE_BINARY_BYTES) {
      return { kind: "untracked-content", reason: "oversized-binary" };
    }
    const bytes = await read();
    if (bytes.length > MAX_ENGINE_CAPTURE_BINARY_BYTES) {
      return { kind: "untracked-content", reason: "oversized-binary" };
    }
    return { kind: "binary", bytes, sha256: sha256Bytes(bytes), byteLength: bytes.byteLength };
  }
  if (size > MAX_ENGINE_CAPTURE_TEXT_BYTES) {
    return { kind: "untracked-content", reason: "oversized-text" };
  }
  const bytes = await read();
  if (bytes.length > MAX_ENGINE_CAPTURE_TEXT_BYTES) {
    // Bytes in hand: carry the sha so a settle's own oversized
    // materialization is recognizable as our write. The size-only early-out
    // above cannot because it deliberately refuses to load the file.
    return {
      kind: "untracked-content",
      sha256: sha256Bytes(bytes),
      reason: "oversized-text",
    };
  }
  const text = bytes.toString("utf8");
  // The engine only stores text that round-trips through UTF-8; anything
  // else is binary in disguise, not engine-ownable as text.
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    if (
      liveDocumentKindForPath(path) === "scene" ||
      bytes.length > MAX_ENGINE_CAPTURE_BINARY_BYTES
    ) {
      return {
        kind: "untracked-content",
        sha256: sha256Bytes(bytes),
        reason: "non-utf8",
      };
    }
    return { kind: "binary", bytes, sha256: sha256Bytes(bytes), byteLength: bytes.byteLength };
  }
  return { kind: "text", text, sha256: sha256Utf8(text) };
}

// readDiskSecretState for text dohc keeps or restores. The leaf check alone
// would read through a folder that links outside the workspace. It reads the
// path the check resolved, so a folder swapped for a link after the check
// can't redirect the read.
async function readContainedSecretState(
  rootPath: string,
  path: string,
): ReturnType<typeof readDiskSecretState> {
  const { resolvedAbsolute } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: join(rootPath, path),
    spelled: path,
    label: "Protected file path",
    access: "entry",
  });
  return await readDiskSecretState(dirname(resolvedAbsolute), basename(resolvedAbsolute));
}

// Like readDiskTextState but for secret-classified paths: `.env` has no text
// media type, so the media-type heuristic is skipped — any regular file whose
// bytes round-trip through UTF-8 within the size cap is capturable secret
// text. Everything else mirrors the text rules (symlink refusal, size cap,
// confirmed-absent vs transiently-unreadable).
async function readDiskSecretState(
  rootPath: string,
  path: string,
): Promise<Exclude<DiskTextState, { kind: "binary" }>> {
  const absolute = join(rootPath, path);
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      return { kind: "untracked-content", reason: "non-file" };
    }
    if (!info.isFile()) {
      return { kind: "untracked-content", reason: "non-file" };
    }
    if (info.size > MAX_ENGINE_CAPTURE_TEXT_BYTES) {
      return { kind: "untracked-content", reason: "oversized-text" };
    }
    const bytes = await readFile(absolute);
    if (bytes.length > MAX_ENGINE_CAPTURE_TEXT_BYTES) {
      return { kind: "untracked-content", reason: "oversized-text" };
    }
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) {
      return { kind: "untracked-content", reason: "non-utf8" };
    }
    return { kind: "text", text, sha256: sha256Utf8(text) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    return { kind: "unreadable" };
  }
}

// A disk mutation the engine performs when materializing a version's text
// files (switch, merge into the active version, conflict resolution).
// `protected: true` marks a secret-backed file: its plaintext exists only in
// this in-memory operation on its way to the workspace folder (the single
// authorized materialization boundary) and is validated against the secret
// floor instead of the tracked-path policy.
type MaterializeOperation =
  | { kind: "write"; path: string; text: string; protected?: boolean }
  | { kind: "write-binary"; path: string; bytes: Uint8Array }
  | { kind: "delete"; path: string; protected?: boolean };

// Delete first so a case or Unicode normalization alias cannot remove a new write.
function deletesBeforeWrites(operations: readonly MaterializeOperation[]): MaterializeOperation[] {
  return [
    ...operations.filter((operation) => operation.kind === "delete"),
    ...operations.filter((operation) => operation.kind !== "delete"),
  ];
}

function policyTracksPath(path: string, policy: WorkspaceEnginePolicySnapshot): boolean {
  return resolveEffectivePolicy({
    path,
    filesPolicy: policy.filesPolicy,
    visibilityPolicy: policy.visibilityPolicy,
  }).tracked;
}

// The secret floor decides which paths the encrypted driver owns. Policy is
// deliberately not consulted: the floor can never be unmarked by.dohc files.
function isSecretPath(path: string): boolean {
  return classifyEngineFilePath(path).kind === "secret";
}

async function orderFileSteps(
  engine: CaptureVersionedTextStore,
  steps: { path: string; delete: boolean }[],
): Promise<string[]> {
  if (engine.orderFileSteps && steps.some(({ path }) => isFolderMarkerPath(path))) {
    return engine.orderFileSteps(steps);
  }
  return steps.map(({ path }) => path);
}

function assertEngineWritablePath(
  path: string,
  policy: WorkspaceEnginePolicySnapshot,
  options: { protected?: boolean } = {},
): void {
  // The disk-materialize boundary runs Check A + Check B (win32): a name that
  // cannot be written on this disk is refused here (and surfaced) while
  // classification/capture/store writes stayed permissive (Check A only).
  const check = validateUserMaterializePath(path, { platform: process.platform });
  if (!check.ok && check.reason === "unsupported-name") {
    throw new UnsupportedWorkspacePathError(path);
  }
  if (!check.ok || check.normalized !== path) {
    throw new EngineWritePolicyError(`Engine refused to write unsafe workspace path: ${path}`);
  }
  if (options.protected) {
    // A protected materialization may only ever land on a secret-classified
    // path — plaintext from the secret store can never be redirected to an
    // ordinary (searchable, exportable, text-captured) location.
    if (!isSecretPath(path)) {
      throw new Error(`Engine refused to write protected content to a non-secret path: ${path}`);
    }
    return;
  }
  if (isSecretPath(path)) {
    throw new EngineWritePolicyError(
      `Engine refused to write secret path through the text flow: ${path}`,
    );
  }
  if (!policyTracksPath(path, policy)) {
    throw new EngineWritePolicyError(`Engine refused to write non-engine-owned path: ${path}`);
  }
}

// The engine's write of a file whole: the resolved workspace path, the
// temp's name, and the bytes.
type EngineReplaceFile = (
  path: string,
  temporary: string,
  data: string | Uint8Array,
) => Promise<void>;

// Exported for direct regression tests of the containment invariants below;
// production code always goes through WorkspaceEngineCaptureOptions.diskWriter
// defaulting.
// With `replaceFile`, the engine writes the temp after the checks here. On
// macOS and Windows a temp Node creates takes the folder's inherited ACL
// entries; the engine gives it the replaced file's ACL instead.
export function createDefaultDiskWriter(
  rootPath: string,
  replaceFile?: EngineReplaceFile,
): EngineDiskWriter {
  // Symlink containment (the same defense versionedFileWorkspace applies to
  // its write path):
  //   1. Before mkdir, the nearest existing ancestor must resolve inside the
  //      workspace root, so `mkdir -p` can never create directories through
  //      a symlinked ancestor outside the workspace;
  //   2. after mkdir, the real parent directory must still resolve inside
  //      the root;
  //   3. the leaf itself must not be a symlink. The write replaces the leaf,
  //      so a link there would silently become a plain file.
  async function assertContainedDir(absoluteDir: string): Promise<void> {
    const [realRoot, realDir] = await Promise.all([
      realpath(resolve(rootPath)),
      realpath(absoluteDir),
    ]);
    if (!isInside(realRoot, realDir)) {
      throw new Error(`Engine write escaped the workspace root: ${absoluteDir}`);
    }
  }
  async function assertContainedNearestAncestor(absoluteDir: string): Promise<void> {
    let candidate = resolve(absoluteDir);
    const rootResolved = resolve(rootPath);
    for (;;) {
      try {
        await assertContainedDir(candidate);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Missing segment: walk up to the nearest existing ancestor. Any
        // other failure (including escape) is a refusal.
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
      const parent = dirname(candidate);
      if (parent === candidate || candidate === rootResolved) {
        throw new Error(`Engine write escaped the workspace root: ${absoluteDir}`);
      }
      candidate = parent;
    }
  }
  async function assertLeafNotSymlink(absolutePath: string): Promise<Stats | undefined> {
    try {
      const info = await lstat(absolutePath);
      if (info.isSymbolicLink()) {
        throw new Error(`Engine refused to write through a symlink: ${absolutePath}`);
      }
      return info;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    }
  }
  //   4. the path's real location must not be an area dohc reserves. Steps 1-3
  //      prove the write stays inside the root; they cannot prove it stays out
  //      of `.dohc`. A symlinked ancestor (`notes -> .dohc`) resolves inside
  //      the root and passes all three, so engine-owned text would land on the
  //      workspace's own control plane. `assertEngineWritablePath` refuses that
  //      spelling; this refuses it wherever the path leads.
  //      Resolved as an ENTRY in every case: this writer never follows a leaf
  //      link — step 3 refuses one, and rm removes one as a link — so only the
  //      parent chain decides. It runs before mkdir, so a reserved ancestor
  //      cannot have directories created through it either.
  //      It answers with the resolution it judged, and every step after it
  //      works on that path. Re-walking the spelling would let an ancestor
  //      alias swapped after the check redirect the mkdir, the checks, and the
  //      write to somewhere no rule was applied.
  async function assertResolvedArea(absolutePath: string, label: string) {
    return await assertResolvedWorkspacePath({
      rootPath,
      absolutePath,
      spelled: absolutePath,
      label,
      access: "entry",
    });
  }
  // Each target has one temp name, and the chain writes one file at a time.
  // A temp left by a stopped write can hold a secret's plaintext, so the next
  // write or delete of that target removes it. The name is lowercased, so a
  // case-variant spelling on a case-insensitive disk finds the same temp.
  function temporaryFor(target: string): string {
    const name = createHash("sha256")
      .update(basename(target).toLowerCase())
      .digest("hex")
      .slice(0, 16);
    return join(dirname(target), `.dohc-write-${name}.tmp`);
  }
  // A page that turns folder `d` into a file deletes what `d` held, then
  // writes `d`, and a rename can't replace a folder. The folder goes only
  // when it holds nothing but empty folders, as the engine's materializer
  // clears one. A file or link in it keeps it, and the write fails as before.
  // Answers its folders deepest first, or undefined when anything else is in it.
  async function emptyFolderTree(folder: string): Promise<string[] | undefined> {
    const folders: string[] = [];
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const inner = entry.isDirectory()
        ? await emptyFolderTree(join(folder, entry.name))
        : undefined;
      if (!inner) return undefined;
      folders.push(...inner);
    }
    return [...folders, folder];
  }
  // Text and bytes take the same four checks in the same order, so they take
  // one path through them. FileHandle.writeFile defaults a string to UTF-8
  // and ignores the encoding for a Uint8Array, so one call serves both. Two
  // copies of a security sequence can drift; one cannot.
  // The bytes go to a flushed `.dohc-write-` sibling, which capture ignores,
  // and a rename puts them in place. The target holds its old bytes or the
  // new ones, never a cut-off file, even if the app stops mid-write.
  async function writeEngineFile(absolutePath: string, data: string | Uint8Array): Promise<void> {
    await assertContainedNearestAncestor(dirname(absolutePath));
    // Entry mode, so this is the resolved parent chain plus the held-back
    // name: the directories are canonical and only the leaf is still spelling.
    const { relative: workspacePath, resolvedAbsolute: target } = await assertResolvedArea(
      absolutePath,
      "Engine write path",
    );
    const dir = dirname(target);
    await mkdir(dir, { recursive: true });
    await assertContainedDir(dir);
    const replaced = await assertLeafNotSymlink(target);
    // rmdir refuses a folder that filled since the walk, so no file goes. A
    // folder swapped for a link since the walk resolves elsewhere and stops it.
    if (replaced?.isDirectory()) {
      const real = await realpath(target);
      for (const folder of (await emptyFolderTree(target)) ?? []) {
        if ((await realpath(folder)) !== join(real, relative(target, folder)))
          throw new Error(`${workspacePath} changed on disk while dohc cleared it.`);
        await rmdir(folder);
      }
    }
    if (replaceFile) {
      await replaceFile(workspacePath, basename(temporaryFor(target)), data);
      return;
    }
    await atomicReplaceFile(
      target,
      async (temporary) => {
        const mode = replaced?.isFile() ? 0o600 : 0o666;
        const handle = await open(temporary, "wx", mode).catch(
          async (error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
            // A stopped write left it. Remove it rather than write through it.
            await rm(temporary, { force: true });
            return open(temporary, "wx", mode);
          },
        );
        try {
          if (replaced?.isFile()) await keepPermissions(handle, replaced);
          await handle.writeFile(data);
          await handle.sync();
        } catch (error) {
          await handle.close().catch(() => undefined);
          throw error;
        }
        await handle.close();
      },
      { temporary: temporaryFor(target), syncDirectory: true },
    );
  }
  return {
    writeTextFile: writeEngineFile,
    writeBinaryFile: writeEngineFile,
    async deletePath(absolutePath) {
      // The parent may be absent: a device that never had the folder still
      // receives the delete. The resolver refuses a missing root or a broken
      // ancestor link. With no parent there is nothing to remove, so the
      // delete stops before it changes the disk.
      const { resolvedAbsolute: target, parentPresent } = await assertResolvedArea(
        absolutePath,
        "Engine delete path",
      );
      if (!parentPresent) return;
      // rm on a symlink removes the link itself, never the target, so a
      // symlink leaf needs no extra handling here.
      await rm(target, { force: true });
      await rm(temporaryFor(target), { force: true });
    },
  };
}

// The temp takes only the owner's bits of the file it replaces. Node can't
// read a file's ACL, and a Linux ACL's mask shows as the group bits, so
// copying the group or other bits could let someone read what the ACL denied.
// The engine's materializer keeps only the owner's bits on a Unix where it
// can't check for an ACL (`temp_mode` in materialize.rs). The temp starts
// owner-only, so a failed copy leaves it so and never fails the write.
async function keepPermissions(handle: FileHandle, replaced: Stats): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const temp = await handle.stat();
    await handle.chmod((replaced.mode & 0o700) | (temp.uid === replaced.uid ? 0 : 0o600));
  } catch {
    // The new bytes matter more than the copied mode.
  }
}

// A person's own file change reads as a local file edit in History, as their
// disk edits always have; the author names them. Agents and automations write
// through dohc.
function localFileOrApi(author: MomentWriteAuthor): "local-file" | "api" {
  return author.kind === "human" ? "local-file" : "api";
}

export function createWorkspaceEngineCapture(
  options: WorkspaceEngineCaptureOptions,
): WorkspaceEngineCapture {
  const { workspaceId, rootPath, attachmentId } = options;
  const monotonic = options.monotonic ?? (() => performance.now());
  const createId = options.createId ?? (() => randomUUID());
  const teardownRetry = options.teardownRetryMs ?? {
    initial: TEARDOWN_RETRY_INITIAL_MS,
    cap: TEARDOWN_RETRY_CAP_MS,
  };
  const reportError =
    options.onError ??
    ((context: string, error: unknown) => {
      console.error(`[desktop] workspace engine capture ${context} failed for ${rootPath}:`, error);
    });
  // The diagnostic sink runs inside the catch handlers of the daemon-recovery
  // path, where a throw becomes an unhandled rejection — in Electron main, a
  // crash dialog. Reporting a failure must never be able to cause one.
  const onError = (context: string, error: unknown): void => {
    try {
      reportError(context, error);
    } catch {
      // There is nothing left to report the reporting failure to.
    }
  };
  const diskWriter =
    options.diskWriter ??
    createDefaultDiskWriter(
      rootPath,
      process.platform === "darwin" || process.platform === "win32"
        ? async (path, temporary, data) => {
            const { replaceFile } = await engineStore();
            if (!replaceFile) throw new Error("This engine can't write a file whole.");
            await replaceFile({ path, temporary, data });
          }
        : undefined,
    );
  const outsideCopies = outsideWriteCopies({ workspaceId, rootPath, attachmentId });
  let lastOutsideCopies: [string, string, string][] | null = null;
  let reportedOutsideCopies: string | null = null;
  const reportOutsideWriteCopies = async () => {
    let readError: string | null = null;
    const failed = (error: unknown) => {
      readError ??= `${join(rootPath, ".dohc/local/outside-write-copies")}\n${errorMessage(error)}`;
    };
    try {
      lastOutsideCopies = await outsideCopies.list(failed);
    } catch (error) {
      failed(error);
    }
    const serialized = JSON.stringify([lastOutsideCopies, readError]);
    if (serialized !== reportedOutsideCopies) {
      try {
        options.onOutsideWriteCopies?.(lastOutsideCopies, readError);
        reportedOutsideCopies = serialized;
      } catch (error) {
        onError("outside copy notices", error);
      }
    }
    return lastOutsideCopies;
  };
  const protectedCopies = protectedWriteCopies({ workspaceId, rootPath, attachmentId });
  let lastProtectedCopies: ProtectedCopyRow[] | null = null;
  let reportedProtectedCopies: string | null = null;
  // Rows carry path, id and time only. Every failure the copies can raise
  // names a path: parse errors become fixed text in protectedWriteCopies.
  const reportProtectedCopies = async () => {
    let readError: string | null = null;
    const failed = (error: unknown) => {
      readError ??= `${join(rootPath, PROTECTED_COPIES_PATH)}\n${errorMessage(error)}`;
    };
    try {
      lastProtectedCopies = await protectedCopies.list(failed);
    } catch (error) {
      failed(error);
    }
    const serialized = JSON.stringify([lastProtectedCopies, readError]);
    if (serialized !== reportedProtectedCopies) {
      try {
        options.onProtectedCopies?.(lastProtectedCopies, readError);
        reportedProtectedCopies = serialized;
      } catch (error) {
        onError("protected copy notices", error);
      }
    }
    return lastProtectedCopies;
  };

  let liveStores: ReturnType<typeof createCaptureLiveStores> | null = null;
  function daemonStores() {
    liveStores ??= createCaptureLiveStores(
      { workspaceId, rootPath, attachmentId },
      options.rustEngineSessions,
      captureWaitAbort.signal,
    );
    return liveStores;
  }

  let store: CaptureVersionedTextStore | null = options.store ?? null;
  let secretStore: SecretFileStore | null = options.secretStore ?? null;
  let expectedEvents: RegisteredExpectedEngineEvent[] = [];
  let observationDrainUnavailable = false;
  let observationResync: Promise<void> = Promise.resolve();
  let stopped = false;
  let shuttingDown = false;
  const durableLocalListeners = new Set<(path: string) => void>();
  let ydocOpenAbort = new AbortController();
  const captureWaitAbort = new AbortController();
  // Quit cancels capture waits at once. A save dohc accepted before quit waits
  // on this one instead, which ends when the work queued before quit has run,
  // so the save still reaches the disk.
  const admittedCaptureWaitAbort = new AbortController();
  let daemonCaptureHealthTimer: ReturnType<typeof setTimeout> | null = null;
  let daemonCaptureHealthQueued = false;
  // A healthy watcher batch cannot clear the workspace notice while any dead
  // editor session is still rejecting the user's edits. Each names its path.
  const deadYDocSessions = new Map<object, string>();
  // Dead-session failures are an independent penalty, so retain the latest
  // watcher/health result when that penalty is added and later removed.
  let backgroundCaptureHealthy = true;
  // The fingerprint fence's classification from the latest background pass.
  // Set when a pass failed because the engine refused this
  // workspace's database, cleared by the next pass that reached the store.
  let storeRefused: EngineStoreRefusal | null = null;
  let storeRefusedDetail: string | null = null;
  const pendingCollectionAdoptionProviders = new Map<
    string,
    {
      binding: EngineWorkspaceBinding;
      provider: EngineYdocProviderSession;
    }
  >();
  let pendingCollectionAdoptionDrain: Promise<void> | null = null;

  const publishCaptureOutcome = (): void => {
    const failure =
      backgroundCaptureHealthy && deadYDocSessions.size === 0 ? null : (storeRefused ?? "other");
    options.onCaptureOutcome?.(
      failure,
      failure !== null && failure === storeRefused ? storeRefusedDetail : null,
    );
  };

  const emitCaptureOutcome = (ok: boolean): void => {
    backgroundCaptureHealthy = ok;
    publishCaptureOutcome();
  };

  const clearDeadYDocSession = (token: object): void => {
    if (!deadYDocSessions.delete(token)) return;
    if (deadYDocSessions.size === 0) publishCaptureOutcome();
  };

  // The authoritative live-session registry. One entry per
  // path with a live engine Y.Doc session; the single-canonical reservation
  // guarantees at most one session per path. Every lifecycle op that rewrites
  // or removes a path (version switch/merge/create, rename, delete) coordinates
  // through this registry — flushing + releasing the session first — so a later
  // settle can never write a stale projection into a new version, resurrect a
  // moved/deleted path, or orphan the object.
  //
  // Capture coexistence is sha-precise, not a blanket skip: a healthy live
  // session's own settle .md self-write is suppressed by its expected-event sha
  // (registered in onSettled before the disk write), so a genuine external edit
  // to a live path is captured normally instead of silently dropped. Only a
  // session whose teardown is failing is blanket-deferred (its reservation may
  // still be held and the on-disk state is indeterminate).
  interface LiveYDocSession {
    path: string;
    // The version active when the session opened. A version op invalidates it,
    // which is exactly why every version op must vacate live sessions first.
    versionId: string;
    session: RestartSafeYDocSession;
    publicSession: WorkspaceEngineYDocProviderSession | null;
    recordWriters: Set<Promise<void>>;
    closing: boolean;
    // "live": healthy; sha-precise suppression, external edits captured.
    // "dead-generation": the daemon generation died; the canonical doc still
    // holds the user's text and a later op can rebuild a generation around it.
    // "failing-close": close/settle threw during teardown; the reservation may
    // still be held and the on-disk state is indeterminate. Only teardown
    // clears this — a recovering generation must never lift it.
    status: "live" | "dead-generation" | "failing-close";
    // No caller ever received this session: it exists because a refused open
    // could not release it, so nothing else will ever close it and the next
    // open of this path must discharge it before binding. A handed-out
    // session is the opposite case — its holder and the version ops converge
    // its teardown, and a second open must still refuse (ydoc-session-busy).
    orphaned: boolean;
    // Flush + tear down, releasing the reservation, then drop the registry
    // entry — only on success. On failure the entry is retained as
    // failing-close and the error propagates (never swallowed on this
    // data-integrity-critical teardown). Reused by the returned session's
    // close(), the renderer close IPC, and every lifecycle op below.
    close: (opts?: WorkspaceEngineYDocCloseOptions) => Promise<void>;
    // This session's own way to apply a delete directly,
    // read only while `status` is "failing-close":
    // `observeFileEvents`'s synchronous delete pass calls it at
    // watcher-delivery time instead of relying solely on the TTL-bounded
    // no-debt tombstone map. A close-retry ladder's own doubling delay
    // caps at the same 10s as that TTL, so a delete landing right after
    // one retry can otherwise expire before the next retry arrives to ask.
    armRemovalSuppression: (expected: boolean, deletedSeq: number) => void;
    // Capture holds a change made outside dohc to this session's file.
    changedOutside: () => void;
    // Takes that change into the note, or holds it when the note cannot take it.
    takeOutsideWrite: () => void;
    // Whether the session is healthy with no unsaved edits, pending record writers, or outside changes.
    isClean: () => boolean;
  }
  const liveYDocSessions = new Map<string, LiveYDocSession>();
  const keptOutsideChanges = new Map<string, string>();
  // Paths whose close released the file while capture still held a change
  // made outside dohc to it. An open of one waits for that change first.
  const outsideWritesUnrecorded = new Map<string, boolean>();
  // Whether capture still holds a change made outside dohc to this path.
  async function outsideWriteWaits(path: string, diskProbed = false): Promise<boolean> {
    const engine = await engineStore();
    await engine.flushCapture?.();
    if ((await engine.watcherStatus?.())?.deferredWrites.includes(path)) return true;
    if (!diskProbed) return false;
    const versionId = await activeVersionIdOf(engine);
    const snapshot = await engine.readTextFile({ workspaceId, versionId, path });
    const disk = await digestSettledFile(rootPath, path);
    return disk.kind === "sha256" && snapshot?.sha256 !== disk.sha256;
  }
  // Set-aside drafts of a deleted file's text that a newer draft or a save
  // replaced, and that the draft store has not removed yet. Every later draft
  // step and the capture's stop try again, so none lingers as a duplicate.
  // Each is a handle to one write: the store keeps a draft that a later write
  // wrote again, so a removal here never deletes text that is current.
  const obsoleteDrafts = new Set<string>();
  const discardObsoleteDrafts = async (): Promise<void> => {
    for (const draft of [...obsoleteDrafts]) {
      try {
        await options.discardUnsentState?.(draft);
        obsoleteDrafts.delete(draft);
      } catch (error) {
        onError("discard of a set-aside draft", error);
      }
    }
  };

  function borrowRecordSession(entry: LiveYDocSession): RecordEditSession {
    const owner = entry.publicSession;
    if (owner === null || entry.closing || entry.orphaned || entry.status === "failing-close") {
      throw new Error("The record is closing. Try again after it closes.");
    }
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    entry.recordWriters.add(released);
    let closing: Promise<void> | null = null;
    const run = <T>(operation: () => Promise<T>): Promise<T> => {
      if (closing !== null)
        return Promise.reject(new Error(`Y.Doc session for ${entry.path} is closed.`));
      return operation();
    };
    const applyDecidedLocalUpdate: WorkspaceEngineYDocProviderSession["applyDecidedLocalUpdate"] = (
      decide,
      onArmed,
      applyOptions,
    ) =>
      run(() =>
        owner.applyDecidedLocalUpdate(decide, onArmed, {
          ...applyOptions,
          idempotencyKey: applyOptions?.idempotencyKey ?? createId(),
        }),
      );
    return {
      applyDecidedLocalUpdate,
      settleNow: (opts) => run(() => owner.settleNow(opts)),
      close() {
        closing ??= (async () => {
          entry.recordWriters.delete(released);
          release();
        })();
        return closing;
      },
    };
  }
  // The detached locked-write debts, by path: each entry is the payment
  // routine its arming session left behind, plus the way to re-arm it. The
  // registry is what lets other lifecycle edges find a debt whose session is
  // gone, and it is the single owner record — the debt's own timer stands down
  // when the registry no longer names its routine.
  //
  // A debt leaves the registry only on PROOF, and the proof must be that this
  // write landed — never that some adjacent operation returned Ok. An
  // operation merely attempting proves nothing: a payment that met the lock
  // again, a delete that failed, a release that failed all keep the debt. Nor
  // does a neighbour's success: a settle handed to another session, a close
  // that raced a newer update, a delete that removed the path each say
  // something true about themselves and nothing about the write this debt
  // owes.
  //
  // A STAND-DOWN is the one other exit: the engine answered that this write
  // can never land, so the ladder reports it and gives up. Absence therefore
  // reads "landed or abandoned", never "landed" alone.
  interface DetachedLockedDebt {
    pay: () => Promise<void>;
    arm: () => void;
    // Cancel the write this debt owes. A retained retry session is a DAEMON
    // LEASE and is not cancellable: dropping the reference leaves it with no
    // owner, and every later open of that path is refused ydoc-session-busy
    // until the daemon restarts. So discard releases the lease, and a
    // refused release puts the debt back — release-only — rather than
    // letting go of it. Rejects when the lease is still held.
    discard: () => Promise<void>;
    // Set once the write is abandoned for good. A stood-down debt keeps its
    // entry with this flag set. If it deleted the entry, `beginFileRename`
    // would read that absence as proof the write landed and record the
    // stale pre-lock artifact as if it had. The flag lets the rename seam
    // tell "abandoned" from "landed"; `onError` already carries the
    // stand-down's message, so nothing here needs to repeat it.
    //
    // Cleared only by proof, never by attempt: a
    // materialized settle of this exact path (`onSettled`) is the moment
    // "its last edit reached disk" becomes true, so that is what clears it —
    // an open alone proves only that no lease is held, not that anything
    // landed. The delete/move seams and the watcher's own external-delete
    // capture all cancel a debt outright (never restore a cancelled one), so
    // a removed path drops its marker the same way.
    stoodDown: boolean;
  }
  const detachedLockedDebts = new Map<string, DetachedLockedDebt>();

  // A delete-shaped watcher event that named a path with no debt to clean
  // up yet: `cleanupDetachedDebtForEvent`'s own
  // `has(path)` gate correctly does nothing there, but a close's transient
  // retry ladder runs off the capture chain for as long as
  // TEARDOWN_RETRY_CAP_MS allows — seconds wide in production — and can
  // still register a fresh debt for that same path afterward. Recording
  // the deletion here (not a raw disk stat, which cannot tell "deleted"
  // from "never written yet" — the same absence either way) lets the
  // registration door (`scheduleDetachedLockedSettle`) ask "did the
  // watcher just tell me this exact path is gone" instead.
  //
  // A later recreation does not invalidate it. A session that opened before
  // the delete can still be mid-retry-ladder when a different session
  // recreates the path, and invalidating the tombstone on recreation would
  // let the old session's late debt arm and settle its stale canonical
  // doc over the new file. The memory discriminates by which session is
  // registering instead: `deletedSeq` is compared against that session's
  // own open at the consuming door, so a session that opened before
  // the delete (the stale one) still cancels, and a session that opened
  // after it (the recreation's own) arms normally — see
  // `consumeRecentExternalDeleteWithNoDebt`.
  const recentExternalDeletesWithNoDebt = new Map<
    string,
    { deletedSeq: number; expiresAtMs: number; expected: boolean }
  >();
  // The order this capture saw a session open, a delete arrive and a settle
  // start in. "Which came first" reads this, never the clock: a millisecond
  // clock ties when two of them land in one millisecond, and a wall clock
  // can step backward.
  let observationSeq = 0;
  const nextObservationSeq = (): number => ++observationSeq;
  // Swept in place, at most once per prune window. A bulk deletion of a
  // large tree calls `noteExternalDeleteWithNoDebt` once per path, and none
  // of those paths has crossed its 10s TTL within the burst, so a sweep on
  // every insert would be quadratic and find nothing to prune. Throttling
  // turns a burst of N inserts into one O(map size) sweep. A skipped sweep
  // is safe: `consumeRecentExternalDeleteWithNoDebt` checks its own entry's
  // expiry directly, so an expired tombstone can never match.
  const RECENT_EXTERNAL_DELETE_PRUNE_INTERVAL_MS = 1_000;
  let recentExternalDeletesPrunedAtMs = -Infinity;
  function pruneRecentExternalDeletesWithNoDebt(): void {
    const nowMs = monotonic();
    if (nowMs - recentExternalDeletesPrunedAtMs < RECENT_EXTERNAL_DELETE_PRUNE_INTERVAL_MS) {
      return;
    }
    recentExternalDeletesPrunedAtMs = nowMs;
    for (const [path, entry] of recentExternalDeletesWithNoDebt) {
      if (entry.expiresAtMs <= nowMs) recentExternalDeletesWithNoDebt.delete(path);
    }
  }
  function noteExternalDeleteWithNoDebt(path: string, expected: boolean, deletedSeq: number): void {
    pruneRecentExternalDeletesWithNoDebt();
    recentExternalDeletesWithNoDebt.set(path, {
      deletedSeq,
      expiresAtMs: monotonic() + EXPECTED_ENGINE_EVENT_EXPIRY_MS,
      expected,
    });
  }
  // Consumes the memory only for a session whose own open predates the
  // recorded delete — the stale incarnation this delete actually orphaned.
  // A session opened after the delete (the path's later recreation, or any
  // fresh open past that point) reads no match and arms normally: its
  // content is not what the deletion removed. Returns the reason the
  // recorder itself observed (`expected`: dohc's own removal, e.g. a
  // version switch's materialization; or external), so the cancellation
  // trace can name which — the recorder is the only place that verdict is
  // still known once the debt itself would otherwise treat it as generic.
  // Checks the entry's own expiry here too, not only via the throttled
  // sweep above: this is the door correctness actually depends on, so it
  // must never trust a sweep that may have been skipped this window.
  function consumeRecentExternalDeleteWithNoDebt(
    path: string,
    sessionOpenedSeq: number,
  ): { expected: boolean } | null {
    pruneRecentExternalDeletesWithNoDebt();
    const entry = recentExternalDeletesWithNoDebt.get(path);
    if (
      entry === undefined ||
      entry.expiresAtMs <= monotonic() ||
      sessionOpenedSeq > entry.deletedSeq
    ) {
      return null;
    }
    recentExternalDeletesWithNoDebt.delete(path);
    return { expected: entry.expected };
  }

  // Take matching debts out of the registry without deciding their fate: the
  // caller is about to attempt a removal, and only its OUTCOME says whether
  // they are cancelled or restored. Suspended debts have no timer (the
  // registry no longer names their routine), so nothing fires meanwhile.
  function suspendDetachedDebts(
    match: (path: string) => boolean,
  ): Array<[string, DetachedLockedDebt]> {
    const suspended: Array<[string, DetachedLockedDebt]> = [];
    for (const [path, debt] of [...detachedLockedDebts.entries()]) {
      if (!match(path)) continue;
      detachedLockedDebts.delete(path);
      suspended.push([path, debt]);
    }
    return suspended;
  }

  // The removal happened: cancel with a trace. A delayed payment would reopen
  // the old path and recreate a deleted file or a moved-from tree — the
  // clobber inverted. Nothing durable is lost: the edits stay in the object's
  // lineage, which is where a deleted document's text lives anyway.
  function cancelSuspendedDebts(
    suspended: Array<[string, DetachedLockedDebt]>,
    reason: string,
  ): void {
    for (const [path, debt] of suspended) {
      // The debt may hold a retry session whose release the daemon
      // refused — the only session that can free that path's lease
      // Discarding the debt without closing it strands
      // the lease, and restoring or recreating the path then answers
      // ydoc-session-busy until the daemon restarts.
      void debt.discard().catch((error: unknown) => {
        onError(`ydoc close retry of ${path}`, error);
      });
      onError(
        `ydoc close retry of ${path}`,
        new Error(
          `locked-write retry cancelled: ${reason} removed the path while a pending write waited; the edits remain in the document lineage`,
        ),
      );
    }
  }

  // The removal did not happen (the same lock can block a trash/move too), so
  // the path still exists and still owes its write: put the debts back and
  // re-arm them.
  function restoreSuspendedDebts(suspended: Array<[string, DetachedLockedDebt]>): void {
    for (const [path, debt] of suspended) {
      if (detachedLockedDebts.has(path)) continue;
      detachedLockedDebts.set(path, debt);
      debt.arm();
    }
  }

  // A destructive operation is an interval, not an instant. The seam vacates
  // sessions and suspends debts on the capture chain, main does the disk work
  // off the chain, and only then does the finisher decide the debts' fate. The
  // suspend/cancel pair covers the debts that exist at each end of that
  // interval; a REMOVAL WINDOW covers the interval itself.
  //
  // It is what the cancel alone cannot do. A payment that starts inside
  // the window passes its ownership check, reaches its settle, and parks in the
  // RPC; the finisher's cancel then lands at the client while the daemon is
  // already writing. A settle cannot be recalled, so the path the user just
  // deleted or moved away comes back. Refusing the payment while the window is
  // open is the only point where the answer still stops a write.
  //
  // A window opens on the capture chain and a payment runs on the capture
  // chain, so no payment can be in flight when one opens. That is why the
  // window needs no drain: refusing the starts is the whole fence.
  interface RemovalWindow {
    match: (path: string) => boolean;
    operation: "delete" | "move";
    // What another operation tells the user when it has to wait for this one.
    inProgress: string;
  }
  const removalWindows = new Set<RemovalWindow>();
  function openRemovalWindow(window: RemovalWindow): () => void {
    removalWindows.add(window);
    return () => {
      removalWindows.delete(window);
    };
  }
  // A release may be sent again. It is sent until the engine confirms the
  // hold ended, waiting longer between tries while the engine is busy, so the
  // change does not finish while capture is still held. Only the engine can
  // confirm it: by answering the release, or by being unable to answer for
  // the hold's workspace or session, since a hold ends with its handle, its
  // session and its process. This capture stopping confirms nothing, because
  // stopping flushes capture through the same gate before it closes the
  // handle. A hold that ended early refused every record under it, and the
  // change restored the disk. A hold nobody can release ends with its lease.
  async function endCaptureHold(
    release: (holdId: string) => Promise<boolean>,
    holdId: string,
  ): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        if (!(await release(holdId)))
          onError(
            "capture release",
            new Error("The capture hold ended before the change finished."),
          );
        return;
      } catch (error) {
        if (captureHoldIsGone(error)) return;
        onError("capture release", error);
        await new Promise((resolve) => setTimeout(resolve, Math.min(50 * 2 ** attempt, 5_000)));
      }
    }
  }

  // The hold cannot outlive these: the workspace's handle is gone, the
  // session it was made in expired or needs a reconnect, the daemon is down
  // or restarting, or the sessions are shutting down. A busy engine is none
  // of them, so a release is sent again.
  function captureHoldIsGone(error: unknown): boolean {
    return (
      (error instanceof DaemonRefusalError &&
        (error.wireCode === "WORKSPACE_UNAVAILABLE" || error.wireCode === "SESSION_EXPIRED")) ||
      isEngineSessionReconnectError(error) ||
      error instanceof EngineDaemonUnavailableError ||
      error instanceof EngineWorkspaceSessionsClosedError ||
      error instanceof EngineWorkspaceShuttingDownError
    );
  }

  // Renews the hold at a third of its lease while the change runs. A renewal
  // the engine refuses means the hold ended: every record under it refuses,
  // and the change restores the disk, so nothing more is sent.
  function keepCaptureHold(
    renew: (holdId: string) => Promise<boolean>,
    holdId: string,
    leaseMs: number,
  ): { stop(): void } {
    const every = Math.max(1_000, Math.floor(leaseMs / 3));
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      let renewed = false;
      try {
        renewed = await renew(holdId);
      } catch (error) {
        onError("capture renew", error);
        renewed = !captureHoldIsGone(error);
      }
      if (renewed && !stopped) timer = setTimeout(tick, every);
    };
    timer = setTimeout(tick, every);
    return {
      stop() {
        stopped = true;
        clearTimeout(timer);
      },
    };
  }

  // Lands every pending document write at either end of a move, on the
  // capture chain. A write on the source side that did not land refuses the
  // move, so it never carries a stale file away from newer edits.
  async function payDebtsBeforeMove(
    fromPath: string,
    endpointMatch: (path: string) => boolean,
    isSourceSide: (path: string) => boolean,
    action: "rename" | "duplicate" = "rename",
  ): Promise<void> {
    for (const endpoint of [...detachedLockedDebts.keys()]) {
      if (!endpointMatch(endpoint)) continue;
      const debt = detachedLockedDebts.get(endpoint);
      if (!debt) continue;
      await debt.pay();
      const after = detachedLockedDebts.get(endpoint);
      if (!after) continue;
      if (after.stoodDown) {
        if (!isSourceSide(endpoint)) continue;
        // Explorer renders this verbatim (the dohc-interface skill): what
        // happened, why, then one instruction per sentence.
        throw new Error(
          `dohc could not ${action} ${fromPath}. dohc gave up on writing ${endpoint} earlier, so its last edits never reached disk. The edits stay in the document's history. Open ${endpoint} to write them again. Then ${action} ${fromPath} again.`,
        );
      }
      // Why the payment did not land decides what the user is told. A
      // removal window over the endpoint holds every payment for it, so
      // the lock may be long gone and "close that program" would send
      // the user after nothing.
      const removal = removalWindowFor(endpoint);
      throw new Error(
        removal
          ? `dohc could not ${action} ${fromPath}. ${removal.inProgress} Wait for that to finish. Then ${action} again.`
          : `dohc could not ${action} ${fromPath}. Another program still has ${endpoint} open, so the last edits are not on disk yet. Close that program. Then ${action} again.`,
      );
    }
  }
  function removalWindowFor(path: string): RemovalWindow | null {
    for (const window of removalWindows) {
      if (window.match(path)) return window;
    }
    return null;
  }

  async function openRestartSafeRustYDocSession(input: {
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
    // The first generation's answers to "does the entered version have a
    // snapshot for this path", "did the daemon resume durable CRDT state", and
    // "does that state hold updates the file may not".
    // Reported out because the absent-head contract (see
    // `WorkspaceEngineCapture.openYDocSession`) is decided by the caller, not
    // here: later generations reopen an already-admitted document.
  }): Promise<{
    session: RestartSafeYDocSession;
    head: "present" | "absent";
    lineage: "existing" | "absent";
    unsettled: boolean;
  }> {
    const sessions = options.rustEngineSessions;
    const openProvider = options.openRustYDocProviderSession ?? openEngineYdocProviderSession;
    const workspace = {
      workspaceId,
      rootPath,
      attachmentId,
    };
    let canonicalDoc: Y.Doc | null = null;
    let canonicalLineageClaimId: string | null = null;
    // The object this session opened, and the part of its history the engine
    // has recorded. A claim made while the session's generation was gone must
    // name this object and cover this history before main keeps the document
    // under it.
    let sessionObjectId: string | undefined;
    let recordedStateVector: Uint8Array | null = null;
    // This document contains only admitted work. Pending originals must never
    // enter a neutral recovery base, which would erase their authorship.
    let recordedDoc = new Y.Doc();
    type PendingRecord = {
      readonly update: Uint8Array;
      readonly options: NonNullable<Parameters<EngineYdocProviderSession["applyLocalUpdate"]>[1]>;
      readonly editorVisible: boolean;
      acknowledged: boolean;
      journalFinished?: boolean;
      durableNotified?: boolean;
      ownerOutbox?: boolean;
      sent: boolean;
      mayHaveRecorded?: boolean;
      uncertainFailures: number;
      lastUncertainFailureAt: number | null;
      unanswered: { error: unknown } | null;
      refusal: { error: unknown; editorVisible: boolean } | null;
    };
    const pendingRecords = new Set<PendingRecord>();
    let pendingUpdateBytes = 0;
    const removePendingRecord = (record: PendingRecord): void => {
      if (pendingRecords.delete(record)) pendingUpdateBytes -= record.update.byteLength;
    };
    const clearPendingRecords = (): void => {
      pendingRecords.clear();
      pendingUpdateBytes = 0;
    };
    const notifyDurable = (record: PendingRecord): void => {
      if (
        !record.acknowledged ||
        !record.journalFinished ||
        record.durableNotified ||
        record.ownerOutbox ||
        stopped ||
        shuttingDown
      )
        return;
      record.durableNotified = true;
      for (const handler of durableLocalListeners) {
        try {
          handler(input.path);
        } catch (error) {
          onError("durable edit observer", error);
        }
      }
    };
    const acknowledge = (record: PendingRecord, doc: Y.Doc): void => {
      if (record.acknowledged) return;
      record.acknowledged = true;
      removePendingRecord(record);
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
    const queuedOriginals = new Set<{ update: Uint8Array; options: PendingRecord["options"] }>();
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
      if (!checkpointBase || !canonicalDoc || !sessionObjectId || !options.writeTypingCheckpoint)
        return null;
      const snapshot = new Y.Doc();
      try {
        Y.applyUpdate(snapshot, Y.encodeStateAsUpdate(canonicalDoc));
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
          updates: [...pendingRecords, ...queuedOriginals].map((r) => ({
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
      pendingRecords.size === 0 &&
      queuedOriginals.size === 0 &&
      Buffer.from(Y.encodeStateAsUpdate(canonicalDoc)).equals(
        Buffer.from(Y.encodeStateAsUpdate(recordedDoc)),
      );
    const retireLastCheckpoint = async (): Promise<void> => {
      const retired = lastCheckpoint;
      if (retired) await options.retireTypingCheckpoint?.(retired);
      if (lastCheckpoint === retired) lastCheckpoint = null;
    };
    const checkpointWriter = createTypingCheckpointWriter<OutageTypingCheckpoint>({
      write: (snapshot) => options.writeTypingCheckpoint!(snapshot),
      writeSync: options.writeTypingCheckpointSync,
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
      if (!options.writeTypingCheckpoint) return;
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
    const unregisterCheckpoint = registerTypingCheckpoint(
      workspaceId,
      flushCheckpoint,
      () => checkpointBase !== null && !checkpointTypingIsDurable(),
      { checkpointId, path: input.path },
      flushCheckpointSync,
      () => checkpointBase !== null,
    );
    const retireCheckpointIfDurable = (): void => {
      if (!checkpointBase || !checkpointTypingIsDurable()) return;
      options.onTypingCheckpointRecovered?.(input.path);
      if (!dead && current !== null) checkpointBase = null;
      if (checkpointTimer !== null) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }
      void checkpointWriter.flush(null).catch((error) => onError("Remove saved typing", error));
    };
    let queuedUpdateBytes = 0;
    let queuedUpdateCount = 0;
    let localGeneration = 0;
    const announceReplacement = (
      update: Uint8Array,
      recoveredPaths: string[],
      head?: YdocDeliveredHead,
    ): void => {
      localGeneration += 1;
      input.onLineageReplaced(update, recoveredPaths, head);
    };
    // Across IPC, renderer and main need separate ownership. Main retains at
    // most 32 MiB and 4096 originals, including queued IPC calls.
    // Main owns originals across provider generations; the adapter needs wire
    // strings for its standalone retry ladder. Sharing ownership would couple
    // these lifetimes. Both queues are bounded independently.
    const refuseRecord = (record: PendingRecord, error: unknown, unanswered = false): boolean => {
      if (record.refusal !== null) return record.refusal.editorVisible;
      record.refusal = { error, editorVisible: record.editorVisible };
      const refusedUpdates = [record.update];
      const refusedEditorRecords = record.editorVisible ? [record] : [];
      let later = false;
      for (const pending of pendingRecords) {
        if (pending === record) {
          later = true;
          continue;
        }
        if (!later || !refusedUpdates.some((update) => ydocUpdateDependsOn(pending.update, update)))
          continue;
        pending.refusal = { error, editorVisible: pending.editorVisible };
        refusedUpdates.push(pending.update);
        if (pending.editorVisible) refusedEditorRecords.push(pending);
        removePendingRecord(pending);
      }
      removePendingRecord(record);
      checkpointEdited();
      // Caller-confirmed writes report their own refusal. Only lost editor
      // content, including dependent typing, needs a notice and recovery copy.
      if (refusedEditorRecords.length === 0) return false;
      record.refusal.editorVisible = true;
      const reason = error instanceof Error ? error.message : "";
      // This file's queue for the server takes no more: the server refused an
      // earlier edit, or too many wait to reach it.
      const paused = reason.includes("owner-outbox-frozen");
      const explanation = reason.includes("pending-edits-limit")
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
      const message = `dohc could not save ${what} to "${input.path}". ${explanation} Open Notices. Use Save copy on this file's recovery row.`;
      onError(`Y.Doc local update of ${input.path}`, new Error(message, { cause: error }));
      input.onEditRefused?.(refusedEditorRecords[0]!.options.idempotencyKey ?? "", message, paused);
      return true;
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

    const markDead = (unreleased: EngineYdocProviderSession | null): void => {
      releaseObligation ??= unreleased;
      current = null;
      checkpointUnresolved();
      input.onDead();
      if (dead) return;
      dead = true;
      deadYDocSessions.set(deadSessionToken, input.path);
      publishCaptureOutcome();
    };

    // A dead session that later rebuilds a generation is live again — leaving
    // it marked dead would defer capture of the path forever and keep an honest
    // workspace notice up about a session that recovered. The dead generation's
    // lease went with it (a live one would have made this open refuse), so the
    // release obligation it left behind is discharged too.
    const markAlive = (): void => {
      releaseObligation = null;
      if (dead) {
        dead = false;
        clearDeadYDocSession(deadSessionToken);
        retireCheckpointIfDurable();
        input.onAlive();
      }
      retireCheckpointIfDurable();
    };

    // `generation` is always the `openEngineYdocProviderSession` ladder
    // (production never overrides the DI seam), whose raw adapter layer
    // already swallows `ydoc-session-not-found` before it can reach here
    // (`YdocAdapterSession.close`, packages/workspace-engine-client/src/ydoc/
    // ydocLiveAdapter.ts) — and neither call below passes
    // `settleOnRefusal: false`, the ladder's only rethrow path, so the error
    // that does escape is by construction never that refusal. A settle:false
    // release retries once, settling, before giving up.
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
    const settleCovers = new Map<string, number>();
    // Puts text in Notices through the app's draft store, and answers a
    // handle to the write. A refusal tells the person, since the text is then only in
    // the open document.
    const preserveText = async (
      doc: Y.Doc,
      contentKind: YdocContentKind | undefined,
      reason?: "deleted",
    ): Promise<string> => {
      try {
        if (!sessionObjectId || contentKind === undefined || !options.preserveUnsentState) {
          throw new Error("Y.Doc recovery has no object identity.");
        }
        return await options.preserveUnsentState({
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
    const openGeneration = async (
      seedAbsentLineage: boolean,
      openOptions?: { retryTransportErrors?: boolean },
    ): Promise<EngineYdocProviderSession> => {
      // A stopped capture has closed the workspace's engine session, and
      // nothing would close one opened now.
      if (stopped) throw closedError();
      return await sessions.run(
        workspace,
        async (binding) => {
          const generation = ++generations;
          if (typeof binding.client.onEvent !== "function") {
            throw new Error("Rust engine client does not expose Y.Doc event delivery.");
          }
          let opened: EngineYdocProviderSession | null = null;
          let refusedEditorVisible: boolean | null = null;
          const opening = {
            updates: [] as { update: Uint8Array; head?: YdocDeliveredHead }[],
            installed: false,
          };
          const requestReconnect = (error: unknown): void => {
            if (opened === null || closed || !isEngineSessionReconnectError(error)) {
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
            ...(options.settleDebounceMs !== undefined
              ? { settleDebounceMs: options.settleDebounceMs }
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
            preserveUnsentState: options.preserveUnsentState
              ? async (doc) => {
                  await preserveText(doc, opened?.contentKind);
                }
              : undefined,
            onLocalEditError: requestReconnect,
            onLocalUpdateAcknowledged: (id, lane) => {
              for (const record of pendingRecords) {
                if (record.options.idempotencyKey === id) {
                  record.ownerOutbox = lane === "owner-outbox";
                  if (canonicalDoc !== null) acknowledge(record, canonicalDoc);
                  recordedStateVector = Y.encodeStateVector(recordedDoc);
                }
              }
              if (lane === "owner-outbox") input.onOwnerEditQueued?.();
            },
            onLocalUpdateUncertain: (id) => {
              for (const record of pendingRecords) {
                if (record.options.idempotencyKey === id) record.mayHaveRecorded = true;
              }
            },
            onLocalUpdateRefused: (id, error) => {
              for (const record of pendingRecords) {
                if (record.options.idempotencyKey === id) {
                  const editorVisible = refuseRecord(record, error);
                  refusedEditorVisible = (refusedEditorVisible ?? false) || editorVisible;
                }
              }
            },
            // requestReconnect returns early for anything that is not a
            // reconnect error, so it is not an error sink: every settle
            // failure also goes to onSettleError, which reports it.
            onSessionError: requestReconnect,
            onSettleStart: (token) => {
              settleCovers.set(`${generation}:${token}`, updatesCounted);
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
            onSettled: (result, token) => {
              const key = `${generation}:${token}`;
              const covered = settleCovers.get(key);
              settleCovers.delete(key);
              if (covered !== undefined) {
                updatesSettled = Math.max(updatesSettled, covered);
              }
              settleForgiven = false;
              if (result.materialized) diskHeadSha256 = result.sha256;
              return input.onSettled(result, token, generation);
            },
          });
          opened = providerOpened;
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
          announceReplacement(
            Y.encodeStateAsUpdate(replacement.doc),
            [],
            installedHead(replacement),
          );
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
        for (const record of [...pendingRecords]) {
          if (!pendingRecords.has(record)) continue;
          if (record.unanswered !== null) {
            if (durableUpdateCovers(replacement.initialUpdate, record.update)) {
              acknowledge(record, doc);
            } else {
              const editorVisible = refuseRecord(record, record.unanswered.error, true);
              const restored = new Y.Doc();
              Y.applyUpdate(restored, Y.encodeStateAsUpdate(recordedDoc));
              for (const pending of pendingRecords) Y.applyUpdate(restored, pending.update);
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
              dropWhenUnrecorded: !record.editorVisible && !record.mayHaveRecorded,
            });
            onReplayArmed?.();
            await journaled;
          } catch (error) {
            if (!recordUpdateFailure(record, error)) throw error;
            if (record.unanswered === null) {
              const editorVisible = refuseRecord(record, error);
              const restored = new Y.Doc();
              Y.applyUpdate(restored, Y.encodeStateAsUpdate(recordedDoc));
              for (const pending of pendingRecords) Y.applyUpdate(restored, pending.update);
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
      let sent = false;
      const unanswered = (error: unknown): Error =>
        sent || record.sent ? keyedWriteUncertain(error) : keyedWriteNotRecorded(error);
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
          if (!sent && !record.sent) removePendingRecord(record);
          throw unanswered(error);
        }
        if (record.acknowledged) return;
        if (record.refusal !== null) throw await refused(record.refusal.error);
        if (!pendingRecords.has(record)) {
          throw new YdocAdapterError(
            "lineage-changed",
            "The document lineage changed before the write was acknowledged.",
          );
        }
        if (current === null) throw unanswered(closedError());
        const generation = current;
        // The first generation's doc is the canonical doc, and it takes the
        // update before the journal answers. Keep the state to return to.
        const restoreOnFailure = generation.doc === doc;
        try {
          sent = true;
          record.sent = true;
          const journaled = generation.applyLocalUpdate(update, {
            ...applyOptions,
            dropWhenUnrecorded: !record.mayHaveRecorded,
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
          if (!pendingRecords.has(record)) {
            throw new YdocAdapterError(
              "lineage-changed",
              "The document lineage changed before the write was acknowledged.",
            );
          }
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
    await options.waitForTypingRecovery?.();
    current = await openGeneration(true);
    checkpointContentKind = current.contentKind;
    canonicalDoc = current.doc;
    Y.applyUpdate(recordedDoc, Y.encodeStateAsUpdate(canonicalDoc));
    canonicalLineageClaimId = current.lineageClaimId ?? null;
    sessionObjectId = current.objectId;
    recordedStateVector = Y.encodeStateVector(canonicalDoc);
    if (options.writeTypingCheckpoint)
      diskHeadSha256 = await readFile(join(rootPath, input.path))
        .then(sha256Bytes)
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
    const initialUpdate = Y.encodeStateAsUpdate(canonicalDoc);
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
        const record: PendingRecord = {
          update,
          options: capturedOptions,
          editorVisible: !keyed,
          acknowledged: false,
          sent: false,
          uncertainFailures: 0,
          lastUncertainFailureAt: null,
          unanswered: null,
          refusal: null,
        };
        durableRecord = record;
        if (
          pendingRecords.size + queuedUpdateCount >= YDOC_PENDING_MAX_RECORDS ||
          pendingUpdateBytes + queuedUpdateBytes + update.byteLength > YDOC_PENDING_MAX_BYTES
        ) {
          if (refuseRecord(record, new Error("pending-edits-limit"))) {
            announceReplacement(Y.encodeStateAsUpdate(doc), []);
          }
          if (keyed) throw record.refusal?.error;
          return false;
        }

        // Counted before any generation arms a settle for it, so a settle
        // that starts afterwards covers it and one that started before
        // does not.
        updatesCounted += 1;
        pendingRecords.add(record);
        pendingUpdateBytes += update.byteLength;
        if (keyed) {
          await applyKeyedUpdate(update, capturedOptions, armed, record);
          removePendingRecord(record);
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
          const journaled = generation.applyLocalUpdate(update, capturedOptions);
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
      setTextAside() {
        if (!options.preserveUnsentState) return Promise.resolve(null);
        if (canonicalDoc === null) return Promise.reject(closedError());
        return preserveText(canonicalDoc, contentKind, "deleted");
      },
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
      readArtifactAsset(descriptor) {
        return Promise.reject(
          new Error(
            `Artifact asset ${descriptor.id} must load through its version-bound capture session.`,
          ),
        );
      },
      applyLocalUpdate(update, onArmed, applyOptions) {
        if (closed) throw closedError();
        if (
          pendingRecords.size + queuedUpdateCount >= YDOC_PENDING_MAX_RECORDS ||
          pendingUpdateBytes + queuedUpdateBytes + update.byteLength > YDOC_PENDING_MAX_BYTES
        ) {
          const record: PendingRecord = {
            update,
            options: {
              ...structuredClone(applyOptions ?? {}),
              idempotencyKey: applyOptions?.idempotencyKey ?? createId(),
            },
            editorVisible: true,
            acknowledged: false,
            sent: false,
            uncertainFailures: 0,
            lastUncertainFailureAt: null,
            unanswered: null,
            refusal: null,
          };
          refuseRecord(record, new Error("pending-edits-limit"));
          // Wait for already admitted calls so the replacement contains them.
          void append(async () => {
            if (!closed && canonicalDoc)
              announceReplacement(Y.encodeStateAsUpdate(canonicalDoc), []);
          }).catch((error) => onError(`Y.Doc recovery of ${input.path}`, error));
          return;
        }
        queuedUpdateBytes += update.byteLength;
        queuedUpdateCount += 1;
        const submittedGeneration = localGeneration;
        const capturedUpdate = new Uint8Array(update);
        const capturedOptions = {
          ...structuredClone(applyOptions ?? {}),
          idempotencyKey: applyOptions?.idempotencyKey ?? createId(),
        };
        const original = { update: capturedUpdate, options: capturedOptions };
        queuedOriginals.add(original);
        checkpointEdited();
        let queued = true;
        const releaseQueued = (): void => {
          if (!queued) return;
          queued = false;
          queuedUpdateBytes -= capturedUpdate.byteLength;
          queuedUpdateCount -= 1;
          queuedOriginals.delete(original);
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
          // The delete seam's own vacate settles on this capture chain before
          // it opens its removal window. That ordering prevents its settle
          // from racing its delete. This fence backs every other caller that
          // can reach the same settle door while another operation already
          // owns the path.
          const removal = removalWindowFor(input.path);
          if (removal) {
            throw new YDocRemovalInProgressError(
              input.path,
              removal.inProgress,
              "settle",
              removal.operation,
            );
          }
          return await executeWithReconnect(
            async (session) => await session.settleNow(settleOptions),
          );
        });
      },
      evict() {
        return append(async () => {
          if (closed) return;
          // No revive, no settle, no release ladder. Evict whichever
          // generation still holds the lease, including a dead wrapper's
          // retained release obligation.
          if (current !== null) {
            await current.evict();
          } else if (releaseObligation !== null) {
            await releaseObligation.evict();
            releaseObligation = null;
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
          if (checkpointFlushed) unregisterCheckpoint();
          await checkpointWriter.idle();
          recordedDoc.destroy();
          current = null;
          clearDeadYDocSession(deadSessionToken);
        });
      },
      close(closeOptions?: WorkspaceEngineYDocCloseOptions & { releaseIf?: () => boolean }) {
        const closeCheckpoint = () =>
          flushCheckpoint().then(() => {
            closed = true;
            unregisterCheckpoint();
            clearDeadYDocSession(deadSessionToken);
          });
        if (closeOptions?.shuttingDown && checkpointBase && !sessions.hasAvailableClient())
          return closeCheckpoint();
        // No await between this check and the release that ends the session's updates.
        const assertReleasable = (): void => {
          if (closeOptions?.releaseIf?.() === false)
            throw new Error(`${input.path} changed before its release.`);
        };
        const closing = append(async () => {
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
            clearDeadYDocSession(deadSessionToken);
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
              clearDeadYDocSession(deadSessionToken);
            }
            throw error;
          }
          closed = true;
          unregisterCheckpoint();
          await checkpointWriter.idle();
          recordedDoc.destroy();
          current = null;
          clearDeadYDocSession(deadSessionToken);
        });
        if (!options.writeTypingCheckpoint) return closing;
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
          captureWaitAbort.signal.addEventListener("abort", onShutdown, { once: true });
          if (captureWaitAbort.signal.aborted) onShutdown();
        });
        const ordinaryClose = closing.then(
          () => (shutdownCheckpointStarted ? checkpointShutdown : undefined),
          (error) => {
            if (shutdownCheckpointStarted) return checkpointShutdown;
            throw error;
          },
        );
        return Promise.race([ordinaryClose, checkpointShutdown]).finally(() =>
          captureWaitAbort.signal.removeEventListener("abort", onShutdown),
        );
      },
    };
    return {
      session: restartSafeSession,
      head: openedHead,
      lineage: openedLineage,
      unsettled: openedUnsettled,
    };
  }

  // Flush (settle) + release every live Y.Doc session whose path matches, so a
  // destructive/rewriting op can never collide with a later stale settle.
  // Propagates the first teardown failure: the op fails and the entry is
  // retained as failing-close for a retry. Callers already inside enqueueResult
  // (version ops, beginFileRename) call this directly; external callers go
  // through the enqueued settleAndCloseLiveSessionsForPath method.
  async function settleAndCloseLiveYDocSessions(
    match: (path: string) => boolean,
    summary: string,
    // A workspace close tries every session before it reports the first
    // failure: the engine session closes next, and no session reopens it.
    { tryEvery = false } = {},
  ): Promise<void> {
    const failures: unknown[] = [];
    for (const entry of [...liveYDocSessions.values()]) {
      if (!match(entry.path)) continue;
      try {
        // A healthy session flushes the CRDT to disk + projection first. A
        // failing-close entry skips only the settle — its flush was attempted
        // and may have been refused — because the release below hands over
        // anything the engine is still missing whatever `settle` says, and
        // refuses to release while it is behind (ydocProviderSession `close`).
        // A workspace close also settles a dead generation, which revives it:
        // nothing after this close can save its text.
        if (entry.status === "live" || (tryEvery && entry.status === "dead-generation")) {
          await entry.session.settleNow({ summary, ifNeeded: true });
        }
        await entry.close({ settle: false });
      } catch (error) {
        if (!tryEvery) throw error;
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
    // Detached locked-write debts are not touched here. This
    // vacate runs for version operations and content refreshes that remove
    // nothing, and its callers have only attempted their operation at this
    // point — neither is proof. Each edge decides for itself, above:
    // `beginFileRename` pays and fails while the payment stays locked;
    // `settleAndCloseLiveSessionsForPath` suspends and lets the delete's
    // outcome cancel or restore; version switches leave the debt to its own
    // version fence.
  }

  // The encrypted secret store shares engine.db; opened lazily so
  // workspaces without secret files never touch the key path.
  function secretStoreFor(): SecretFileStore {
    secretStore ??= daemonStores().secretStore;
    return secretStore;
  }

  // One page of protected-file changes, with the same guarantee as the text
  // pager: a returned page is empty only when the comparison is
  // exhausted — an all-identical window is walked through, never returned as
  // an empty page a surface would misread.
  async function secretComparePage(
    targetVersionId: string,
    sourceVersionId: string,
    afterPath: string | undefined,
  ): Promise<SecretFileComparePage> {
    const secrets = secretStoreFor();
    let cursor = afterPath;
    for (;;) {
      const page = await secrets.compareSecretFileVersions({
        workspaceId,
        targetVersionId,
        sourceVersionId,
        ...(cursor !== undefined ? { afterPath: cursor } : {}),
      });
      if (page.entries.length > 0 || page.nextAfterPath === null) return page;
      cursor = page.nextAfterPath;
    }
  }

  // The serialization point: batch capture, reconciliation, and version
  // operations all run here, strictly in order. A failed background task logs
  // and the chain stays alive; a failed version operation rejects to its
  // caller and the chain stays alive. Work enqueued before stop() still runs
  // (stop refuses only new work), so the final settled batch is never dropped
  // on shutdown.
  let chain: Promise<void> = Promise.resolve();
  function enqueue(context: string, task: () => Promise<void>): void {
    if (stopped || captureWaitAbort.signal.aborted) return;
    chain = chain.then(async () => {
      try {
        await task();
      } catch (error) {
        onError(context, error);
      }
    });
  }

  // Chain task whose result (or failure) belongs to the caller — used by the
  // version operations so the IPC layer can surface real errors. The chain
  // itself never rejects.
  function enqueueResult<T>(context: string, task: () => Promise<T>): Promise<T> {
    if (stopped) {
      return Promise.reject(new Error(`Workspace engine is shutting down (${context}).`));
    }
    const result = chain.then(task);
    chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  let initialized: Promise<CaptureVersionedTextStore> | null = null;
  function engineStore(): Promise<CaptureVersionedTextStore> {
    if (!initialized) {
      const attempt = (async () => {
        store ??= daemonStores().store;
        await store.ensureMainVersion({ workspaceId });
        return store;
      })();
      initialized = attempt;
      // A failed open must not be cached forever: the next capture task
      // retries, so a transient failure can recover (and clear the
      // capture-failure notice) instead of poisoning the whole session.
      attempt.catch(() => {
        if (initialized === attempt) initialized = null;
      });
    }
    return initialized;
  }

  // The active version is read PER TASK on the chain — never cached across
  // tasks — so a batch enqueued before a switch and captured after it can
  // never write into the wrong version.
  async function activeVersionIdOf(
    engine: Pick<VersionedTextStore, "getActiveVersion">,
  ): Promise<string> {
    const active = await engine.getActiveVersion({ workspaceId });
    return active?.id ?? ENGINE_MAIN_VERSION_ID;
  }

  async function listTextFileMetadata(
    engine: CaptureVersionedTextStore,
    versionId: string,
  ): Promise<CaptureTextFileMetadata[]> {
    return await engine.listTextFileMetadata({ workspaceId, versionId });
  }

  // Whether an engine-originated removal of `path` is registered and unexpired.
  function peekExpectedEvent(path: string): boolean {
    const nowMs = monotonic();
    if (!observationDrainUnavailable)
      expectedEvents = expectedEvents.filter((event) => event.expiresAtMs > nowMs);
    return expectedEvents.some((event) => event.path === path);
  }

  function registerExpectedEngineEvents(events: readonly ExpectedEngineEvent[]): () => void {
    const registered: RegisteredExpectedEngineEvent[] = events.map((event) => ({
      ...event,
      expiresAtMs: monotonic() + EXPECTED_ENGINE_EVENT_EXPIRY_MS,
    }));
    expectedEvents.push(...registered);
    return () => {
      expectedEvents = expectedEvents.filter((event) => !registered.includes(event));
    };
  }

  async function readPolicyForTask(): Promise<WorkspaceEnginePolicySnapshot> {
    const policy = await readWorkspaceEnginePolicy(rootPath);
    if (policy.errors.length > 0) {
      onError("workspace policy validation", new Error(policy.errors.join("; ")));
    }
    return policy;
  }

  async function deleteIfTracked(
    engine: Pick<VersionedTextStore, "readTextFile" | "deleteTextFile">,
    versionId: string,
    path: string,
    metadata: ActorNeutralWriteMetadata,
    author?: MomentWriteAuthor,
    onlyIfAbsentOnDisk = false,
  ): Promise<boolean> {
    const current = await engine.readTextFile({ workspaceId, versionId, path });
    if (!current) return false;
    await engine.deleteTextFile({
      workspaceId,
      versionId,
      path,
      metadata,
      ...(author !== undefined ? { author } : {}),
      ...(onlyIfAbsentOnDisk ? { onlyIfAbsentOnDisk } : {}),
    });
    return true;
  }

  async function writeIfChanged(
    engine: Pick<VersionedTextStore, "readTextFile" | "writeTextFile" | "writeBinaryFile">,
    versionId: string,
    path: string,
    disk:
      | { kind: "text"; text: string; sha256: string }
      | { kind: "binary"; bytes: Uint8Array; sha256: string; byteLength: number },
    metadata: ActorNeutralWriteMetadata,
    author?: MomentWriteAuthor,
  ): Promise<boolean> {
    const current = await engine.readTextFile({ workspaceId, versionId, path });
    // Content equality is the no-op rule: it keeps one engine record per
    // physical write across settle windows and makes reconciliation
    // idempotent.
    if (disk.kind === "binary") {
      if (current?.contentKind === "binary" && current.sha256 === disk.sha256) {
        return false;
      }
      // A tracked text file whose bytes stop round-tripping as UTF-8 keeps its
      // object identity; the moment says so honestly instead of pretending it
      // was an ordinary update.
      const becameBinary = current !== null && current.contentKind !== "binary";
      await engine.writeBinaryFile({
        workspaceId,
        versionId,
        path,
        bytes: disk.bytes,
        metadata: {
          ...metadata,
          summary:
            metadata.summary ??
            (becameBinary ? "Became a binary file" : `Updated ${pathBasename(path)}`),
        },
        ...(author !== undefined ? { author } : {}),
      });
      return true;
    }
    // A binary head of the same bytes, stored before its path was read as
    // text, is unchanged too: a change of kind alone is not a change.
    if (
      current &&
      (current.contentKind === "binary"
        ? current.sha256 === disk.sha256
        : current.text === disk.text)
    ) {
      return false;
    }
    // The mirror transition: a binary-tracked path whose content is UTF-8
    // text again continues as the same object with an honest moment.
    const becameText = current?.contentKind === "binary";
    await engine.writeTextFile({
      workspaceId,
      versionId,
      path,
      text: disk.text,
      metadata: becameText
        ? { ...metadata, summary: metadata.summary ?? "Became a text file" }
        : metadata,
      ...(author !== undefined ? { author } : {}),
    });
    return true;
  }

  // A detached-debt marker's cleanup on removal must not depend on whether
  // policy tracks the path, or on any other capture-side gate: a debt can
  // exist for a path policy later excludes, and an external delete of an
  // excluded path must still clear the marker it left behind. Cleanup runs
  // whether the delete is external or expected: an engine-materialized
  // removal (a version switch whose target omits the file, a relay
  // fast-forward delete) is registered as an expected event so it never
  // re-journals as a new moment, but it is exactly as terminal for an
  // abandoned write as an external delete. Only the trace needs to say
  // which.
  //
  // Only a path with a registered debt is touched: every other path,
  // secrets included, keeps its own verdict. Peek decides the trace and
  // whether to cancel, so the expected-event token is never spent here.
  async function cleanupDetachedDebtForEvent(event: WatcherEvent): Promise<void> {
    if (!detachedLockedDebts.has(event.path)) {
      // `observeFileEvents`'s own synchronous pass, at watcher-delivery time,
      // already recorded a delete's no-debt tombstone. Nothing is left to do
      // for a path with no debt by the time this enqueued task runs.
      return;
    }
    if (event.operation === "delete") {
      const isExternalDelete = !peekExpectedEvent(event.path);
      cancelSuspendedDebts(
        suspendDetachedDebts((path) => path === event.path),
        isExternalDelete
          ? `an external delete of ${event.path}`
          : `dohc's own removal of ${event.path}`,
      );
      return;
    }
  }

  // Applies engine-owned state to the workspace folder, registering each
  // delete as an expected removal so the watcher does not read it as a user
  // edit. Throws on the first failed operation; that operation's registration
  // is cancelled so it can never swallow a later real user edit.
  async function materialize(
    operations: readonly MaterializeOperation[],
    policy: WorkspaceEnginePolicySnapshot,
    // Keep a copy promises a copy, even of bytes History recorded earlier.
    copy: "unrecorded" | "always" = "unrecorded",
    engineHeads?: { path: string; diskSha256: string | null }[],
  ): Promise<void> {
    let context:
      | Promise<{ engine: Awaited<ReturnType<typeof engineStore>>; versionId: string }>
      | undefined;
    const lookupContext = () =>
      (context ??= engineStore().then(async (engine) => ({
        engine,
        versionId: await activeVersionIdOf(engine),
      })));
    let writeObjects: Promise<Map<string, string>> | undefined;
    const resolveWriteObjects = () =>
      (writeObjects ??= (async () => {
        const { engine, versionId } = await lookupContext();
        const objects = new Map<string, string>();
        let targets: { path: string }[] = [];
        let bytes = 2; // JSON array brackets.
        async function resolve() {
          const { results } = await engine.resolveFiles({ workspaceId, versionId, targets });
          results.forEach((result, index) => {
            if (result.status === "found") objects.set(targets[index]!.path, result.objectId);
          });
          targets = [];
          bytes = 2;
        }
        for (const operation of operations) {
          if (operation.kind === "delete" || (operation.kind === "write" && operation.protected))
            continue;
          const target = { path: operation.path };
          const size = Buffer.byteLength(JSON.stringify(target));
          if (
            targets.length &&
            (targets.length === MAX_FILE_RESOLVE_TARGETS ||
              bytes + 1 + size > MAX_FILE_RESOLVE_BYTES)
          )
            await resolve();
          targets.push(target);
          bytes += size + (targets.length > 1 ? 1 : 0);
        }
        if (targets.length) await resolve();
        return objects;
      })());
    let deleteObjects: Promise<Map<string, string>> | undefined;
    const resolveDeleteObjects = () =>
      (deleteObjects ??= (async () => {
        const { engine, versionId } = await lookupContext();
        const pending = new Set(
          operations
            .filter((operation) => operation.kind === "delete" && !operation.protected)
            .map((operation) => operation.path),
        );
        const objects = new Map<string, string>();
        let beforeMomentOrder: number | undefined;
        // Deleted paths have no head. Share one newest-first scan, with no
        // fixed History window, and stop once every path has an identity.
        do {
          const page = await engine.listMoments({
            workspaceId,
            versionId,
            limit: 100,
            beforeMomentOrder,
          });
          for (const row of page.moments) {
            if (pending.delete(row.path)) objects.set(row.path, row.objectId);
          }
          if (!pending.size) break;
          beforeMomentOrder = page.nextBeforeMomentOrder ?? undefined;
        } while (beforeMomentOrder !== undefined);
        return objects;
      })());
    async function isRecorded(operation: MaterializeOperation, path: string, sha256: string) {
      const objects = await (operation.kind === "delete"
        ? resolveDeleteObjects()
        : resolveWriteObjects());
      const objectId = objects.get(path);
      if (objectId === undefined) return false;
      const { engine } = await lookupContext();
      let beforeMomentOrder: number | undefined;
      do {
        const page = await engine.listMoments({
          workspaceId,
          objectId,
          limit: 100,
          beforeMomentOrder,
        });
        for (const row of page.moments) {
          if (row.path === path && row.operation !== "delete" && row.sha256 === sha256) return true;
        }
        beforeMomentOrder = page.nextBeforeMomentOrder ?? undefined;
      } while (beforeMomentOrder !== undefined);
      return false;
    }
    // Before a protected file is replaced, keep its text on this computer
    // when protected History lacks it. True when this call kept a copy;
    // "skip" leaves content the store cannot hold as it is, as a version
    // switch does.
    async function keepProtectedChange(
      operation: Extract<MaterializeOperation, { kind: "write" | "delete" }>,
    ): Promise<boolean | "skip"> {
      const { path } = operation;
      const disk = await readContainedSecretState(rootPath, path);
      if (disk.kind === "absent") return false;
      if (disk.kind === "unreadable") {
        throw await OutsideWriteCopyError.from(
          path,
          new Error(`Could not read ${path}`),
          rootPath,
          PROTECTED_COPIES_PATH,
        );
      }
      if (disk.kind === "untracked-content") return disk.reason === "non-file" ? false : "skip";
      if (operation.kind === "write" && disk.text === operation.text) return false;
      // History holds nothing larger, so Restore could not bring it back.
      if (Buffer.byteLength(disk.text) > MAX_PROTECTED_HISTORY_BYTES) return "skip";
      if (await secretStoreFor().secretTextRecorded({ workspaceId, path, text: disk.text }))
        return false;
      const { versionId } = await lookupContext();
      return await protectedCopies
        .keep(path, disk.text, versionId)
        .catch(async (error: unknown) => {
          // Every failure here names paths only; this guards the notice anyway.
          const named =
            error instanceof Error && disk.text !== "" && !error.message.includes(disk.text);
          throw await OutsideWriteCopyError.from(
            path,
            named ? error : new Error("Could not write the kept copy."),
            rootPath,
            PROTECTED_COPIES_PATH,
          );
        });
    }
    for (const operation of operations) {
      assertEngineWritablePath(operation.path, policy, {
        ...(operation.kind !== "write-binary" && operation.protected ? { protected: true } : {}),
      });
      const absolute = join(rootPath, operation.path);
      const cancel =
        operation.kind === "delete"
          ? registerExpectedEngineEvents([{ path: operation.path }])
          : () => undefined;
      let copied = false;
      let keptProtected = false;
      try {
        if (operation.kind === "write-binary" || !operation.protected) {
          const checked = await outsideCopies.beforeWrite(
            operation.path,
            operation.kind === "delete"
              ? null
              : operation.kind === "write"
                ? Buffer.from(operation.text)
                : operation.bytes,
            (path) => assertEngineWritablePath(path, policy),
            async (path, sha256) => copy === "unrecorded" && isRecorded(operation, path, sha256),
          );
          copied = checked.kept;
          if (engineHeads && operation.kind === "write" && checked.engine) {
            engineHeads.push({ path: operation.path, diskSha256: checked.engine.diskSha256 });
            continue;
          }
        } else {
          const kept = await keepProtectedChange(operation);
          if (kept === "skip") {
            cancel();
            continue;
          }
          keptProtected = kept;
        }
        if (operation.kind === "write") {
          await diskWriter.writeTextFile(absolute, operation.text);
        } else if (operation.kind === "write-binary") {
          await diskWriter.writeBinaryFile(absolute, operation.bytes);
        } else {
          await diskWriter.deletePath(absolute);
        }
      } catch (error) {
        cancel();
        if (error instanceof OutsideWriteCopyError) throw error;
        throw new Error(`Could not update ${operation.path} on disk: ${errorMessage(error)}`, {
          cause: error,
        });
      } finally {
        if (copied) await reportOutsideWriteCopies();
        if (keptProtected) await reportProtectedCopies();
      }
    }
  }

  // The secret half of a version switch: protected files follow the
  // version. Plaintext is produced here through the store's single authorized
  // materialization accessor, held only in the in-memory operation list on
  // its way to the workspace folder, and every write/delete registers an
  // expected engine event. A pre-existing non-text/unreadable file at a
  // secret path is never clobbered (same never-clobber rule as text).
  async function presentOnDisk(path: string): Promise<boolean> {
    try {
      await lstat(join(rootPath, path));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  const secretKeyFileExists = () => presentOnDisk(SECRET_KEY_RELATIVE_PATH);

  async function planSecretMaterialization(
    targetVersionId: string,
    previousVersionId: string,
  ): Promise<MaterializeOperation[]> {
    const secrets = secretStoreFor();
    const operations: MaterializeOperation[] = [];
    const targetSecrets = await secrets.listSecretFiles({
      workspaceId,
      versionId: targetVersionId,
    });
    const targetPaths = new Set(targetSecrets.map((stat) => stat.path));
    for (const stat of targetSecrets) {
      const disk = await readDiskSecretState(rootPath, stat.path);
      if (disk.kind === "untracked-content" || disk.kind === "unreadable") continue;
      const materialized = await secrets.materializeSecretFile({
        workspaceId,
        versionId: targetVersionId,
        path: stat.path,
      });
      if (!materialized.present) continue;
      if (disk.kind === "text" && disk.text === materialized.text) continue;
      operations.push({
        kind: "write",
        path: stat.path,
        text: materialized.text,
        protected: true,
      });
    }
    const previousSecrets = await secrets.listSecretFiles({
      workspaceId,
      versionId: previousVersionId,
    });
    for (const stat of previousSecrets) {
      if (targetPaths.has(stat.path)) continue;
      const disk = await readDiskSecretState(rootPath, stat.path);
      if (disk.kind !== "text") continue;
      operations.push({ kind: "delete", path: stat.path, protected: true });
    }
    return operations;
  }

  async function materializeWriteForSnapshot(
    engine: Pick<VersionedTextStore, "readBinaryFile">,
    snapshot: { versionId: string; path: string; contentKind?: "text" | "binary"; text: string },
  ): Promise<MaterializeOperation> {
    if (snapshot.contentKind === "binary") {
      const bytes = await engine.readBinaryFile({
        workspaceId,
        versionId: snapshot.versionId,
        path: snapshot.path,
      });
      if (!bytes) {
        throw new Error(`Binary content for ${snapshot.path} is no longer available.`);
      }
      return { kind: "write-binary", path: snapshot.path, bytes };
    }
    return { kind: "write", path: snapshot.path, text: snapshot.text };
  }

  function versionRefusalError(error: unknown, fallbackName?: string): Error | null {
    const code =
      error instanceof DaemonRefusalError
        ? error.message
        : error instanceof VersionedTextStoreError
          ? error.code
          : undefined;
    if (code === "version-is-main") return new Error("Main can't be archived.");
    if (code === "version-is-active") {
      return new Error("Switch to another version before archiving this one.");
    }
    if (code === "version-has-open-conflicts") {
      return new Error("Decide this version's open conflicts before archiving it.");
    }
    if (code === "version-archived") {
      return new Error(
        fallbackName
          ? `Restore version "${fallbackName}" before switching to it.`
          : "Restore this version before switching to it.",
      );
    }
    return null;
  }

  async function versionsSnapshot(
    engine: Pick<VersionedTextStore, "listVersions" | "getActiveVersion">,
    includeArchived = false,
  ): Promise<WorkspaceVersionsSnapshot> {
    const [versions, activeVersionId] = await Promise.all([
      engine.listVersions({ workspaceId, ...(includeArchived ? { includeArchived: true } : {}) }),
      activeVersionIdOf(engine),
    ]);
    return { versions, activeVersionId };
  }

  // Merges a named version into Main, or Main into a named version made from
  // it. Paths the opposite direction left in conflict refuse until decided, so
  // one decision is never asked twice from two sides.
  function mergeVersionPair(
    versionId: string,
    intoMain: boolean,
  ): Promise<WorkspaceVersionMergeResult> {
    const sourceVersionId = intoMain ? versionId : ENGINE_MAIN_VERSION_ID;
    const targetVersionId = intoMain ? ENGINE_MAIN_VERSION_ID : versionId;
    // The files already merged. A failure after the first says the merge
    // stopped partway.
    let mergedFileCount = 0;
    const merge = async () => {
      const policy = await readPolicyForTask();
      const engine = await engineStore();
      const activeVersionId = await activeVersionIdOf(engine);
      const correlationId = `version-${intoMain ? "merge" : "update"}-${createId()}`;
      // A merge materializes results into the active
      // folder. Vacate live sessions first so a later settle can't overwrite
      // the merged result / reopen a stale lineage.
      await settleAndCloseLiveYDocSessions(
        () => true,
        intoMain ? "Saved latest edits before merging" : "Saved latest edits before updating",
      );
      // Capture the latest disk edits so the merge sees them (whichever
      // side is active).
      await engine.flushCapture?.();
      const versions = await engine.listVersions({ workspaceId, includeArchived: true });
      const named = versions.find((version) => version.id === versionId);
      if (!named || named.kind !== "named") {
        throw new Error(
          intoMain
            ? "Only a named version can merge into Main."
            : "Only a named version can update from Main.",
        );
      }
      if (!intoMain && named.forkPoint?.versionId !== ENGINE_MAIN_VERSION_ID) {
        throw new Error(`Version "${named.name}" wasn't made from Main.`);
      }
      if (named.archivedAtMs !== undefined) {
        throw new Error(
          `Restore version "${named.name}" before ${intoMain ? "merging" : "updating"} it.`,
        );
      }
      const metadata: ActorNeutralWriteMetadata = {
        origin: "api",
        summary: intoMain
          ? `Merged version "${named.name}" into Main`
          : `Updated version "${named.name}" from Main`,
        correlationId,
      };
      const deletedPaths: string[] = [];
      const changedPaths: string[] = [];
      {
        let afterPath: string | undefined;
        do {
          const page = await engine.compareVersionFilesPage({
            workspaceId,
            sourceVersionId,
            targetVersionId,
            includeBaseDrift: true,
            ...(afterPath !== undefined ? { afterPath } : {}),
          });
          for (const entry of page.entries) {
            changedPaths.push(entry.path);
            if (entry.status === "deleted") deletedPaths.push(entry.path);
          }
          afterPath = page.nextAfterPath ?? undefined;
        } while (afterPath !== undefined);
      }
      // Each text merge reaches disk at once. A path the target loses that another
      // spelling of the same file replaces merges first, like the protected
      // half below, so its delete cannot remove the new spelling's file.
      const deleted = new Set(deletedPaths);
      const writtenKeys = new Set(
        changedPaths.filter((path) => !deleted.has(path)).map(pathCollisionKey),
      );
      const respelled = new Set(
        deletedPaths.filter((path) => writtenKeys.has(pathCollisionKey(path))),
      );
      const mergeSteps = changedPaths.filter((path) => !respelled.has(path));
      const ordered = await orderFileSteps(
        engine,
        mergeSteps.map((path) => ({ path, delete: deleted.has(path) })),
      );
      const mergeOrder = [...respelled, ...ordered];
      // Scope the conflict check to this version pair: opposite-direction
      // conflicts block until decided, while same-direction paths always re-run
      // through the engine so fresh conflicts dedupe and stale ones re-merge.
      const openSameDirectionPaths = new Set<string>();
      let openOtherWay = false;
      {
        let afterConflictId: string | undefined;
        do {
          const page = await engine.listTextConflicts({
            workspaceId,
            status: "open",
            bodies: "withheld",
            ...(afterConflictId !== undefined ? { afterConflictId } : {}),
          });
          for (const conflict of page.conflicts) {
            if (conflict.metadata.origin === "sync") continue;
            if (
              conflict.sourceVersionId === sourceVersionId &&
              conflict.targetVersionId === targetVersionId
            ) {
              openSameDirectionPaths.add(conflict.path);
            } else if (
              conflict.sourceVersionId === targetVersionId &&
              conflict.targetVersionId === sourceVersionId
            ) {
              openOtherWay = true;
            }
          }
          afterConflictId = page.nextAfterConflictId ?? undefined;
        } while (afterConflictId !== undefined);
      }
      if (openOtherWay) {
        throw new Error(
          intoMain
            ? `Decide the conflicts from updating "${named.name}" from Main before merging it.`
            : `Decide the conflicts from merging "${named.name}" into Main before updating it.`,
        );
      }
      const inOrder = new Set(mergeOrder);
      for (const path of [...openSameDirectionPaths].sort(compareEnginePaths)) {
        if (!inOrder.has(path)) mergeOrder.push(path);
      }
      const materializations: MaterializeOperation[] = [];
      let conflictCount = 0;
      let unchangedFileCount = 0;
      for (const path of mergeOrder) {
        const result = await engine.mergeTextFileFromVersion({
          workspaceId,
          targetVersionId,
          sourceVersionId,
          path,
          metadata,
        });
        if (result.kind === "unchanged") {
          unchangedFileCount += 1;
          continue;
        }
        if (result.kind === "conflict") {
          conflictCount += 1;
          continue;
        }
        mergedFileCount += 1;
      }
      // Secret files merge through the encrypted path: whole-file,
      // merge-base-aware, and never a conflict record (conflict records
      // carry side texts, which protected contents must never ride). Into
      // Main, a secret the version changed wins and Main's previous state
      // stays one protected moment back in history. Into a version, a
      // secret both sides changed stays as it was.
      const secrets = secretStoreFor();
      const replacedProtectedPaths: string[] = [];
      const skippedProtectedPaths: string[] = [];
      const secretPaths: string[] = [];
      {
        let secretAfterPath: string | undefined;
        do {
          const page = await secrets.compareSecretFileVersions({
            workspaceId,
            targetVersionId,
            sourceVersionId,
            includeBaseDrift: true,
            ...(secretAfterPath !== undefined ? { afterPath: secretAfterPath } : {}),
          });
          for (const entry of page.entries) secretPaths.push(entry.path);
          secretAfterPath = page.nextAfterPath ?? undefined;
        } while (secretAfterPath !== undefined);
      }
      for (const path of secretPaths) {
        const applied = await secrets.applySecretFileFromVersion({
          workspaceId,
          targetVersionId,
          sourceVersionId,
          path,
          metadata: {
            origin: "api",
            summary: intoMain
              ? `Updated ${pathBasename(path)} from version "${named.name}"`
              : `Updated ${pathBasename(path)} from Main`,
            correlationId,
          },
        });
        if (applied.diverged) {
          skippedProtectedPaths.push(path);
          continue;
        }
        if (!applied.changed) {
          unchangedFileCount += 1;
          continue;
        }
        mergedFileCount += 1;
        replacedProtectedPaths.push(path);
        if (activeVersionId === targetVersionId) {
          const materialized = await secrets.materializeSecretFile({
            workspaceId,
            versionId: targetVersionId,
            path,
          });
          materializations.push(
            materialized.present
              ? {
                  kind: "write",
                  path,
                  text: materialized.text,
                  protected: true,
                }
              : { kind: "delete", path, protected: true },
          );
        }
      }
      // The folder shows the active version; only a merge into the active
      // version changes what is on disk.
      if (activeVersionId === targetVersionId) {
        await materialize(deletesBeforeWrites(materializations), policy);
      }
      return {
        mergedFileCount,
        unchangedFileCount,
        conflictCount,
        replacedProtectedPaths,
        skippedProtectedPaths,
      };
    };
    return enqueueResult(intoMain ? "merge version into Main" : "update version from Main", () =>
      merge().catch((error: unknown) => {
        throw mergedFileCount > 0 ? new MergeStoppedPartwayError(error) : error;
      }),
    );
  }

  async function readOpenConflictsPage(
    afterConflictId?: string,
    pair?: { sourceVersionId: string; targetVersionId: string },
  ): Promise<WorkspaceVersionConflictPage> {
    const engine = await engineStore();
    if (!pair) {
      return engine.listTextConflicts({
        workspaceId,
        status: "open",
        ...(afterConflictId !== undefined ? { afterConflictId } : {}),
      });
    }
    const matchesPair = (conflict: {
      metadata: { origin: string };
      sourceVersionId: string;
      targetVersionId: string;
    }) =>
      conflict.metadata.origin !== "sync" &&
      conflict.sourceVersionId === pair.sourceVersionId &&
      conflict.targetVersionId === pair.targetVersionId;
    let cursor = afterConflictId;
    for (;;) {
      const page = await engine.listTextConflicts({
        workspaceId,
        status: "open",
        ...(cursor !== undefined ? { afterConflictId: cursor } : {}),
      });
      const conflicts = page.conflicts.filter(matchesPair);
      if (conflicts.length === 0) {
        if (page.nextAfterConflictId === null) return { conflicts, nextAfterConflictId: null };
        cursor = page.nextAfterConflictId;
        continue;
      }
      let nextAfterConflictId: string | null = null;
      let probeCursor = page.nextAfterConflictId;
      while (probeCursor !== null) {
        const probe = await engine.listTextConflicts({
          workspaceId,
          status: "open",
          bodies: "withheld",
          afterConflictId: probeCursor,
        });
        if (probe.conflicts.some(matchesPair)) {
          nextAfterConflictId = probeCursor;
          break;
        }
        probeCursor = probe.nextAfterConflictId;
      }
      return { conflicts, nextAfterConflictId };
    }
  }

  // Wraps one background capture task so its overall outcome (ok / failed)
  // reaches onCaptureOutcome, whether the failure was a thrown task (store
  // unavailable) or per-path errors the task swallowed to keep the batch
  // going. Rethrows so enqueue's catch still logs via onError. An engine
  // still taking in files is busy, not broken (`isCaptureBusy`): that
  // answer leaves the previous outcome standing.
  async function reportCaptureOutcome(task: () => Promise<boolean>): Promise<void> {
    let ok: boolean;
    try {
      ok = await task();
      storeRefused = null;
      storeRefusedDetail = null;
    } catch (error) {
      if (isCaptureBusy(error)) return;
      // A thrown pass says whether the engine refused the store or
      // failed some other way; a pass that completed — even degraded —
      // reached the store, so any earlier refusal no longer describes it.
      storeRefused = engineStoreRefusalOf(error);
      storeRefusedDetail = storeRefused === null ? null : engineStoreRefusalDetailOf(error);
      emitCaptureOutcome(false);
      throw error;
    }
    emitCaptureOutcome(ok);
  }

  function drainPendingCollectionAdoptions(engine: CaptureVersionedTextStore): Promise<void> {
    if (pendingCollectionAdoptionDrain !== null) {
      return pendingCollectionAdoptionDrain;
    }
    const pending = drainPendingCollectionAdoptionsOnce(engine).finally(() => {
      if (pendingCollectionAdoptionDrain === pending) {
        pendingCollectionAdoptionDrain = null;
      }
    });
    pendingCollectionAdoptionDrain = pending;
    return pending;
  }

  async function drainPendingCollectionAdoptionsOnce(
    engine: CaptureVersionedTextStore,
  ): Promise<void> {
    const workspace = { workspaceId, rootPath, attachmentId };
    let cursor: CollectionPendingAdoptionCursor | null = null;
    let found = false;
    let reconcileReady = false;
    const pendingAdoptionKeys = new Set<string>();
    do {
      const pending: CollectionPendingAdoptionsPage | undefined =
        await engine.listPendingCollectionAdoptions?.({
          ...(cursor !== null ? { cursor } : {}),
        });
      if (!pending) return;
      found ||= pending.adoptions.length > 0;
      for (const adoption of pending.adoptions) {
        const adoptionKey =
          `${adoption.versionId}\0${adoption.recordId}\0` +
          `${adoption.objectId}\0${adoption.filePath}`;
        pendingAdoptionKeys.add(adoptionKey);
        let retained = pendingCollectionAdoptionProviders.get(adoptionKey);
        try {
          const live = liveYDocSessions.get(adoption.filePath);
          if (live !== undefined && !live.orphaned) {
            if (
              live.versionId !== adoption.versionId ||
              live.publicSession?.objectId !== adoption.objectId ||
              live.publicSession.contentKind !== "richdoc"
            ) {
              continue;
            }
            if (live.closing || live.status === "failing-close" || live.publicSession === null) {
              continue;
            }
            const borrowed = borrowRecordSession(live);
            try {
              await live.session.adoptCollectionRecord?.();
            } finally {
              await borrowed.close();
            }
            continue;
          }
          await options.rustEngineSessions.run(
            workspace,
            async (binding) => {
              if (retained !== undefined && retained.binding.workspace !== binding.workspace) {
                const evicted = retained;
                retained = undefined;
                try {
                  await evicted.provider.evict();
                } catch (error) {
                  onError(`collection adoption provider eviction of ${adoption.filePath}`, error);
                }
              }
              let provider = retained?.provider;
              if (provider === undefined) {
                const openProvider =
                  options.openRustYDocProviderSession ?? openEngineYdocProviderSession;
                provider = await openProvider({
                  transport: binding.client as EngineTransport,
                  workspace: binding.workspace,
                  versionId: adoption.versionId,
                  path: adoption.filePath,
                  expectedObjectId: adoption.objectId,
                  contentKind: "richdoc",
                  seedAbsentLineage: true,
                  largeSeed: { workspaceId, maxBytes: WYSIWYG_MARKDOWN_THRESHOLD_BYTES },
                  // File-backed adoption state needs no draft writer; terminal eviction releases its lease.
                  onRemoteUpdate: () => undefined,
                });
                retained = { binding, provider };
              }
              // Keep the imported lineage durable until reconciliation applies the
              // record id. A seed-only settling close can prove the artifact already
              // covers the document and prune the lineage before adoption uses it.
              await provider.evict();
            },
            { retryTransportErrors: true },
          );
          pendingCollectionAdoptionProviders.delete(adoptionKey);
          reconcileReady = true;
        } catch (error) {
          if (error instanceof YdocOwnerDraftPendingError) {
            continue;
          }
          // Every unconfirmed eviction — busy, cancelled while queued, or any
          // other failure — leaves the daemon session live and its lease
          // held. Deleting the only handle here would leak that lease:
          // adoption then keeps waiting, and later drains can only open
          // another provider into the same lease. Retain until eviction is
          // confirmed. A daemon restart makes the handle stale; the binding check
          // above replaces it then. The not-pending sweep below releases it
          // once the adoption clears.
          if (retained !== undefined) {
            pendingCollectionAdoptionProviders.set(adoptionKey, retained);
          } else {
            pendingCollectionAdoptionProviders.delete(adoptionKey);
          }
          // A refusal that clears by itself leaves the adoption pending; a
          // later drain pass retries it.
          if (isTransientEngineRefusal(error)) {
            continue;
          }
          onError(`collection adoption of ${adoption.filePath}`, error);
        }
      }
      cursor = pending.nextCursor;
    } while (cursor !== null);
    await releaseRetainedCollectionAdoptionProviders(pendingAdoptionKeys);
    if (!found || !reconcileReady) return;
    await engine.reconcileCapture?.();
  }

  async function releaseRetainedCollectionAdoptionProviders(
    pendingAdoptionKeys: ReadonlySet<string>,
  ): Promise<void> {
    for (const [adoptionKey, retained] of pendingCollectionAdoptionProviders) {
      if (pendingAdoptionKeys.has(adoptionKey)) continue;
      try {
        await retained.provider.evict();
        if (pendingCollectionAdoptionProviders.get(adoptionKey) === retained) {
          pendingCollectionAdoptionProviders.delete(adoptionKey);
        }
      } catch (error) {
        onError(`collection adoption provider eviction of ${retained.provider.path}`, error);
      }
    }
  }

  // Takes each owner live note's held change dohc can take into the note, and
  // returns the rest. A change the note kept is not offered again.
  async function outsideChangesKept(
    engine: CaptureVersionedTextStore,
    status: WatcherStatusResult,
  ): Promise<OutsideChange[]> {
    const kept: OutsideChange[] = [];
    for (const change of status.outsideChanges) {
      const take =
        keptOutsideChanges.get(change.path) === change.observedSha256
          ? "kept"
          : await engine
              .takeOutsideChange?.(change.path)
              .then((take) => take.status)
              .catch(() => null);
      if (take === "taken") options.onOutsideChangeTaken?.();
      if (take === "taken" || take === "unchanged") continue;
      if (take === "kept") keptOutsideChanges.set(change.path, change.observedSha256);
      kept.push({ path: change.path, firstObservedAtMs: change.firstObservedAtMs });
    }
    for (const path of keptOutsideChanges.keys())
      if (!status.outsideChanges.some((change) => change.path === path))
        keptOutsideChanges.delete(path);
    return kept;
  }

  function pollDaemonCaptureHealth(): void {
    if (stopped || daemonCaptureHealthTimer !== null) return;
    const timer = setTimeout(() => {
      if (daemonCaptureHealthTimer === timer) daemonCaptureHealthTimer = null;
      pollDaemonCaptureHealth();
    }, DAEMON_CAPTURE_HEALTH_POLL_MS);
    daemonCaptureHealthTimer = timer;
    daemonCaptureHealthTimer.unref?.();
    if (daemonCaptureHealthQueued) return;
    daemonCaptureHealthQueued = true;
    enqueue("daemon capture health", () =>
      reportCaptureOutcome(async () => {
        const engine = await engineStore();
        const status = await engine.watcherStatus?.();
        if (stopped) return true;
        if (status?.noAtomicPlacement) options.onAtomicPlacementUnavailable?.();
        if (status) {
          options.onKeptFiles?.(status.keptFiles);
          await reportOutsideWriteCopies();
          // Also after a restart, when dohc stopped before its notice.
          await reportProtectedCopies();
          options.onRetainedCopies?.(status.retainedCopies);
          options.onRecoveryUnavailable?.(status.recoveryUnavailable);
          if (status.secretKeyChecked)
            options.onSecretKeyUnavailable?.(status.secretKeyUnavailable ?? null);
          options.onHeldFiles?.(status.heldFiles);
          options.onOutsideChanges?.(await outsideChangesKept(engine, status));
          for (const path of status.deferredWrites) liveYDocSessions.get(path)?.takeOutsideWrite();
        }
        const healthy = captureWorks(status);
        if (status === undefined || (status.running && !status.terminal)) {
          await drainPendingCollectionAdoptions(engine).catch((error: unknown) => {
            // Busy leaves a healthy outcome standing; it cannot hide a degraded one.
            if (healthy || !isCaptureBusy(error)) throw error;
          });
        }
        return healthy;
      }).finally(() => {
        daemonCaptureHealthQueued = false;
      }),
    );
  }

  function openSession(
    input: Parameters<WorkspaceEngineCapture["openYDocSession"]>[0],
    recordWrite: true,
  ): Promise<RecordEditSession>;
  function openSession(
    input: Parameters<WorkspaceEngineCapture["openYDocSession"]>[0],
    recordWrite?: false,
  ): Promise<WorkspaceEngineYDocOpenedSession>;
  function openSession(
    input: Parameters<WorkspaceEngineCapture["openYDocSession"]>[0],
    recordWrite = false,
  ): Promise<WorkspaceEngineYDocOpenedSession | RecordEditSession> {
    // ON THE CAPTURE CHAIN, deliberately. The version this session
    // binds to is read here and the registry entry is written at the end,
    // with a daemon round trip in between. Off the chain, a switch/merge/
    // create running in that gap swept a registry the session had not
    // reached yet: the sweep vacated nothing, and the session went live
    // against the version the user just LEFT. Everything typed into it
    // settled into that version's lineage and materialized its
    // projection over the folder the switch had just written. Running the
    // open as a chain task makes "which version is active" and "this path
    // has a live session" one indivisible step against every version op.
    // One budget for the whole task. Bounding only the provider open
    // left the task unbounded: the version read below runs first, through
    // the store's own six-attempt transport ladder, so a daemon-down open
    // failed there — holding the chain for that ladder and rejecting with a
    // rebind error the surface reads as an ordinary fallback, which is the
    // writable plain editor this bound exists to prevent.
    return enqueueResult("open ydoc session", () => {
      ydocOpenAbort.signal.throwIfAborted();
      return options.rustEngineSessions.withRetryBudget(
        YDOC_OPEN_RETRY_DEADLINE_MS,
        openYDocSessionTask,
        ydocOpenAbort.signal,
      );
    });

    async function openYDocSessionTask(): Promise<
      WorkspaceEngineYDocOpenedSession | RecordEditSession
    > {
      // This session's own place in the observation order, taken before
      // anything else runs: the registration door
      // (`scheduleDetachedLockedSettle`, far below) compares this against
      // a delete tombstone's own place to tell a stale incarnation
      // (opened before the delete — its content is what the deletion
      // orphaned) from this path's later recreation (opened after it —
      // arms normally, since a tombstone recorded before this session
      // began says nothing about what this session holds).
      const sessionOpenedSeq = nextObservationSeq();
      const removal = removalWindowFor(input.path);
      if (removal) {
        throw new YDocRemovalInProgressError(
          input.path,
          removal.inProgress,
          "open",
          removal.operation,
        );
      }
      if (outsideWritesUnrecorded.has(input.path)) {
        // A check that fails proves nothing, so the open still waits.
        const waits = await outsideWriteWaits(
          input.path,
          outsideWritesUnrecorded.get(input.path),
        ).catch((error: unknown) => ({ error }));
        if (waits !== false) {
          throw new YDocOutsideWriteWaitingError(
            input.path,
            waits === true ? undefined : waits.error,
          );
        }
        outsideWritesUnrecorded.delete(input.path);
      }
      // An orphaned session — one a refused open could not release — still
      // belongs to the daemon, which answers ydoc-session-busy for as long
      // as it stands, so the user's "Try again" would refuse forever.
      // Discharge it first, on the same terms the release that orphaned it
      // used: `settleOnRefusal: false`.
      //
      // The discharge must not settle. Content existing in the doc does not
      // mean the disk is captured: this doc was seeded from neither a head
      // nor a snapshot (rule 1 above), so settling it writes whatever
      // replication delivered over bytes the watcher has not ingested yet.
      // Without the flag the provider escalates a repeated UnsettledClose to
      // a settling close (ydocProviderSession), and a quick retry on a dirty
      // orphan materializes the Y.Doc over the user's uncaptured file.
      //
      // A terminal refusal on an orphan evicts, so the next open binds
      // the preserved lineage. A transient or workspace-open refusal
      // retains the orphan and waits it out through the existing ladders.
      //
      // Only an orphan. A failing-close session someone still holds is
      // converged by its holder and by the version ops, and a second open
      // of it must keep refusing.
      const retained = liveYDocSessions.get(input.path);
      if (recordWrite && retained && !retained.orphaned) {
        return borrowRecordSession(retained);
      }
      if (retained?.status === "failing-close" && retained.orphaned) {
        try {
          await retained.close({ settle: false });
        } catch (dischargeError) {
          if (isEngineWorkspaceOpenRefusedError(dischargeError)) {
            throw dischargeError;
          }
          throw new YDocSessionUnreleasedError(input.path, dischargeError);
        }
      }
      // Resolve the active version through this capture's store, then open the
      // provider through the same Rust workspace-session owner. Capture,
      // version work, and Y.Doc work therefore share one daemon workspace lease.
      const engine = await engineStore();
      const versionId = await activeVersionIdOf(engine);
      // Provider tokens repeat after a daemon restart. Give save observers
      // identities that belong to this logical session; reserve 0 for open.
      let saveStateTokens = 0;
      const settleSaveStateTokens = new Map<string, number>();
      const settleId = (token: number, generation: number): string => `${generation}:${token}`;
      const takeSaveToken = (token: number, generation: number): number => {
        const key = settleId(token, generation);
        const saveToken = settleSaveStateTokens.get(key) ?? 0;
        settleSaveStateTokens.delete(key);
        return saveToken;
      };
      const reportSaveState = (
        state: EngineYDocSaveState,
        token: number,
        event: EngineYDocSaveEvent,
        authorCapacity?: boolean,
        failure?: unknown,
        secret?: SecretPrefix | null,
      ): void => {
        try {
          input.onSaveState?.(state, token, event, authorCapacity, undefined, failure, secret);
        } catch {
          // Observer boundary: a renderer-facing status hook must never
          // re-enter the session or wedge the settle chain.
        }
      };
      // How many updates entered this document, and how many of them a
      // committed settle carried. The close downgrade below needs proof that
      // the text settled, and a successful release is not that proof:
      // `close_session` checks `last_settled_sha` only before a local-only
      // prune, while a replicated lineage compacts instead and never
      // prunes, so its release succeeds over unsettled text
      // (crates/dohc-engine-collab/src/durable.rs). So the desktop counts.
      //
      // Settles overlap and do not finish in the order they start: a settle
      // that aborts on the journal never reaches the settle chain, so it
      // can finish ahead of one queued before it. Each settle's claim is
      // therefore keyed by its token and the generation that minted it.
      // Every daemon generation starts counting at 1 again, so the token
      // alone repeats across a restart.
      //
      // An update that leaves the projection unchanged still counts:
      // over-counting only costs loudness, while under-counting would
      // report a save that never happened.
      let updatesSeen = 0;
      let updatesSettled = 0;
      let changedOutside = false;
      let takingOutsideWrite = false;
      let takenOutside: { sha: string | null; updates: number } | null = null;
      let lastKnownDiskSha: string | null = null;
      let changedOutsideProbed = false;
      // Capture keeps a note's unsaved text in History when it records an
      // outside version, but has no such copy for a drawing's strokes. A
      // drawing keeps its guarded close instead.
      const keepsTextInHistory = liveDocumentKindForPath(input.path) !== "scene";
      // How many settles this session has started, so the open can tell a
      // refusal before its settle started from that settle's own failure.
      let settleStarts = 0;
      const settleClaims = new Map<string, number>();
      // When this settle started. The no-debt tombstone clear below must
      // not erase a delete newer than the write it certifies. A settle's own
      // completion callback can run late — behind an occupied capture
      // chain, or simple scheduling — so an external delete landing
      // after the write already materialized, but before this callback
      // runs, must survive the clear. Keyed on start, not completion:
      // the write could have landed any time from here on, so a
      // tombstone recorded after this point might be exactly that
      // delete.
      const settleStartedSeq = new Map<string, number>();
      const noteUpdate = (): void => {
        updatesSeen += 1;
      };
      // The sha of the last settle that committed — what the file must not
      // hold for `changed-on-disk` to be true of it. An unverifiable read
      // says nothing about the bytes, so it is not drift either.
      let lastSettledSha: string | null = null;
      const fileDriftedFromSettled = async (settled: string): Promise<boolean> => {
        const digest = await digestSettledFile(rootPath, input.path);
        if (digest.kind === "unverifiable") return false;
        return digest.kind === "changed" || digest.sha256 !== settled;
      };
      // While its file is deleted outside dohc, the document's text is only
      // in this session: once the session is released, capture retires the
      // path and the document's history goes with it. So from the first
      // save refused over the missing file until a save writes the file,
      // Notices keeps a draft of the newest text, through a crash or any
      // close. The steps run in order, and each one retries the removal of
      // drafts a newer one replaced.
      let currentDraft: string | null = null;
      let draftSteps: Promise<void> = Promise.resolve();
      const draftStep = (step: () => Promise<void>): void => {
        draftSteps = draftSteps.then(step).then(discardObsoleteDrafts);
      };
      const setTextAside = (): void =>
        draftStep(async () => {
          if (entry === null || (await absentHeadDiskState(rootPath, input.path)) !== "missing")
            return;
          // A draft the store refused has told the person.
          const draft = await entry.session.setTextAside().catch(() => null);
          if (draft === null) return;
          if (currentDraft !== null) obsoleteDrafts.add(currentDraft);
          currentDraft = draft;
        });
      const retireTextSetAside = (): void =>
        draftStep(async () => {
          if (currentDraft !== null) obsoleteDrafts.add(currentDraft);
          currentDraft = null;
        });
      const onSettled = async (
        result: {
          sha256: string;
          content: string | null;
          // The daemon reports whether the settled document reached the workspace
          // file. Only an explicit success may continue to the save notification.
          materialized: boolean;
        },
        token: number,
        generation: number,
      ) => {
        // The settle committed — every branch below is about the FILE, not
        // the lineage — so the updates this settle carried are a moment in
        // History now. Updates that arrived after its start are not: they
        // belong to a later settle's claim, which only that settle can
        // redeem.
        const claim = settleClaims.get(settleId(token, generation));
        settleClaims.delete(settleId(token, generation));
        const startedSeq = settleStartedSeq.get(settleId(token, generation));
        settleStartedSeq.delete(settleId(token, generation));
        if (claim !== undefined && claim > updatesSettled) updatesSettled = claim;
        lastSettledSha = result.sha256;
        // The settle committed, but the engine says the FILE did not move
        // (materialization blocked by containment — a symlinked target — with
        // the write pending a retry). Say so rather than report a save the
        // disk never received.
        if (result.materialized === false) {
          onError(
            `ydoc settle of ${input.path}`,
            new Error(
              "the engine committed the settle but could not write the file (blocked target); the write is pending a retry",
            ),
          );
          reportSaveState("error", takeSaveToken(token, generation), "outcome");
          return false;
        }
        lastKnownDiskSha = result.sha256;
        // The engine just wrote this path's settled content to disk — the
        // proof a stand-down marker denies. This fires for every
        // settle on this session, including the pre-close one a rename's
        // vacate runs, so a mid-session rename over a recovered path is
        // covered too. An open alone is not this proof: it shows no
        // conflicting lease, not that anything reached disk.
        //
        // The same proof retires this path's no-debt tombstone. A session
        // is classified once, at open, against a delete it predates. Left
        // in place, the tombstone would make a later transient close
        // failure for this session, over edits made after this recovery,
        // read as the deleted incarnation's and get cancelled. The proof
        // holds because the engine refuses a settle while a file this
        // document had is missing, including in a replacement after a
        // restart. rpc_ydoc.rs tests both, `…after_an_external_delete…`
        // and `…after_a_restart…`.
        //
        // Only a tombstone that predates this settle's own start is
        // cleared: this callback can run late, behind an occupied capture
        // chain, and a delete that lands after the write materialized but
        // before this callback runs must survive.
        const staleTombstone = recentExternalDeletesWithNoDebt.get(input.path);
        if (
          staleTombstone !== undefined &&
          startedSeq !== undefined &&
          staleTombstone.deletedSeq < startedSeq
        ) {
          recentExternalDeletesWithNoDebt.delete(input.path);
        }
        //
        // Clear the ABANDONMENT, not the debt: this entry may
        // belong to an older generation whose own release is still being
        // refused (L). That entry is L's only owner — deleting it here
        // strands the lease at ydoc-session-busy until the daemon
        // restarts, exactly what the surrounding comments guard against.
        const clearedStandDown = detachedLockedDebts.get(input.path);
        if (clearedStandDown?.stoodDown) {
          clearedStandDown.stoodDown = false;
          // The flag alone does not say whether L is still owed. Only
          // that older generation's own closure knows. Ask it, on the
          // chain (this settle's completion runs off it). With nothing
          // owed, paying now retires the entry, as the `writeCancelled`
          // branch below does for a non-stood-down debt. A discharged
          // debt left in place would make a later delete trace a
          // cancellation for a write that was never pending, and would
          // keep the closure graph retained past workspace stop. With a
          // release still refused, the same call re-arms that retry on
          // its own schedule, so this settle never strands it.
          // Fire-and-forget: a stalled release here must never fail this
          // settle's own success.
          enqueue(`ydoc close retry of ${input.path}`, () =>
            clearedStandDown.pay().catch((error: unknown) => {
              onError(`ydoc close retry of ${input.path}`, error);
            }),
          );
        }
        // The engine owns the artifact: a settle it reports as
        // materialized either wrote the file or found those bytes already
        // there. The desktop writes nothing here. An unchanged projection
        // is answered from the lineage without touching the file, so a
        // second write would replace whatever an outside writer had put
        // there. The desktop reads the file to decide what to report.
        //
        // The digest comes from a bounded streaming hash, not from
        // readDiskTextState: that reader answers "can capture own this?" and
        // returns no sha at all past its 5 MiB cap, which would read as
        // "no proof of drift" for the largest files.
        const digest = await digestSettledFile(rootPath, input.path, true);
        if (digest.kind === "unverifiable") {
          // dohc could not check the file, which is not the same as knowing it
          // changed: a transient lock (a scanner holding it open) must not
          // send the user to History for a file that probably holds exactly
          // this document. It is the retryable failure — the next settle
          // checks again.
          onError(
            `ydoc settle of ${input.path}`,
            new Error(
              `the engine settled the document but dohc could not check the file: ${digest.reason}`,
            ),
          );
          reportSaveState("error", takeSaveToken(token, generation), "outcome");
          return false;
        }
        if (digest.kind === "changed" || digest.sha256 !== result.sha256) {
          // Gone, too big to be this document, or simply different: in none of
          // those does the file hold what the editor holds. A delete counts as
          // changed — it is an intent, and recreating the file would be the
          // same overwrite in reverse. The text stays in the CRDT and in
          // History either way.
          reportSaveState("changed-on-disk", takeSaveToken(token, generation), "outcome");
          return false;
        }
        reportSaveState(
          "saved",
          takeSaveToken(token, generation),
          "outcome",
          undefined,
          undefined,
          digest.secret,
        );
        // The file holds the text, so its draft goes.
        retireTextSetAside();
        return true;
      };
      // Claim exactly what this settle can carry. The daemon serves one
      // session's commands in order, so an update already sent is in the
      // settle that follows it; one sent after this point is not.
      const onSettleStart = (token: number, generation: number) => {
        settleStarts += 1;
        settleClaims.set(settleId(token, generation), updatesSeen);
        settleStartedSeq.set(settleId(token, generation), nextObservationSeq());
        const saveToken = ++saveStateTokens;
        settleSaveStateTokens.set(settleId(token, generation), saveToken);
        reportSaveState("settling", saveToken, "start");
      };
      // The one place a background settle failure is observable. Log it with
      // the path and the wire error, and tell the editor the file on disk is
      // behind — a settle that never lands is the user's content going
      // nowhere.
      //
      // The close path below corrects this report, and only ever
      // downwards in loudness. Reporting the failure first and withdrawing it
      // once the release proves it benign is deliberate: a report deferred
      // until the outcome is known can be dropped, and a dropped settle
      // failure is the silent loss this callback exists to prevent. An extra
      // `error` that gets corrected cannot lose anything.
      //
      // Remembered per FAILURE, not as one latest-failure slot. This session
      // outlives the daemon generation under it, each generation runs its own
      // settle chain, and their tokens both start at 1 — so a slot could be
      // overwritten by an unrelated generation's failure between the close's
      // settle and its release, and the close would then withdraw nothing.
      // Keying on the error itself is what the close already matches on, and
      // a WeakMap keeps the record exactly as long as the error exists.
      const settleFailureTokens = new WeakMap<object, number>();
      const onSettleError = async (error: unknown, token: number, generation: number) => {
        // This settle carried nothing to History, so its claim is dropped
        // unredeemed — and only its claim, whichever settle finishes first.
        settleClaims.delete(settleId(token, generation));
        settleStartedSeq.delete(settleId(token, generation));
        const saveToken = takeSaveToken(token, generation);
        if (typeof error === "object" && error !== null) {
          settleFailureTokens.set(error, saveToken);
        }
        if (!(error instanceof YdocOwnerDraftPendingError)) {
          onError(`ydoc settle of ${input.path}`, error);
        }
        const staleTarget = isConflictStaleTargetCause(error);
        if (staleTarget) {
          setTextAside();
          const expected = lastKnownDiskSha;
          if (
            !changedOutside &&
            keepsTextInHistory &&
            entry !== null &&
            expected !== null &&
            hasUnsavedEdits()
          ) {
            const disk = await digestSettledFile(rootPath, input.path);
            if (
              disk.kind === "sha256" &&
              disk.sha256 !== expected &&
              !stopped &&
              !shuttingDown &&
              liveYDocSessions.get(input.path) === entry
            ) {
              changedOutsideProbed = true;
              entry.changedOutside();
            }
          }
        }
        reportSaveState(
          changedOutside && keepsTextInHistory && staleTarget
            ? "changed-on-disk"
            : settleFailureSaveState(error),
          saveToken,
          "outcome",
          hasRefusalInCauseChain(error, isYdocAuthorCapacityRefusal),
          error,
        );
      };
      let entry: LiveYDocSession | null = null;
      const { session, head, lineage, unsettled } = await openRestartSafeRustYDocSession({
        ...(input.allowLossySourceSha256
          ? { allowLossySourceSha256: input.allowLossySourceSha256 }
          : {}),
        versionId,
        path: input.path,
        ...(input.contentKind ? { contentKind: input.contentKind } : {}),
        onTypingUnresolved: () => reportSaveState("settling", 0, "status"),
        onDead: () => {
          if (
            entry !== null &&
            liveYDocSessions.get(input.path) === entry &&
            entry.status === "live"
          ) {
            entry.status = "dead-generation";
          }
          reportSaveState("settling", 0, "status");
        },
        onAlive: () => {
          if (
            entry !== null &&
            liveYDocSessions.get(input.path) === entry &&
            entry.status === "dead-generation"
          ) {
            entry.status = "live";
          }
          reportSaveState("settling", 0, "status");
        },
        onObjectChanged: () => {
          try {
            input.onObjectChanged?.();
          } catch {
            // Observer boundary, like the save-state hook.
          }
        },
        onRemoteUpdate: (update, updateHead, localAcknowledgement) => {
          if (!localAcknowledgement && update.byteLength > 2) noteUpdate();
          input.onRemoteUpdate(update, updateHead);
        },
        onLineageReplaced: (update, recoveredPaths, replacementHead) => {
          noteUpdate();
          input.onLineageReplaced?.(update, recoveredPaths, replacementHead);
          reportSaveState("settling", 0, "status");
          enqueue(`ydoc replacement settle of ${input.path}`, async () => {
            if (
              entry !== null &&
              liveYDocSessions.get(input.path) === entry &&
              entry.status === "live"
            )
              settleOnOpen();
          });
        },
        onEditRefused: input.onEditRefused,
        onOwnerEditQueued: input.onOwnerEditQueued,
        onSettled,
        onSettleStart,
        onSettleError,
      });
      // Edits no save carried, including unsettled text the session opened
      // with until a save settles it.
      const hasUnsavedEdits = (): boolean =>
        updatesSeen !== updatesSettled || (unsettled && lastSettledSha === null);
      // Register the live session only after the open succeeds (a secret/
      // already-live/path-not-in-version rejection propagates to the caller
      // and never guards a path that has no session). The close below drops the entry
      // only when teardown succeeds: a failing close retains a
      // failing-close entry so the reservation/retry are not lost and capture
      // stays deferred for the path.
      //
      // The detached locked-write debt. A replicated lineage compacts on
      // release without the local-only pending-job guard (durable.rs), so
      // a close can release successfully over a locked settle: the
      // provider throws YdocReleasedWithSettleFailureError, and the session
      // and its entry are both gone. This debt reopens enough state to
      // settle, and an unchanged projection routes through the engine's
      // idempotent settle, which replays the pending write.
      //
      // It pays on the capture chain and re-checks the world at fire time,
      // which gives the debt one owner and keeps it behind the version
      // fence:
      //
      // - A live entry for the path takes the debt. Opening a document
      //   settles only a lineage the engine reports unsettled, so the live
      //   session's settle is asked for explicitly.
      // - A workspace on another version drops it with a trace. Reopening
      //   the captured version here could write the old version's
      //   projection over the active one. Nothing durable is lost: the
      //   fence replays pending materializations before any switch scans
      //   the filesystem (lib.rs, materialize_replay_pending_for_fence).
      //
      // The debt's own timer calls the payment (wrapped in `enqueue`), and
      // so does a chain task that must drain the debt before touching the
      // path, such as a rename.
      let detachedRetryMs = teardownRetry.initial;
      // One debt, one timer.
      let pendingRetryTimer: ReturnType<typeof setTimeout> | null = null;

      // ── A debt owes two things ──────────────────────────────────────
      //
      //   W  the newest Y.Doc state must reach the Markdown artifact
      //   L  a retry session whose RELEASE the daemon refused must still
      //      be released: ydoc_close_inner reinserts that session and it
      //      keeps its lease, so every later open of the path answers
      //      ydoc-session-busy until the daemon restarts
      //
      // The registry entry lives until both are discharged, and cancelling W
      // never cancels L.

      // W's proof is asked, never stored. Every remote update bumps the
      // sequence; a settle records the value it is known to carry,
      // snapshotted before it is issued because the projection is taken
      // inside that call. The write is proven only while the two still
      // agree, so an update arriving after a settle succeeds withdraws the
      // proof by itself.
      //
      // Only a materialized settle records anything. A settle resolving is
      // the adjacent operation, not the write: the engine commits the
      // lineage and answers `materialized: false` for a target it declines
      // to write — a symlinked path or ancestor — so the artifact is still
      // stale when the call comes back clean. That field is part of what
      // proof means; a guard beside the call would only move the hole to the
      // next discharge path.
      let updateSeq = 0;
      let settleCovers = -1;
      const writeIsProven = (): boolean => settleCovers === updateSeq;

      // L's holder: a session the daemon refused to release. Assigned only
      // where a close fails, cleared only where a close succeeds.
      let pendingRelease: WorkspaceEngineYDocProviderSession | null = null;

      // W is cancelled: the path is gone, or the engine will refuse this
      // write however long anyone waits. L can still be outstanding.
      let writeCancelled = false;

      // The only way this debt lets go of a lease. Release first, forget
      // second: a refused release keeps the session, because dropping the
      // reference leaves the lease with no owner at all.
      const releaseRetainedSession = async (): Promise<void> => {
        const held = pendingRelease;
        if (held === null) return;
        // `settle: false` is a preference, not a promise: the provider
        // escalates a refused release to a settling close so pending edits
        // survive a transient failure. That is right while this debt still
        // owes a write. It is wrong the moment W is cancelled — the path is
        // gone, or the engine refuses this write for good, and the
        // escalation would materialize the canonical Y.Doc back onto the
        // path the user just deleted. `settleOnRefusal: false` hands the
        // refusal back instead, which is what keeps the lease retryable
        // without ever writing.
        await held.close(
          writeCancelled ? { settle: false, settleOnRefusal: false } : { settle: false },
        );
        pendingRelease = null;
      };

      // Give up on W and say why — the user is the last one who can act on
      // this. L is untouched: the debt survives whenever a lease is still
      // held, so the ladder keeps retrying the release alone.
      //
      // The entry stays, marked stood-down, instead of being deleted:
      // a stood-down debt refuses the rename instead of reading
      // as paid.
      const standDownFromWrite = (message: string): void => {
        writeCancelled = true;
        onError(`ydoc close retry of ${input.path}`, new Error(message));
        const debt = detachedLockedDebts.get(input.path);
        if (debt) debt.stoodDown = true;
        if (pendingRelease === null) return;
        armDetachedLockedRetry();
      };

      // The one stand-down a clean settle can earn. Named separately because
      // both discharge paths reach it and the user's next step is the same
      // from either.
      //
      // Which component is the symlink, the wire does not say: the engine
      // checks the ancestors and the target file itself
      // (prepare_target_parent_symlink_free) and answers the same
      // `materialized: false` either way. So the instruction covers both.
      // Naming only the folder sent a user whose note.md IS the symlink to
      // replace it with a directory, which can never materialize.
      const standDownFromBlockedTarget = (): void =>
        standDownFromWrite(
          `locked-write retry stopped: the engine committed the settle but did not write ${input.path}. dohc does not write through symlinks, and either the file or a folder above it is one. The edits stay in the document's history. Replace the linked file with a real file, or the linked folder with a real folder. Then open ${input.path} to write it again.`,
        );

      // The one stand-down message both the registration door
      // (`scheduleDetachedLockedSettle`, below) and a retry's own consult
      // (`suppressSettleForRemoval`, next) report on the same tombstone
      // match — kept as one string so the two doors can never drift apart.
      const removalStandDownMessage = (tombstone: { expected: boolean }): string =>
        tombstone.expected
          ? `locked-write retry cancelled: dohc's own removal of ${input.path} removed the path while a pending write waited; the edits remain in the document lineage`
          : `locked-write retry cancelled: an external delete of ${input.path} removed the path while a pending write waited; the edits remain in the document lineage`;

      // `observeFileEvents`'s direct-arm door:
      // called at watcher-delivery time, bypassing the TTL-bounded
      // no-debt tombstone map entirely, so nothing here can expire before
      // a later-stage retry arrives to ask. The same age discrimination
      // `consumeRecentExternalDeleteWithNoDebt` applies still holds — a
      // session opened after the delete is this path's later recreation,
      // not the incarnation the delete orphaned.
      const armRemovalSuppression = (expected: boolean, deletedSeq: number): void => {
        if (writeCancelled || sessionOpenedSeq > deletedSeq) return;
        standDownFromWrite(removalStandDownMessage({ expected }));
      };

      // A retry's own removal check. `scheduleDetachedLockedSettle`
      // (below) is the debt-REGISTRATION door and asks this once, but two
      // ladders re-run a settle without ever passing back through it: this
      // debt's own payment retry (`settleForProof`) once armed, and the
      // separate close-retry ladder (`scheduleTransientCloseRetry`) that
      // owns the unreplicated shape and never registers a debt at all. A
      // delete landing after registration but before one of those retries
      // would reach neither fence, so both ask here, at the last point
      // before their own write. `writeCancelled` makes the stand-down
      // sticky: once one retry stands down, every later retry short-circuits
      // without re-consuming or re-announcing the same tombstone.
      const suppressSettleForRemoval = (): boolean => {
        if (writeCancelled) return true;
        const tombstone = consumeRecentExternalDeleteWithNoDebt(input.path, sessionOpenedSeq);
        if (tombstone === null) return false;
        standDownFromWrite(removalStandDownMessage(tombstone));
        return true;
      };

      const payDetachedLockedDebt = async (): Promise<void> => {
        await observationResync;
        // Another edge may have paid, transferred, or cancelled this debt
        // after the timer's own check — a destructive vacate cancels
        // registry entries while a fired payment can already sit queued
        // behind it on the chain. The registry is the single owner record:
        // no longer named there means nothing left to do.
        if (detachedLockedDebts.get(input.path)?.pay !== payDetachedLockedDebt) {
          return;
        }
        if (stopped) {
          // A retained lease needs no release here: stop() closes the
          // store it belongs to, which drops every session lease with it.
          detachedLockedDebts.delete(input.path);
          return;
        }
        // A destructive operation is under way over this path and its disk
        // work has not reported yet. Starting here settles a path
        // that is about to stop existing, and no later cancel can recall
        // the RPC. Defer, do not stand down: the removal can still fail,
        // and the finisher is what decides between cancelling this debt and
        // restoring it.
        if (removalWindowFor(input.path) !== null) {
          armDetachedLockedRetry();
          return;
        }
        // WHERE a failure came from decides which obligation it answers: a
        // settle refusal answers W, a close refusal answers L. They share
        // one catch, and "terminal" means opposite things for the two — a
        // refused write must stop, a refused release must keep retrying —
        // so the settle's own failure is tagged here rather than guessed
        // at from the wire code alone.
        let settleFailure: unknown = null;
        // Answers whether the artifact MOVED. `materialized: false` has one
        // producer: the materialization job was blocked because the target
        // file or one of its ancestors is a symlink (`JobOutcome::Blocked`
        // <- `MaterializeError::SymlinkTarget`). Waiting restores no
        // containment, so that answer belongs with the terminal settle
        // refusals rather than the transient ones this ladder exists to
        // outlast.
        const settleForProof = async (
          session: WorkspaceEngineYDocProviderSession,
        ): Promise<boolean> => {
          // Snapshot before issuing: the projection is taken inside the
          // call, so an update delivered while it is in flight is already
          // outside what it carries. Erring wide costs one extra settle;
          // erring narrow loses the update entirely.
          const covers = updateSeq;
          // Ask again, at the last point where the answer still stops a
          // write. The check at the top of this payment is stale by now: a
          // payment runs on the capture chain, but the edges that cancel it
          // do not. A delete or move finisher runs off the chain, after its
          // disk work, so it can cancel while this payment is parked in an
          // awaited RPC — the version read, the open, the reconnect ladder.
          // Settling on that stale yes writes the path the user just removed
          // or moved away, which is the recreation every fence above exists
          // to prevent. `suppressSettleForRemoval` covers the same window
          // for a delete that landed after registration passed with no
          // tombstone yet on record. `suppressSettleForRemoval`
          // already opens with `if (writeCancelled) return true;`, side-
          // effect-free, so a separate `writeCancelled ||` guard here
          // would only duplicate that check.
          if (
            detachedLockedDebts.get(input.path)?.pay !== payDetachedLockedDebt ||
            suppressSettleForRemoval()
          ) {
            throw new DetachedPaymentCancelledError(input.path);
          }
          let result;
          try {
            result = await session.settleNow({ summary: "session close" });
          } catch (error) {
            settleFailure = error;
            throw error;
          }
          if (result?.materialized) settleCovers = covers;
          return result?.materialized === true;
        };
        try {
          if (writeCancelled) {
            // Only L is left. Never open a session here: the path this
            // debt names is gone, or its write is refused for good, and
            // reopening it would recreate what the user removed.
            await releaseRetainedSession();
            // This release proves the lease, not the write. A stood-down
            // debt's marker survives it — but a debt cancelled by
            // the delete/move seam (`discardDetachedLockedDebt`, no
            // marker) had only its lease left to finish: drop the entry
            // now, or it sits forever and a later rename onto this freed
            // path would read it as still locked.
            const debt = detachedLockedDebts.get(input.path);
            if (debt && !debt.stoodDown) {
              detachedLockedDebts.delete(input.path);
            }
            return;
          }
          const live = liveYDocSessions.get(input.path);
          if (live) {
            // A HANDOFF, not a hand-wave. Firing this
            // settle and dropping the debt took "a live session exists"
            // as proof the write would land: that settle can exhaust its
            // own reconnect retry, and the receiving generation never saw
            // the original lock refusal, so nothing there re-arms. Await
            // it — success IS this write landing, and a failure keeps the
            // debt (a still-held lock re-arms; anything else reports and
            // re-arms like every other unproven attempt).
            const materialized = await settleForProof(live.session);
            // Asked before the proof: a blocked target is a definite answer
            // about this write, and `settleCovers` can still hold an earlier
            // settle's yes.
            if (!materialized) {
              standDownFromBlockedTarget();
              return;
            }
            if (writeIsProven()) {
              detachedLockedDebts.delete(input.path);
              return;
            }
            // The handoff settled, but over a projection it did not carry.
            // Nothing is discharged; the next attempt settles the newer
            // state.
            armDetachedLockedRetry();
            return;
          }
          // The active-version read lives inside the guarded block. It
          // can reject (the reconnect ladder exhausted, the engine
          // refusing the read), and a rejection outside would leave the
          // debt in the registry with no timer scheduled, stranded until
          // an unrelated lifecycle action or a restart. A failure here
          // re-arms like any other.
          const activeVersionId = await activeVersionIdOf(engine);
          if (activeVersionId !== versionId) {
            standDownFromWrite(
              `locked-write retry dropped: the workspace moved to version ${activeVersionId} while a pending write for version ${versionId} waited; the version fence replay owns pending writes across switches`,
            );
            return;
          }
          // A session whose release was refused is still alive in the
          // daemon: ydoc_close_inner reinserts it and it
          // keeps its lease, so opening a fresh session for this path is
          // answered ydoc-session-busy forever. Only that session can
          // finish its own release — retry its close before anything else.
          if (pendingRelease !== null) {
            await releaseRetainedSession();
            // L is discharged. W is not, and asking `writeIsProven()` here
            // would be a stored yes wearing a comparison's clothes:
            // `close()` unsubscribes from remote updates
            // before it asks the daemon to release, so a retained session
            // has been deaf since its first close. Its `updateSeq` is
            // frozen, so the comparison keeps answering yes over updates
            // the artifact never received. A retained settle is never
            // proof — re-arm, and let a fresh session settle what the
            // document holds now. One extra settle; never a lost update.
            armDetachedLockedRetry();
            return;
          }
          const { session: retrySession } = await openRestartSafeRustYDocSession({
            versionId,
            path: input.path,
            ...(input.contentKind ? { contentKind: input.contentKind } : {}),
            onDead: () => undefined,
            onAlive: () => undefined,
            onObjectChanged: () => undefined,
            onRemoteUpdate: (update) => {
              // An update the settle did not carry is not covered by
              // it. The close below cancels this update's debounce and
              // sends settle: false, and a replicated lineage compacts
              // and releases without the local-only unsettled guard
              // (durable.rs) — so the close succeeds over a projection
              // that never reached Markdown. Bumping the sequence is
              // the whole record: whether it outran a settle is
              // decided by comparing it to what that settle covers.
              // A head alone carries no change.
              if (update.byteLength > 2) updateSeq += 1;
            },
            onLineageReplaced: () => {
              updateSeq += 1;
            },
            onSettleStart: () => undefined,
            onSettleError: () => undefined,
            onSettled: () => undefined,
          });
          let materialized: boolean;
          try {
            materialized = await settleForProof(retrySession);
          } finally {
            // The release is not suppressed: a replicated
            // update arriving between the settle and this release makes
            // `settle: false` escalate to a settling close, and that can
            // fail. Swallowing it dropped the debt while the daemon
            // session could stay reserved and the newest update had no
            // retry. The session is retained for its own close retry
            // rather than discarded, because the daemon keeps
            // its lease when it refuses a release.
            try {
              await retrySession.close({ settle: false });
            } catch (closeError) {
              pendingRelease = retrySession;
              throw closeError;
            }
          }
          if (!materialized) {
            // Same order as the handoff above: a blocked target answers this
            // write before any proof is consulted.
            standDownFromBlockedTarget();
            return;
          }
          if (!writeIsProven()) {
            // The close returned Ok, but about a projection this settle
            // never carried. That is proof of the RELEASE, not of the
            // write — the debt stands and the next attempt settles the
            // newer state.
            armDetachedLockedRetry();
            return;
          }
          // PROOF: the write landed and the session released.
          detachedLockedDebts.delete(input.path);
        } catch (retryError) {
          if (retryError instanceof DetachedPaymentCancelledError) {
            // A destructive edge cancelled this debt mid-payment. It owns the
            // trace and the lease handback; this payment simply stops, and
            // must not re-arm — the registry no longer names it, and arming
            // would only schedule a timer that stands down.
            return;
          }
          if (isFileLockedCause(retryError) || isRemoteUpdatesPendingCause(retryError)) {
            armDetachedLockedRetry();
            return;
          }
          if (retryError === settleFailure && isTerminalRefusal(retryError)) {
            // TERMINAL, not transient — and it came from the settle, so it
            // answers the write. The preimage no longer matches (the
            // external program edited the file before releasing its lock),
            // or materialization failed for good (the target turned
            // read-only, an ACL denies the replace). Polling that every 10
            // seconds reopened a session and logged the same error until
            // the workspace closed, and never told the user the one thing
            // they could act on. Give up on the write, keep the lease.
            //
            // The identity check is what keeps this narrow: a refused
            // RELEASE is terminal on the wire too, says nothing about the
            // write, and must keep retrying.
            standDownFromWrite(
              isConflictStaleTargetCause(retryError)
                ? `locked-write retry stopped: ${input.path} changed outside dohc while another program held it, so the pending write no longer matches the file. The edits stay in the document's history. Open ${input.path} to write them again.`
                : `locked-write retry stopped: the engine cannot write ${input.path} (${String((retryError as Error).message)}). Retrying cannot change that. The edits stay in the document's history. Open ${input.path} to write them again.`,
            );
            return;
          }
          // No proof either way — a failed release leaves the session
          // possibly reserved and the write possibly unlanded. Retain and
          // re-arm; the throw reports this attempt through the caller's
          // context without releasing the debt.
          armDetachedLockedRetry();
          throw retryError;
        }
      };
      const armDetachedLockedRetry = (): void => {
        if (stopped) return;
        // One debt, one timer. Every arming path can run
        // while a timer is already pending — a refused rename reaches
        // this through pay() while the original ladder still sleeps — and
        // stacking them gave each attempt its own independent ladder,
        // every one of which opens and settles a temporary session once
        // it reaches the cap. Replacing the pending timer keeps the work
        // proportional to the DEBT, not to how often something touched it.
        if (pendingRetryTimer !== null) clearTimeout(pendingRetryTimer);
        const delay = detachedRetryMs;
        detachedRetryMs = Math.min(detachedRetryMs * 2, teardownRetry.cap);
        pendingRetryTimer = setTimeout(() => {
          pendingRetryTimer = null;
          // Paid, transferred, or dropped by another edge while the timer
          // slept: the registry no longer names this routine — stand down.
          if (detachedLockedDebts.get(input.path)?.pay !== payDetachedLockedDebt) {
            return;
          }
          enqueue(`ydoc close retry of ${input.path}`, payDetachedLockedDebt);
        }, delay);
      };
      // Discarding a debt cancels W. It does not cancel L: a retained
      // retry session is a live daemon lease on this path, and the caller
      // that discards knows only that the path went away.
      const discardDetachedLockedDebt = async (): Promise<void> => {
        writeCancelled = true;
        if (pendingRetryTimer !== null) {
          clearTimeout(pendingRetryTimer);
          pendingRetryTimer = null;
        }
        if (pendingRelease === null) return;
        try {
          await releaseRetainedSession();
        } catch (error) {
          // The daemon refused the release again, and the discarding
          // caller only logs. Hand the lease back to the registry —
          // cancelled for the write, alive for the release — so the one
          // ladder keeps trying it. Dropping it here is exactly what
          // leaves the path at ydoc-session-busy until a daemon restart.
          scheduleDetachedLockedSettle();
          throw error;
        }
      };
      // The registration door. A close reaches here directly, when a
      // release succeeds over a failed settle, or off the chain, after a
      // transient close retry ladder that runs for up to
      // TEARDOWN_RETRY_CAP_MS. `discardDetachedLockedDebt`'s own
      // re-registration (`writeCancelled` already true) is release-only,
      // with no write left to resurrect anything, so it always registers.
      //
      // A fresh debt's ladder can reopen the canonical Y.Doc and settle it
      // back to disk, recreating a file an external delete removed in that
      // window. `cleanupDetachedDebtForEvent` cannot clean up a debt that
      // did not exist when the delete's watcher event ran, but it
      // remembers the path (`noteExternalDeleteWithNoDebt`). Consuming
      // that memory here cancels this write with the same trace the
      // watcher's cleanup uses. A raw disk stat cannot stand in: an absent
      // path means "deleted" and "never written yet" alike, and most
      // pending writes are their document's first materialization.
      //
      // `consumeRecentExternalDeleteWithNoDebt` matches only a session
      // that opened before the recorded delete, so a path's later
      // recreation registers normally. The memory is never invalidated on
      // recreation: an old session can still be mid-retry-ladder then, and
      // its late debt would settle its stale canonical doc over the new
      // file.
      //
      // Best-effort, not a fence: the watcher's memory expires
      // (`EXPECTED_ENGINE_EVENT_EXPIRY_MS`), and a delete landing after
      // that window, or after this door registered, is not caught here.
      // `cleanupDetachedDebtForEvent` is the authoritative door for those.
      const scheduleDetachedLockedSettle = (): void => {
        if (stopped) return;
        const tombstone = writeCancelled
          ? null
          : consumeRecentExternalDeleteWithNoDebt(input.path, sessionOpenedSeq);
        if (tombstone !== null) {
          onError(
            `ydoc close retry of ${input.path}`,
            new Error(removalStandDownMessage(tombstone)),
          );
          return;
        }
        detachedLockedDebts.set(input.path, {
          pay: payDetachedLockedDebt,
          arm: armDetachedLockedRetry,
          discard: discardDetachedLockedDebt,
          stoodDown: false,
        });
        armDetachedLockedRetry();
      };
      // A close whose settle met the transient lock keeps a debt nobody
      // else will pay: the renderer forgets the session on a failed
      // close, and the durably pending write would sit until restart. The
      // ENTRY outlives the renderer, so the capture layer retries the
      // teardown on a doubling delay until the lock releases — each retry
      // re-runs the pre-close settle — or a non-lock failure says retrying
      // cannot help. A paid debt removes the entry, which disarms this.
      let transientCloseRetryMs = teardownRetry.initial;
      let transientCloseRetryTimer: ReturnType<typeof setTimeout> | null = null;
      const scheduleTransientCloseRetry = (
        error: unknown,
        opts?: WorkspaceEngineYDocCloseOptions,
      ): void => {
        if (!isTransientEngineCause(error) || transientCloseRetryTimer !== null) return;
        if (stopped || liveYDocSessions.get(input.path) !== entry) return;
        const delay = transientCloseRetryMs;
        transientCloseRetryMs = Math.min(transientCloseRetryMs * 2, teardownRetry.cap);
        transientCloseRetryTimer = setTimeout(() => {
          transientCloseRetryTimer = null;
          if (stopped || liveYDocSessions.get(input.path) !== entry) return;
          // This retry's own removal check. No debt is ever
          // registered for this ladder, so nothing else asks whether the
          // file this retry is about to write was deleted since the last
          // attempt. Ask here, at the last point before the retry's own
          // settle — the first attempt (above, not this timer) keeps
          // asking nothing, exactly as before, so a settle refusal it
          // meets still produces the same failure the registration door
          // downstream depends on.
          //
          // Always asked, even when this retry's own opts already carry
          // `settle: false`: that option is a preference, not
          // a promise — a release the daemon refuses still escalates to a
          // settling close unless `settleOnRefusal: false` comes with it
          // (ydocProviderSession.ts) — so a caller's own settle:false does
          // not retire the resurrection risk this check exists to catch.
          const retryOpts: WorkspaceEngineYDocCloseOptions | undefined = suppressSettleForRemoval()
            ? { ...opts, settle: false, settleOnRefusal: false }
            : opts;
          void closeEntry(retryOpts).catch((retryError: unknown) => {
            if (isTransientEngineCause(retryError)) {
              // `retryOpts`, not the outer `opts`: a suppressed retry's
              // forced `settle: false, settleOnRefusal: false` must carry
              // into whichever call ends up arming the next attempt.
              scheduleTransientCloseRetry(retryError, retryOpts);
              return;
            }
            // A non-lock failure is new information: the debt cannot be
            // paid by waiting, and nobody upstream is listening anymore.
            onError(`ydoc close retry of ${input.path}`, retryError);
          });
        }, delay);
      };
      // The close was refused and eviction released the lease. The absent-head
      // checks below must not treat that release as a successful settlement.
      let dischargedByEvict = false;
      // Once the lease is gone, the close answers only after capture stops
      // holding the outside change, so a reopen shows the disk version. A
      // reopen within capture's next tick would take the lease again first.
      // Until capture records it, an open of this path waits (see
      // `outsideWritesUnrecorded`).
      const recordOutsideWrite = async (): Promise<void> => {
        const deadline = Date.now() + OUTSIDE_WRITE_RECORD_DEADLINE_MS;
        try {
          for (let attempt = 1; ; attempt += 1) {
            if (
              stopped ||
              shuttingDown ||
              !(await outsideWriteWaits(input.path, changedOutsideProbed).catch(
                (error: unknown) => {
                  if (isCaptureBusy(error)) return true;
                  throw error;
                },
              ))
            ) {
              outsideWritesUnrecorded.delete(input.path);
              return;
            }
            const backoff = Math.min(25 * 2 ** attempt, 500);
            if (Date.now() + backoff >= deadline)
              throw new Error("capture still holds the change made outside dohc");
            await new Promise((resolve) => setTimeout(resolve, backoff));
          }
        } catch (error) {
          if (stopped || shuttingDown) return;
          outsideWritesUnrecorded.set(input.path, changedOutsideProbed);
          onError(`capture of ${input.path} after its close`, error);
        }
      };
      // The save this close refused over the outside change reads as that
      // change, so a save-failure notice does not outlive the document.
      const reportChangedOutsideClose = (error: unknown): void => {
        const key = (value: unknown): object | null =>
          typeof value === "object" && value !== null ? value : null;
        const failure = key(error);
        const cause = failure && "cause" in failure ? key(failure.cause) : null;
        const failedToken =
          (failure && settleFailureTokens.get(failure)) ??
          (cause && settleFailureTokens.get(cause)) ??
          0;
        reportSaveState("changed-on-disk", failedToken, "status");
      };
      let closeInFlight: Promise<void> | null = null;
      let quitClose: Promise<void> | null = null;
      let quitEvictionFailure: { closeError: unknown; evictError: unknown } | null = null;
      const closeEntry = (opts?: WorkspaceEngineYDocCloseOptions): Promise<void> => {
        if (shuttingDown && quitClose) return quitClose;
        // A close waits for the draft its refused save sets aside, and
        // tries again to remove drafts a newer one replaced.
        const closing =
          shuttingDown && closeInFlight
            ? closeInFlight
            : attemptCloseEntry(opts).finally(() => {
                draftStep(async () => undefined);
                return draftSteps;
              });
        closeInFlight = closing;
        if (shuttingDown) quitClose = closing;
        const completed = (): void => {
          // Also retain a renderer close that quit overtook while it waited.
          if (shuttingDown) quitClose ??= closing;
          if (closeInFlight === closing) closeInFlight = null;
        };
        void closing.then(completed, () => {
          completed();
          // Later quit callers may retry the handover, never the close.
          if (
            shuttingDown &&
            quitClose === closing &&
            quitEvictionFailure &&
            isTransientEngineCause(quitEvictionFailure.evictError)
          ) {
            quitClose = null;
          }
        });
        return closing;
      };
      // A settle over a deleted file is refused and reads as a failed save, so
      // a document History fully holds closes without one.
      const releasedRecordedDeletedDocument = async (
        opts?: WorkspaceEngineYDocCloseOptions,
      ): Promise<boolean> => {
        const recorded = (): boolean =>
          updatesSeen === updatesSettled &&
          (lastSettledSha !== null || (!unsettled && (head === "present" || lineage === "absent")));
        if (
          opts?.settle === false ||
          !recorded() ||
          (await absentHeadDiskState(rootPath, input.path)) !== "missing"
        )
          return false;
        return session
          .close({ ...opts, settle: false, settleOnRefusal: false, releaseIf: recorded })
          .then(
            () => true,
            () => false,
          );
      };
      const attemptCloseEntry = async (opts?: WorkspaceEngineYDocCloseOptions): Promise<void> => {
        await observationResync;
        liveEntry.closing = true;
        // An admitted record write owns no daemon lease. Keep the real
        // owner alive until its writes and settlement finish.
        await Promise.all(liveEntry.recordWriters);
        // THE ORPHAN'S POLICY, and it belongs to the ORPHAN rather than to
        // each caller. An orphan is a session no caller ever received: its
        // doc was seeded from neither a head nor a snapshot, so it holds
        // nothing of the user's, and settling it writes what replication
        // delivered over disk bytes the watcher has not captured yet.
        //
        // Two rounds fixed that at two call sites — the first release, then
        // the discharge — and a third was still escalating: the lifecycle
        // sweep a version switch, merge, rename or delete reaches. Three
        // sites is a class, so the rule moved here. Every present and
        // future caller inherits it, and a caller asking to settle an
        // orphan is asking for the one write that is never correct.
        const effective: WorkspaceEngineYDocCloseOptions | undefined =
          liveEntry.orphaned || (liveEntry.status === "failing-close" && suppressSettleForRemoval())
            ? { ...opts, settle: false, settleOnRefusal: false }
            : // Nothing to save, and a save would be refused over the change.
              changedOutside && !hasUnsavedEdits()
              ? { ...opts, settle: false }
              : opts;
        try {
          if (shuttingDown && quitEvictionFailure) throw quitEvictionFailure.closeError;
          if (!(await releasedRecordedDeletedDocument(effective))) await session.close(effective);
        } catch (error) {
          if (error instanceof YdocReleasedWithSettleFailureError) {
            // A transient settle failure under a succeeded release is the
            // replicated shape: this error is the last time anyone hears
            // about the unsettled document, so arm the detached debt before
            // the entry goes away.
            //
            // Either blocker qualifies, because the debt is paid by
            // settling and by the time this error exists the engine holds
            // the text either way: a file lock leaves the write durably
            // pending, and a busy store that had left text unsent refuses
            // the release rather than reaching here (ydocProviderSession
            // `close`). So the settle a payment runs can only be missing the
            // artifact, never the content.
            if (isTransientEngineCause(error.cause)) {
              scheduleDetachedLockedSettle();
            }
            // The daemon session and its lease are gone — only the settle
            // failed. Lift the guard like a clean teardown (capture of the
            // path must resume; nothing holds the reservation).
            if (liveYDocSessions.get(input.path) === liveEntry) {
              liveYDocSessions.delete(input.path);
            }
            // A replicated release succeeds over unsaved edits and keeps
            // them in the lineage. When the save was refused over a change
            // made outside dohc that capture holds, the disk version stands,
            // as it does after the local-only eviction below. Only a mocked
            // replicated session proves this branch (workspaceEngineCapture.test.ts).
            if (
              !shuttingDown &&
              keepsTextInHistory &&
              isConflictStaleTargetCause(error.cause) &&
              (changedOutside || (await outsideWriteWaits(input.path).catch(() => false)))
            ) {
              reportChangedOutsideClose(error);
              await recordOutsideWrite();
              return;
            }
            // The settle met a head the daemon's capture had already
            // moved: an edit made outside dohc, ingested before this close.
            //
            // This error, not the refusal, makes that benign. The release
            // that follows a refusal can refuse too (`UnsettledClose`,
            // crates/dohc-engine-collab/src/durable.rs), and the daemon then
            // reinserts the session entry (ydoc_close_inner in
            // crates/dohc-workspace-engine/src/lib.rs), so the doc stays
            // reserved, live, and unsaved. The provider throws this error
            // only after the release completed, and only from a close. The
            // token is looked up from the exact failure this close carries,
            // so the correction never withdraws another failure's `error`.
            //
            // `changed-on-disk` makes two assertions to the user, and each
            // needs its own proof:
            //
            //  1. "your text is safe in History": every update this document
            //     received is in a committed settle. A release proves that
            //     only for a local-only prune; a replicated lineage compacts
            //     and releases cleanly over unsettled text.
            //  2. "the file changed outside dohc": the file does not hold
            //     this document's last settled bytes. The engine raises
            //     ConflictStaleTarget for any divergence of the head,
            //     including a path rebound to another object and a settle
            //     whose materialization was blocked or superseded
            //     (crates/dohc-engine-runtime/src/actor.rs), where the disk
            //     still holds our own bytes. So read the file, as the
            //     ordinary settled path does.
            //
            // Fail either proof and the close stays loud.
            const failedToken =
              typeof error.cause === "object" && error.cause !== null
                ? settleFailureTokens.get(error.cause)
                : undefined;
            if (
              failedToken !== undefined &&
              isConflictStaleTargetRefusal(error.cause) &&
              updatesSeen === updatesSettled &&
              lastSettledSha !== null &&
              (await fileDriftedFromSettled(lastSettledSha))
            ) {
              reportSaveState("changed-on-disk", failedToken, "status");
              return;
            }
            throw error;
          }
          // A quit cannot wait for another settle attempt. Orphans and
          // cancelled writes also cannot settle. Eviction journals pending
          // text or preserves a recovered draft before releasing the lease.
          // So does a note's save refused over a change made outside dohc
          // that capture holds: the disk version stands, and capture's fold
          // keeps the unsaved text in a recovered copy and History
          // (ydoc_apply.rs, recover_unsettled_local_in_tx). Other
          // interactive close/switch failures keep their guard for retry.
          const keepDiskVersion =
            !shuttingDown &&
            keepsTextInHistory &&
            isConflictStaleTargetCause(error) &&
            (changedOutside || (await outsideWriteWaits(input.path).catch(() => false)));
          let evictFailure: unknown;
          if (
            shuttingDown ||
            keepDiskVersion ||
            ((liveEntry.orphaned || writeCancelled) && isYdocUnsettledCloseRefusal(error))
          ) {
            try {
              await session.evict();
              if (keepDiskVersion) {
                reportChangedOutsideClose(error);
                await recordOutsideWrite();
              }
              quitEvictionFailure = null;
              dischargedByEvict = true;
              if (liveYDocSessions.get(input.path) === liveEntry) {
                liveYDocSessions.delete(input.path);
              }
              return;
            } catch (evictError) {
              // Keep the close refusal as the caller's error, and report the
              // failed release separately. The guard below remains reserved.
              onError(`ydoc evict of ${input.path}`, evictError);
              evictFailure = evictError;
              if (shuttingDown) quitEvictionFailure = { closeError: error, evictError };
            }
          }
          // The reservation may still be held and the on-disk state is
          // indeterminate — retain a failing-close guard so a retry/force-close
          // can complete the teardown, and DO NOT swallow (data-integrity
          // teardown).
          if (liveYDocSessions.get(input.path) === liveEntry) {
            liveEntry.status = "failing-close";
            scheduleTransientCloseRetry(evictFailure ?? error, opts);
          }
          throw error;
        }
        // Lift the guard exactly when the session tears down (releasing the
        // single-canonical reservation), so ordinary capture of this path
        // resumes for the next opener / external editor.
        if (liveYDocSessions.get(input.path) === liveEntry) {
          liveYDocSessions.delete(input.path);
        }
        if (changedOutside && keepsTextInHistory && !shuttingDown) await recordOutsideWrite();
      };
      const liveEntry: LiveYDocSession = {
        path: input.path,
        versionId,
        session,
        publicSession: null,
        recordWriters: new Set(),
        closing: false,
        status: "live",
        orphaned: false,
        close: closeEntry,
        armRemovalSuppression,
        changedOutside: () => {
          if (changedOutside) return;
          changedOutside = true;
          // A drawing has no notice or reload, and its chip must not say
          // History keeps its strokes.
          if (!keepsTextInHistory) return;
          try {
            input.onChangedOutside?.(hasUnsavedEdits());
          } catch {
            // Observer boundary, like the save-state hook.
          }
        },
        takeOutsideWrite: () => {
          if (changedOutside || takingOutsideWrite) return;
          takingOutsideWrite = true;
          void (async () => {
            const disk = await digestSettledFile(rootPath, input.path);
            if (
              disk.kind === "sha256" &&
              takenOutside?.sha === disk.sha256 &&
              takenOutside.updates === updatesSeen
            )
              return true;
            const updates = updatesSeen;
            const take = await engine.takeOutsideChange?.(input.path);
            if (!take || take.status === "kept") return false;
            takenOutside = { sha: take.fileSha256, updates };
            if (take.status === "taken") options.onOutsideChangeTaken?.();
            return true;
          })()
            .catch(() => false)
            .then((took) => {
              takingOutsideWrite = false;
              if (!took && !stopped && liveYDocSessions.get(input.path) === liveEntry)
                liveEntry.changedOutside();
            });
        },
        isClean: () =>
          !liveEntry.closing &&
          !liveEntry.orphaned &&
          liveEntry.status === "live" &&
          liveEntry.recordWriters.size === 0 &&
          !changedOutside &&
          !hasUnsavedEdits(),
      };
      entry = liveEntry;
      // A session whose release failed is still the daemon's: a refused
      // close reinserts its entry with the lease held (ydoc_close_inner).
      // Retaining it here is what makes it reachable — by a version op,
      // by the path-scoped settle-and-close, and by the next open of this
      // path, which discharges it before binding.
      const retainUnreleased = (): void => {
        const registered = liveYDocSessions.get(input.path);
        if (registered === liveEntry) {
          liveEntry.status = "failing-close";
          return;
        }
        // Registered under nothing: this entry was never handed out, so it
        // exists only to keep the unreleased session reachable. A path some
        // later open owns is left alone — its entry is what teardown must
        // find — and a released session is not resurrected.
        if (registered === undefined && liveEntry.orphaned) {
          liveEntry.status = "failing-close";
          liveYDocSessions.set(input.path, liveEntry);
        }
      };
      // ABSENT-HEAD CONTRACT (stated on WorkspaceEngineCapture.openYDocSession).
      // Both absent means the daemon bound an empty doc over nothing. A
      // lineage without a head is the crash-orphaned draft the daemon
      // resurrects: it holds the user's only copy of those edits, and a
      // settle:false close of that dirty lineage would be refused and strand
      // the lease. Read here, on the capture chain, so no version op can land
      // between the version binding above and this check.
      let absentHeadDisk: AbsentHeadDiskState | null = null;
      if (head === "absent") {
        const disk = await absentHeadDiskState(rootPath, input.path);
        absentHeadDisk = disk;
        if (disk === "empty") lastKnownDiskSha ??= sha256Bytes(new Uint8Array());
        // Three rules, in this order. The order is the correctness
        // argument:
        //
        //  1. Content on disk always refuses a fresh bind. A resurrected
        //     lineage refuses only where capture can eventually reach it.
        //  2. An update that reached the session means the document exists
        //     here: a peer is replicating it into this version, so refusing
        //     "not in this version" would be false. Bind it.
        //  3. Nothing on disk, nothing replicated: the path is not in this
        //     version. Refuse — and release without ever settling.
        //
        // The admit paths (1's inverse, and 2) do not recheck the artifact
        // after deciding to admit. A writer can land while
        // `captureWillReachPath` below reads the policy and the disk
        // again, or after this call returns. Both windows are bounded the
        // same way: the settle refuses to materialize over a file that
        // drifted from what it settled (digestSettledFile here, the
        // materialized-sha comparison in actor.rs).
        //
        // Both rules below release the session and then describe the disk.
        // A release the budget refused describes neither: nothing was
        // released, the daemon still holds the restart-safe session, and
        // main answers a disk verdict with a plain `available:false`, the
        // writable plain editor, which would be a second writer over a
        // live session. The deadline keeps its own classification, which
        // main answers with `engineMayHoldDocument`.
        const releaseOrRefuse = async (): Promise<void> => {
          // Marked before the release, not after: no caller receives this
          // wrapper either way, and marking first is what puts this close
          // under the orphan's own never-settle policy instead of spelling
          // it out here.
          liveEntry.orphaned = true;
          try {
            await liveEntry.close({ settle: false });
          } catch (releaseError) {
            // Whatever refused it, this session is still the daemon's, and
            // the refusal below is the last reference to it. Retain it, or
            // the session keeps its lease and every later open of this path
            // answers ydoc-session-busy with nothing left to close it.
            retainUnreleased();
            // The BUDGET's own refusals keep their identity — an agent
            // reading the message needs the limit that fired. Everything
            // else becomes the one refusal that is true of all of them:
            // this session is still the daemon's.
            if (isEngineWorkspaceOpenRefusedError(releaseError)) {
              throw releaseError;
            }
            throw new YDocSessionUnreleasedError(input.path, releaseError);
          }
        };
        if (disk === "content") {
          const captureWillReachPath =
            lineage === "existing" &&
            policyTracksPath(input.path, await readPolicyForTask()) &&
            (await readDiskTextState(rootPath, input.path)).kind !== "untracked-content";
          if (lineage === "absent" || captureWillReachPath) {
            await releaseOrRefuse();
            throw new YDocUncapturedArtifactError(input.path);
          }
        }
        if (lineage === "absent" && disk === "missing" && updatesSeen === 0) {
          // The count cannot be read atomically with the release: the close
          // defers through the operation chain, so its provider has not
          // unsubscribed at this line and an update can still arrive before
          // the close reaches the daemon. `settleOnRefusal: false` is what
          // makes that survivable — without it the daemon's UnsettledClose,
          // which means exactly "content arrived after all", escalates to a
          // settling close and materializes the path this code is about to
          // call missing.
          // A refused release means an update won the gap — the daemon is
          // saying the lineage is dirty — and `releaseOrRefuse` has already
          // turned that into the unreleased refusal, which is the honest
          // one: nothing here may claim the path is missing while something
          // is writing it.
          await releaseOrRefuse();
          // A discharge that needed an EVICT was refused first, and the
          // prune-close refuses for one reason: the lineage holds content.
          // The eviction released the lease, so this is no longer the
          // unreleased refusal — but the path is still one something is
          // writing, and calling it missing would be as false as before.
          if (dischargedByEvict) {
            throw new YDocOpenRacedError(input.path);
          }
          // RECHECKED immediately before the claim. The release above
          // awaited a daemon round trip, and this chain serializes engine
          // work, not the filesystem — an agent or an external editor can
          // create the path inside that window, and the queued watcher then
          // captures a file we just told the user does not exist.
          //
          // This narrows, it does not close: a writer can always land one
          // tick after any recheck. It is here because this is the one
          // terminal decision that makes a user-facing statement, and a
          // false one is worth a second syscall. The admit paths take no
          // recheck deliberately — see the note below.
          if ((await absentHeadDiskState(rootPath, input.path)) === "missing") {
            throw new YDocPathNotInVersionError(input.path, versionId);
          }
          throw new YDocOpenRacedError(input.path);
        }
      }
      // Registered only after the open succeeds: a secret, already-live or
      // path-not-in-version rejection propagates to the caller and never
      // guards a path that has no session. The absent-head refusals above
      // register it themselves when their release fails, because the daemon
      // keeps that session and something must still be able to close it.
      liveYDocSessions.set(input.path, liveEntry);
      // An outside write capture held before this entry existed woke no
      // session, so read the held paths once instead of waiting for the poll.
      // Before start(), the first poll reads them.
      if (daemonCaptureHealthTimer !== null)
        void engine
          .watcherStatus?.()
          .then((status) => {
            if (
              !stopped &&
              !shuttingDown &&
              status?.deferredWrites.includes(input.path) &&
              liveYDocSessions.get(input.path) === liveEntry
            ) {
              liveEntry.takeOutsideWrite();
            }
          })
          .catch(() => undefined);
      // The editor's first save state, decided before it can show Saved.
      //
      // A document can open over an outside edit: write nothing and report
      // the error. A lineage the engine calls unsettled holds updates its
      // file may not (a crash between an edit and its settle, or remote
      // updates drained at this open): settle it now, and say "settling"
      // before this open returns, so the editor reads Saving… from its
      // first frame until the file has the text.
      const settleOnOpen = (): void => {
        reportSaveState("settling", 0, "status");
        const startsBefore = settleStarts;
        void (async () => {
          await options.openSettleGate?.();
          return await session.settleNow();
        })().catch((error: unknown) => {
          // A settle that started reports its own outcome. One refused
          // before it started (a removal under way, a closed session, a
          // failed revive) reports nothing, so close the "settling" above.
          if (settleStarts === startsBefore) {
            reportSaveState(settleFailureSaveState(error), 0, "status");
          }
        });
      };
      let initialUpdate = session.initialUpdate;
      if (head === "present") {
        const openingUpdates = updatesSeen;
        const snapshot = await engine
          .readTextFile({ workspaceId, versionId, path: input.path })
          .catch(() => null);
        const disk = await digestSettledFile(rootPath, input.path);
        lastKnownDiskSha ??= snapshot?.sha256 ?? (disk.kind === "sha256" ? disk.sha256 : null);
        const checkedClean =
          snapshot !== null && disk.kind === "sha256" && disk.sha256 === snapshot.sha256;
        const drifted =
          snapshot !== null &&
          (disk.kind === "changed" || (disk.kind === "sha256" && !checkedClean));
        if (drifted) {
          if (updatesSeen === openingUpdates && lastSettledSha === null) {
            // The retained Y.Doc text is not a History moment yet, so the
            // existing error state is the honest recovery surface. It carries
            // no settle token because this report did not come from a settle.
            reportSaveState("error", 0, "status");
          }
        } else if (unsettled) {
          settleOnOpen();
        } else if (
          checkedClean &&
          updatesSeen === updatesSettled &&
          updatesSeen === openingUpdates &&
          lastSettledSha === null
        ) {
          reportSaveState("saved", 0, "status");
        }
      } else if (lineage === "existing") {
        // A crash-kept draft of a file capture never recorded. Its text is
        // only in the lineage. Over the empty file New File leaves, settling
        // writes it. A missing file, or content capture cannot reach, is not
        // this draft's to overwrite, so the draft stays unsaved and says so.
        if (absentHeadDisk === "empty") {
          if (unsettled) settleOnOpen();
        } else {
          reportSaveState("error", 0, "status");
        }
      } else if (absentHeadDisk === "empty" && updatesSeen === 0) {
        if (session.newNoteSchemaVersion === 2) {
          noteUpdate();
          await session.applyDecidedLocalUpdate(startNoteInFormatTwo);
          initialUpdate = Y.encodeStateAsUpdate(session.doc);
        } else {
          reportSaveState("saved", 0, "status");
        }
      }
      const publicSession: WorkspaceEngineYDocOpenedSession = {
        get nativeOwner() {
          return session.nativeOwner;
        },
        get doc() {
          return session.doc;
        },
        initialUpdate,
        ...(session.objectId ? { objectId: session.objectId } : {}),
        ...(session.versionId ? { versionId: session.versionId } : {}),
        get lineageClaimId() {
          return session.lineageClaimId;
        },
        contentKind: session.contentKind,
        lineageAtOpen: lineage,
        get artifactAssets() {
          return session.artifactAssets ?? [];
        },
        path: session.path,
        get headSha256() {
          return session.headSha256;
        },
        keptEditsPath: session.keptEditsPath,
        get ownerBound() {
          return session.ownerBound;
        },
        leaveLiveEditing(leave, late) {
          return session.leaveLiveEditing!(leave, late);
        },
        async readArtifactAsset(descriptor) {
          const bytes = await engine.readBinaryBlob({
            workspaceId,
            sha256: descriptor.sha256,
          });
          if (!bytes) {
            throw new Error(
              `Artifact asset ${descriptor.id} is missing from version ${versionId}. Open the file again after sync finishes.`,
            );
          }
          const actualSha256 = sha256Bytes(bytes);
          if (actualSha256 !== descriptor.sha256) {
            throw new Error(
              `Artifact asset ${descriptor.id} failed its SHA-256 check. Open the file again after sync finishes.`,
            );
          }
          return { descriptor, bytes };
        },
        // Two counters ride this call, and they are not the same count.
        // `noteUpdate` is the close counter: it asks whether every
        // update is covered by a settle, counts here at hand-over, and
        // over-counts on purpose — over-counting only costs loudness.
        // `onArmed` is the save counter: it asks which edits a
        // settle may vouch for, so it must fire at the moment a settle
        // carrying this update is ARMED, deeper in and later. Merging them
        // would break one or the other.
        applyLocalUpdate: (update, onArmed, applyOptions) => {
          noteUpdate();
          return session.applyLocalUpdate(update, onArmed, applyOptions);
        },
        applyDecidedLocalUpdate: (decide, onArmed, applyOptions) => {
          noteUpdate();
          return session.applyDecidedLocalUpdate(
            (doc) => {
              input.assertRecordWritable?.();
              return decide(doc);
            },
            onArmed,
            applyOptions,
          );
        },
        settleNow: (opts) => session.settleNow(opts),
        close: closeEntry,
      };
      liveEntry.publicSession = publicSession;
      if (recordWrite)
        return {
          applyDecidedLocalUpdate: (decide, onArmed, applyOptions) =>
            publicSession.applyDecidedLocalUpdate(decide, onArmed, {
              ...applyOptions,
              idempotencyKey: applyOptions.idempotencyKey ?? createId(),
            }),
          settleNow: (opts) => publicSession.settleNow(opts),
          // A later record open must follow this writer's lease release.
          close: (opts) =>
            stopped
              ? publicSession.close(opts)
              : enqueueResult("close record session", () => publicSession.close(opts)),
        } satisfies RecordEditSession;
      return publicSession;
    }
  }

  async function checkGeneratedTextArchive(path: string): Promise<void> {
    const engine = await engineStore();
    const versionId = await activeVersionIdOf(engine);
    try {
      await engine.checkMove({ workspaceId, versionId, path, change: "movePage" });
    } catch (error) {
      throw (
        (error instanceof DaemonRefusalError && error.message === "live-page-owned"
          ? livePageRefusal(error, path, "archive")
          : null) ?? error
      );
    }
  }

  async function generatedTextArchiveMoved(input: {
    fromPath: string;
    toPath: string;
    expectedObjectId?: string;
  }): Promise<boolean> {
    const engine = await engineStore();
    const versionId = await activeVersionIdOf(engine);
    const read = (path: string) =>
      engine.readTextFile({ workspaceId, versionId, path: assertGeneratedMarkdownPath(path) });
    // The page's own object at this generation's path: the move committed,
    // whatever was saved at the old path since.
    if (input.expectedObjectId !== undefined)
      return (await read(input.toPath))?.objectId === input.expectedObjectId;
    const [source, destination] = await Promise.all([read(input.fromPath), read(input.toPath)]);
    return !source && !!destination;
  }

  async function resolveFileForPath(path: string) {
    // Drain capture work before resolving a newly saved file.
    await chain;
    const engine = await engineStore();
    await engine.flushCapture?.();
    const [file] = (await engine.resolveFiles({ workspaceId, targets: [{ path }] })).results;
    return file?.status === "found" ? file : null;
  }

  async function restoreFileToBeforeMomentInQueue(
    engine: CaptureVersionedTextStore,
    activeVersionId: string,
    policy: WorkspaceEnginePolicySnapshot,
    momentId: string,
    author: MomentWriteAuthor,
    restoreOptions: {
      expectedHeadMomentId?: string;
      aloneInFolder?: true;
      requestId?: string;
      correlationId?: string;
      hasOtherWindow?: () => boolean;
      pathCollisionGuard?: {
        afterMomentOrder: number;
        paths: readonly string[];
        ignoreMomentIds: ReadonlySet<string>;
      };
      pathClearSince?: {
        afterMomentOrder: number;
        allowedObjectId: string;
        expectedHeadMomentId?: string;
      };
    } = {},
  ): Promise<WorkspaceEngineRestoreResult> {
    refuseCallerOperationId(restoreOptions.requestId);
    refuseCallerOperationId(restoreOptions.correlationId);
    const moment = await engine.getMoment({ workspaceId, momentId });
    if (!moment) {
      const secrets = secretStoreFor();
      const secretMoment = await secrets.getSecretMoment({ workspaceId, momentId });
      if (!secretMoment) {
        throw new Error("This history moment is no longer available.");
      }
      if (restoreOptions.expectedHeadMomentId !== undefined)
        throw new RestoreHeadChangedError(secretMoment.path);
      if (secretMoment.versionId !== activeVersionId) {
        throw new Error(
          "This moment belongs to a different version. Switch to that version to restore it.",
        );
      }
      const secretPath = secretMoment.path;
      const secretCorrelationId = `restore-${createId()}`;
      const disk = await readDiskSecretState(rootPath, secretPath);
      if (disk.kind === "unreadable") {
        throw new Error(`Could not read the current ${secretPath} on disk.`);
      }
      if (disk.kind === "untracked-content") {
        throw new Error(`Only text files can be restored. ${secretPath} is no longer a text file.`);
      }
      if (disk.kind === "text") {
        await secrets.writeSecretFile({
          workspaceId,
          versionId: activeVersionId,
          path: secretPath,
          text: disk.text,
          metadata: {
            origin: "local-file",
            summary: "Saved latest edits",
            correlationId: secretCorrelationId,
          },
        });
      } else {
        await secrets.deleteSecretFile({
          workspaceId,
          versionId: activeVersionId,
          path: secretPath,
          metadata: {
            origin: "local-file",
            summary: "Saved latest edits",
            correlationId: secretCorrelationId,
          },
        });
      }
      const result = await secrets.restoreSecretFileToBeforeMoment({
        workspaceId,
        momentId,
        metadata: {
          origin: "restore",
          summary: `Restored ${pathBasename(secretPath)}`,
          correlationId: secretCorrelationId,
        },
      });
      const materialized = await secrets.materializeSecretFile({
        workspaceId,
        versionId: activeVersionId,
        path: secretPath,
      });
      const currentDisk = await readDiskTextState(rootPath, secretPath);
      const alreadyCurrent = materialized.present
        ? currentDisk.kind === "text" && currentDisk.text === materialized.text
        : currentDisk.kind === "absent";
      if (!alreadyCurrent) {
        await materialize(
          [
            materialized.present
              ? {
                  kind: "write",
                  path: secretPath,
                  text: materialized.text,
                  protected: true,
                }
              : { kind: "delete", path: secretPath, protected: true },
          ],
          policy,
        );
      }
      return {
        restored: result.restored,
        restoredMomentId: result.restoredMomentId,
        path: secretPath,
      };
    }
    if (!historyMomentPathsAdmitted(historyPathAdmission(policy), moment)) {
      throw new RestorePolicyRefusalError({ reason: "path-not-admitted" });
    }
    if (moment.versionId !== activeVersionId) {
      throw new Error(
        "This moment belongs to a different version. Switch to that version to restore it.",
      );
    }
    if (moment.operation === "rename") {
      throw new Error("A rename can't be restored directly.");
    }
    if (restoreOptions.requestId && !restoreOptions.correlationId) {
      const receipt = await findRestoreReceipt(engine, moment, restoreOptions.requestId);
      if (receipt) return receipt;
    }
    const path = moment.path;
    try {
      let expectedSha256: string | undefined;
      let expectedAbsent = false;
      if (restoreOptions.expectedHeadMomentId !== undefined) {
        const expected = await engine.getMoment({
          workspaceId,
          momentId: restoreOptions.expectedHeadMomentId,
        });
        if (!expected || expected.objectId !== moment.objectId) {
          throw new RestoreHeadChangedError(path);
        }
        const head = await engine.listMoments({
          workspaceId,
          versionId: activeVersionId,
          objectId: moment.objectId,
          limit: 1,
        });
        if (head.moments[0]?.id !== restoreOptions.expectedHeadMomentId)
          throw new RestoreHeadChangedError(path);
        let changed = expected;
        search: for (
          let beforeMomentOrder: number | null | undefined;
          expected.syncRecordOnly && beforeMomentOrder !== null;
        ) {
          const page = await engine.listMoments({
            workspaceId,
            versionId: activeVersionId,
            objectId: moment.objectId,
            limit: 100,
            ...(beforeMomentOrder !== undefined ? { beforeMomentOrder } : {}),
          });
          for (const row of page.moments) {
            const changes = !row.syncRecordOnly && !isCaptureRecoveryOrigin(row.metadata.origin);
            if (row.id === moment.id) {
              if (changes) changed = moment;
              break search;
            }
            if (changes) {
              changed = (await engine.getMoment({ workspaceId, momentId: row.id })) ?? expected;
              break search;
            }
          }
          beforeMomentOrder = page.nextBeforeMomentOrder;
        }
        expectedAbsent = changed.operation === "delete";
        if (!expectedAbsent)
          expectedSha256 =
            changed.payload.after.sha256 ??
            createHash("sha256").update(changed.payload.after.text).digest("hex");
        const live = liveYDocSessions.get(path);
        if (live) {
          throw new RestoreLocalChangesError(
            path,
            "Open for live editing. Close this file and try again.",
          );
        }
        let retainedDraft: boolean | undefined;
        try {
          retainedDraft = await options.hasRetainedLiveDraft?.(path, moment.objectId);
        } catch {
          throw new RestoreLocalChangesError(
            path,
            "Could not check saved drafts on this device. Try again.",
          );
        }
        if (detachedLockedDebts.has(path) || retainedDraft) {
          throw new RestoreLocalChangesError(path);
        }
        const disk = await readDiskTextState(rootPath, path);
        if (
          expectedAbsent
            ? disk.kind !== "absent"
            : (disk.kind !== "text" && disk.kind !== "binary") || disk.sha256 !== expectedSha256
        ) {
          throw new RestoreLocalChangesError(path);
        }
      }
      if (restoreOptions.hasOtherWindow?.()) {
        throw new RestoreOtherWindowError(path);
      }
      const correlationId =
        restoreOptions.correlationId ?? restoreOptions.requestId ?? `restore-${createId()}`;
      if (restoreOptions.expectedHeadMomentId === undefined) {
        const disk = await readDiskTextState(rootPath, path);
        if (disk.kind === "unreadable") {
          throw new Error(`Could not read the current ${path} on disk.`);
        }
        if (disk.kind === "untracked-content") {
          throw new Error(
            `Only tracked files can be restored. ${path} is no longer tracked by dohc.`,
          );
        }
        const saveMetadata: ActorNeutralWriteMetadata = {
          origin: "local-file",
          summary: "Saved latest edits",
          correlationId,
        };
        if (disk.kind === "text" || disk.kind === "binary") {
          await writeIfChanged(engine, activeVersionId, path, disk, saveMetadata);
        } else {
          try {
            await deleteIfTracked(engine, activeVersionId, path, saveMetadata, undefined, true);
          } catch (error) {
            const again = await readDiskTextState(rootPath, path);
            if (again.kind !== "text" && again.kind !== "binary") throw error;
            await writeIfChanged(engine, activeVersionId, path, again, saveMetadata);
          }
        }
      }
      const target = moment.payload.before;
      const metadata: ActorNeutralWriteMetadata = {
        origin: "restore",
        summary: batchRestoreSummary(correlationId, path),
        correlationId,
      };
      const current = await engine.readTextFile({
        workspaceId,
        versionId: activeVersionId,
        path,
      });
      if (restoreOptions.expectedHeadMomentId !== undefined) {
        const history = await engine.listMoments({
          workspaceId,
          versionId: activeVersionId,
          objectId: moment.objectId,
          limit: 1,
        });
        if (
          (expectedAbsent ? current !== null : current?.objectId !== moment.objectId) ||
          history.moments[0]?.id !== restoreOptions.expectedHeadMomentId
        ) {
          throw new RestoreHeadChangedError(path);
        }
      }
      if (
        restoreOptions.pathCollisionGuard &&
        (await hasPathCollisionAfter(
          engine,
          activeVersionId,
          moment.objectId,
          restoreOptions.pathCollisionGuard.paths,
          restoreOptions.pathCollisionGuard.afterMomentOrder,
          restoreOptions.pathCollisionGuard.ignoreMomentIds,
          restoreOptions.correlationId,
        ))
      ) {
        throw new RestorePathCollisionError(path);
      }
      const pathClearFields = restoreOptions.pathClearSince
        ? {
            expectedPathClearSinceOrder: restoreOptions.pathClearSince.afterMomentOrder,
            expectedPathClearObjectId: restoreOptions.pathClearSince.allowedObjectId,
            ...(restoreOptions.pathClearSince.expectedHeadMomentId !== undefined
              ? {
                  expectedPathClearHeadMomentId: restoreOptions.pathClearSince.expectedHeadMomentId,
                }
              : {}),
          }
        : {};
      const beforeSend = restoreOptions.hasOtherWindow
        ? () => {
            if (restoreOptions.hasOtherWindow?.()) {
              throw new RestoreOtherWindowError(path);
            }
          }
        : undefined;
      if (target) {
        if (
          current &&
          (target.contentKind === "binary" || current.contentKind === "binary"
            ? current.sha256 !== undefined && current.sha256 === target.sha256
            : current.text === target.text)
        ) {
          return { restored: "text" as const, restoredMomentId: momentId, path };
        }
        const result =
          target.contentKind === "binary"
            ? await (async () => {
                const bytes = await engine.readBinaryBlob({
                  workspaceId,
                  sha256: target.sha256 ?? "",
                });
                if (!bytes) {
                  throw new Error(`Binary content for ${path} is no longer available.`);
                }
                if (restoreOptions.hasOtherWindow?.()) {
                  throw new RestoreOtherWindowError(path);
                }
                return engine.writeBinaryFile({
                  ...(restoreOptions.requestId ? { requestId: restoreOptions.requestId } : {}),
                  workspaceId,
                  versionId: activeVersionId,
                  path,
                  bytes,
                  ...(expectedSha256 ? { expectedSha256 } : {}),
                  ...(expectedAbsent ? { createOnly: true } : {}),
                  ...pathClearFields,
                  metadata,
                  author,
                  ...(beforeSend ? { beforeSend } : {}),
                });
              })()
            : await (async () => {
                if (restoreOptions.hasOtherWindow?.()) {
                  throw new RestoreOtherWindowError(path);
                }
                return engine.writeTextFile({
                  ...(restoreOptions.requestId ? { requestId: restoreOptions.requestId } : {}),
                  workspaceId,
                  versionId: activeVersionId,
                  path,
                  text: target.text,
                  publish: true,
                  restoreBeforeMomentId: momentId,
                  ...(expectedSha256 ? { expectedSha256 } : {}),
                  ...(expectedAbsent ? { createOnly: true } : {}),
                  ...pathClearFields,
                  metadata,
                  author,
                  ...(beforeSend ? { beforeSend } : {}),
                });
              })();
        requirePublishedWrite(path, result);
        return {
          restored: "text" as const,
          restoredMomentId: result.moment.id,
          path,
        };
      }
      if (!current) {
        return { restored: "deleted" as const, restoredMomentId: momentId, path };
      }
      if (restoreOptions.aloneInFolder) {
        const siblings = await folderEntriesOrNone(join(rootPath, dirname(path)));
        if (siblings.some((name) => name !== basename(path)))
          throw new RestoreFolderInUseError(path);
      }
      if (restoreOptions.hasOtherWindow?.()) {
        throw new RestoreOtherWindowError(path);
      }
      const result = await engine.deleteTextFile({
        ...(restoreOptions.requestId ? { requestId: restoreOptions.requestId } : {}),
        workspaceId,
        versionId: activeVersionId,
        path,
        ...(expectedSha256
          ? { expectedSha256, expectedObjectId: moment.objectId, ...pathClearFields }
          : {}),
        metadata,
        author,
        ...(beforeSend ? { beforeSend } : {}),
      });
      if (!expectedSha256) await materialize([{ kind: "delete", path }], policy);
      return {
        restored: "deleted" as const,
        restoredMomentId: result.moment.id,
        path,
      };
    } catch (error) {
      if (error instanceof DaemonRefusalError && error.message === "restore-path-collision") {
        throw new RestorePathCollisionError(path);
      }
      if (error instanceof DaemonRefusalError && error.message === "restore-head-changed") {
        throw new RestoreHeadChangedError(path);
      }
      if (restoreOptions.expectedHeadMomentId !== undefined) {
        if (
          error instanceof AuthoredTextChangedError ||
          (error instanceof VersionedTextStoreError &&
            ["write-precondition-failed", "target-path-exists"].includes(error.code))
        )
          throw new RestoreLocalChangesError(path);
        const code =
          error instanceof DaemonRefusalError
            ? error.message
            : error instanceof VersionedTextStoreError
              ? error.code
              : undefined;
        if (code === "symlink-target")
          throw new RestoreLocalChangesError(
            path,
            "dohc could not remove this file because its path contains a link. Check the file's path.",
          );
        if (code === "recovery-unavailable")
          throw new RestoreLocalChangesError(
            path,
            "dohc could not remove this file. Check folder access, then try again.",
          );
        if (code === "file-locked")
          throw new RestoreLocalChangesError(
            path,
            "dohc could not remove this file. It may be open in another app.",
          );
        if (code?.startsWith("materialize-"))
          throw new RestoreLocalChangesError(path, "dohc could not remove this file.");
      }
      if (
        error instanceof DaemonRefusalError &&
        error.message === "synced-deletion-revival-refused"
      ) {
        throw new SyncedDeletionRevivalError(path, { cause: error }, true);
      }
      throw liveDocumentMutationRefusal(error, path, "restore") ?? error;
    }
  }

  type InternalAgentRunPlanItem = AgentRunUndoPlanItem & {
    headMomentId: string;
    preRestoreHeadMomentId: string;
    earliestMomentOrder: number;
    paths: string[];
    scanTopMomentOrder: number;
    pendingRestore: { momentId: string; requestId: string } | null;
  };
  const AGENT_RUN_SCAN_PAGE_LIMIT = 200;
  const PATH_COLLISION_GUARD_MAX_PAGES = 50;
  const OBJECT_INTERVAL_MAX_PAGES = 50;

  function batchRestoreSummary(correlationId: string, path: string): string {
    if (correlationId.startsWith(AGENT_RUN_UNDO_CORRELATION_PREFIX)) return "Undid agent run";
    if (correlationId.startsWith(REVERSE_AGENT_RUN_UNDO_CORRELATION_PREFIX)) return "Undid restore";
    return `Restored ${path}`;
  }

  function agentRunUndoCorrelationId(
    activeVersionId: string,
    agentRunId: string,
    kind: AgentRunUndoKind = "agent-run",
  ): string {
    const digest = createHash("sha256")
      .update(
        JSON.stringify(
          kind === "restore-batch"
            ? [workspaceId, activeVersionId, "reverse", agentRunId]
            : [workspaceId, activeVersionId, agentRunId],
        ),
      )
      .digest("hex")
      .slice(0, 32);
    const prefix =
      kind === "restore-batch"
        ? REVERSE_AGENT_RUN_UNDO_CORRELATION_PREFIX
        : AGENT_RUN_UNDO_CORRELATION_PREFIX;
    return `${prefix}${digest}`;
  }

  async function hasPathCollisionAfter(
    engine: CaptureVersionedTextStore,
    activeVersionId: string,
    objectId: string,
    paths: readonly string[],
    afterMomentOrder: number,
    ignoreMomentIds: ReadonlySet<string>,
    batchCorrelationId?: string,
  ): Promise<boolean> {
    await engine.flushCapture?.();
    const targetKeys = new Set(paths.map(pathCollisionKey));
    let beforeMomentOrder: number | undefined;
    for (let pageIndex = 0; pageIndex < PATH_COLLISION_GUARD_MAX_PAGES; pageIndex += 1) {
      const page = await engine.listMoments({
        workspaceId,
        versionId: activeVersionId,
        limit: AGENT_RUN_SCAN_PAGE_LIMIT,
        ...(beforeMomentOrder !== undefined ? { beforeMomentOrder } : {}),
      });
      let reachedWatermark = false;
      for (const row of page.moments) {
        if (row.versionId !== activeVersionId) continue;
        if (row.momentOrder <= afterMomentOrder) {
          reachedWatermark = true;
          break;
        }
        if (row.syncRecordOnly || isCaptureRecoveryOrigin(row.metadata.origin)) continue;
        if (ignoreMomentIds.has(row.id)) continue;
        if (
          batchCorrelationId !== undefined &&
          row.metadata.origin === "restore" &&
          row.metadata.correlationId === batchCorrelationId
        ) {
          continue;
        }
        if (row.objectId !== objectId && targetKeys.has(pathCollisionKey(row.path))) {
          return true;
        }
      }
      if (reachedWatermark || page.nextBeforeMomentOrder === null) return false;
      beforeMomentOrder = page.nextBeforeMomentOrder;
    }
    return true;
  }

  function committedReplayAuthor(
    authors: readonly MomentAuthor[] | undefined,
    fallback: MomentWriteAuthor,
  ): MomentWriteAuthor {
    const first = authors?.[0];
    if (!first) return fallback;
    if (first.kind === "human") {
      return { kind: "human", humanId: first.humanId };
    }
    if (first.kind === "agent" && first.onBehalfOf !== undefined) {
      return { ...first, onBehalfOf: first.onBehalfOf };
    }
    if (first.kind === "automation") {
      return first;
    }
    return fallback;
  }

  async function replayPendingRestoreInQueue(
    engine: CaptureVersionedTextStore,
    activeVersionId: string,
    policy: WorkspaceEnginePolicySnapshot,
    earliestMomentId: string,
    latestMomentId: string,
    author: MomentWriteAuthor,
    replayOptions: {
      committedMomentId: string;
      requestId: string;
      correlationId: string;
      hasOtherWindow?: () => boolean;
      pathCollisionGuard: {
        afterMomentOrder: number;
        paths: readonly string[];
        ignoreMomentIds: ReadonlySet<string>;
      };
      pathClearSince: {
        afterMomentOrder: number;
        allowedObjectId: string;
        expectedHeadMomentId?: string;
      };
    },
  ): Promise<WorkspaceEngineRestoreResult> {
    const [earliest, latest, committed] = await Promise.all([
      engine.getMoment({ workspaceId, momentId: earliestMomentId }),
      engine.getMoment({ workspaceId, momentId: latestMomentId }),
      engine.getMoment({ workspaceId, momentId: replayOptions.committedMomentId }),
    ]);
    if (
      !earliest ||
      !latest ||
      !committed ||
      earliest.versionId !== activeVersionId ||
      latest.versionId !== activeVersionId ||
      committed.versionId !== activeVersionId
    ) {
      throw new Error("This history moment is no longer available.");
    }
    const path = earliest.path;
    const admitted = historyPathAdmission(policy);
    if (
      !historyMomentPathsAdmitted(admitted, earliest) ||
      !historyMomentPathsAdmitted(admitted, latest)
    ) {
      throw new RestorePolicyRefusalError({ reason: "path-not-admitted" });
    }
    const alreadyPublished = await engine.publicationApplied({
      workspaceId,
      requestId: replayOptions.requestId,
      momentId: replayOptions.committedMomentId,
    });
    if (alreadyPublished) {
      return {
        restored: earliest.payload.before === null ? "deleted" : "text",
        restoredMomentId: replayOptions.committedMomentId,
        path,
      };
    }
    if (replayOptions.hasOtherWindow?.()) {
      throw new RestoreOtherWindowError(path);
    }
    const head = await engine.listMoments({
      workspaceId,
      versionId: activeVersionId,
      objectId: committed.objectId,
      limit: 1,
    });
    if (head.moments[0]?.id !== replayOptions.committedMomentId) {
      throw new RestoreHeadChangedError(path);
    }
    if (liveYDocSessions.has(path)) {
      throw new RestoreLocalChangesError(
        path,
        "Open for live editing. Close this file and try again.",
      );
    }
    let retainedDraft: boolean | undefined;
    try {
      retainedDraft = await options.hasRetainedLiveDraft?.(path, earliest.objectId);
    } catch {
      throw new RestoreLocalChangesError(
        path,
        "Could not check saved drafts on this device. Try again.",
      );
    }
    if (detachedLockedDebts.has(path) || retainedDraft) {
      throw new RestoreLocalChangesError(path);
    }
    if (
      await hasPathCollisionAfter(
        engine,
        activeVersionId,
        earliest.objectId,
        replayOptions.pathCollisionGuard.paths,
        replayOptions.pathCollisionGuard.afterMomentOrder,
        replayOptions.pathCollisionGuard.ignoreMomentIds,
        replayOptions.correlationId,
      )
    ) {
      throw new RestorePathCollisionError(path);
    }
    if (replayOptions.hasOtherWindow?.()) {
      throw new RestoreOtherWindowError(path);
    }
    const expectedAbsent = latest.operation === "delete";
    const expectedSha256 = expectedAbsent
      ? undefined
      : (latest.payload.after.sha256 ??
        createHash("sha256").update(latest.payload.after.text).digest("hex"));
    const metadata: ActorNeutralWriteMetadata = {
      origin: "restore",
      summary: batchRestoreSummary(replayOptions.correlationId, path),
      correlationId: replayOptions.correlationId,
    };
    const pathClearFields = {
      expectedPathClearSinceOrder: replayOptions.pathClearSince.afterMomentOrder,
      expectedPathClearObjectId: replayOptions.pathClearSince.allowedObjectId,
      ...(replayOptions.pathClearSince.expectedHeadMomentId !== undefined
        ? { expectedPathClearHeadMomentId: replayOptions.pathClearSince.expectedHeadMomentId }
        : {}),
    };
    const beforeSend = replayOptions.hasOtherWindow
      ? () => {
          if (replayOptions.hasOtherWindow?.()) {
            throw new RestoreOtherWindowError(path);
          }
        }
      : undefined;
    const target = earliest.payload.before;
    const replayAuthor = committedReplayAuthor(committed.authors, author);
    try {
      if (target) {
        const result =
          target.contentKind === "binary"
            ? await (async () => {
                const bytes = await engine.readBinaryBlob({
                  workspaceId,
                  sha256: target.sha256 ?? "",
                });
                if (!bytes) {
                  throw new Error(`Binary content for ${path} is no longer available.`);
                }
                if (replayOptions.hasOtherWindow?.()) {
                  throw new RestoreOtherWindowError(path);
                }
                return engine.writeBinaryFile({
                  requestId: replayOptions.requestId,
                  workspaceId,
                  versionId: activeVersionId,
                  path,
                  bytes,
                  ...(expectedSha256 ? { expectedSha256 } : {}),
                  ...(expectedAbsent ? { createOnly: true } : {}),
                  ...pathClearFields,
                  metadata,
                  author: replayAuthor,
                  ...(beforeSend ? { beforeSend } : {}),
                });
              })()
            : await (async () => {
                if (replayOptions.hasOtherWindow?.()) {
                  throw new RestoreOtherWindowError(path);
                }
                return engine.writeTextFile({
                  requestId: replayOptions.requestId,
                  workspaceId,
                  versionId: activeVersionId,
                  path,
                  text: target.text,
                  publish: true,
                  restoreBeforeMomentId: earliestMomentId,
                  ...(expectedSha256 ? { expectedSha256 } : {}),
                  ...(expectedAbsent ? { createOnly: true } : {}),
                  ...pathClearFields,
                  metadata,
                  author: replayAuthor,
                  ...(beforeSend ? { beforeSend } : {}),
                });
              })();
        requirePublishedWrite(path, result);
        return {
          restored: "text" as const,
          restoredMomentId: result.moment.id,
          path,
        };
      }
      if (replayOptions.hasOtherWindow?.()) {
        throw new RestoreOtherWindowError(path);
      }
      const result = await engine.deleteTextFile({
        requestId: replayOptions.requestId,
        workspaceId,
        versionId: activeVersionId,
        path,
        ...(expectedSha256
          ? { expectedSha256, expectedObjectId: earliest.objectId, ...pathClearFields }
          : {}),
        metadata,
        author: replayAuthor,
        ...(beforeSend ? { beforeSend } : {}),
      });
      return {
        restored: "deleted" as const,
        restoredMomentId: result.moment.id,
        path,
      };
    } catch (error) {
      if (error instanceof DaemonRefusalError && error.message === "restore-path-collision") {
        throw new RestorePathCollisionError(path);
      }
      if (error instanceof DaemonRefusalError && error.message === "restore-head-changed") {
        throw new RestoreHeadChangedError(path);
      }
      if (
        error instanceof AuthoredTextChangedError ||
        (error instanceof VersionedTextStoreError &&
          ["write-precondition-failed", "target-path-exists"].includes(error.code))
      ) {
        throw new RestoreLocalChangesError(path);
      }
      throw liveDocumentMutationRefusal(error, path, "restore") ?? error;
    }
  }

  function matchingAgentRunAuthor(
    authors: readonly MomentAuthor[] | undefined,
    agentRunId: string,
  ): Extract<MomentAuthor, { kind: "agent" }> | undefined {
    return authors?.find(
      (author): author is Extract<MomentAuthor, { kind: "agent" }> =>
        author.kind === "agent" && author.agentRunId === agentRunId,
    );
  }

  function computeAgentRunPlanToken(
    activeVersionId: string,
    agentRunId: string,
    restorable: readonly Pick<
      AgentRunUndoPlanItem,
      "objectId" | "path" | "earliestMomentId" | "latestMomentId" | "action"
    >[],
    kind: AgentRunUndoKind = "agent-run",
  ): string {
    return createHash("sha256")
      .update(
        JSON.stringify({
          v: kind === "restore-batch" ? 2 : 1,
          workspaceId,
          activeVersionId,
          agentRunId,
          targets: restorable.map(
            ({ objectId, path, earliestMomentId, latestMomentId, action }) => [
              objectId,
              path,
              earliestMomentId,
              latestMomentId,
              action,
            ],
          ),
        }),
      )
      .digest("hex");
  }

  async function inspectAgentRunInQueue(
    engine: CaptureVersionedTextStore,
    activeVersionId: string,
    policy: WorkspaceEnginePolicySnapshot,
    agentRunId: string,
    inspectOptions: {
      kind?: AgentRunUndoKind;
      hasOtherWindow?: () => boolean;
      reviewPaths?: readonly string[];
      isClosableLiveSession?: (path: string) => boolean;
      resolveAgentName?: (author: Extract<MomentAuthor, { kind: "agent" }>) => string;
    } = {},
  ): Promise<{
    agentName: string | null;
    planToken: string;
    truncated: boolean;
    scannedChanges: number;
    restorable: InternalAgentRunPlanItem[];
    skipped: AgentRunUndoSkippedItem[];
  }> {
    const kind: AgentRunUndoKind = inspectOptions.kind ?? "agent-run";
    const isRestoreBatch = kind === "restore-batch";
    const afterLabel = isRestoreBatch ? "this undo" : "this agent run";
    if (isRestoreBatch && !isReversibleRestoreBatchCorrelationId(agentRunId)) {
      return {
        agentName: null,
        planToken: computeAgentRunPlanToken(activeVersionId, agentRunId, [], kind),
        truncated: false,
        scannedChanges: 0,
        restorable: [],
        skipped: [],
      };
    }
    await engine.flushCapture?.();
    const admitted = historyPathAdmission(policy);
    const reviewPaths = new Set(inspectOptions.reviewPaths ?? []);
    const batchCorrelationId = agentRunUndoCorrelationId(activeVersionId, agentRunId, kind);
    const touched = new Map<
      string,
      {
        objectId: string;
        latestMomentId: string;
        earliestMomentId: string;
        earliestMomentOrder: number;
        momentCount: number;
        latestPath: string;
        paths: Set<string>;
      }
    >();
    const pathActivity = new Map<string, Map<string, number>>();
    const collectionMarkerDirs = new Set<string>();
    let agentAuthor: Extract<MomentAuthor, { kind: "agent" }> | undefined;
    let beforeMomentOrder: number | undefined;
    let truncated = false;
    let scanTopMomentOrder = -1;
    let scannedChanges = 0;
    for (let pageIndex = 0; pageIndex < AGENT_RUN_SCAN_MAX_PAGES; pageIndex += 1) {
      const page = await engine.listMoments({
        workspaceId,
        versionId: activeVersionId,
        limit: AGENT_RUN_SCAN_PAGE_LIMIT,
        ...(beforeMomentOrder !== undefined ? { beforeMomentOrder } : {}),
      });
      for (const moment of page.moments) {
        if (moment.versionId !== activeVersionId) continue;
        if (moment.momentOrder > scanTopMomentOrder) {
          scanTopMomentOrder = moment.momentOrder;
        }
        if (moment.syncRecordOnly || isCaptureRecoveryOrigin(moment.metadata.origin)) continue;
        scannedChanges += 1;
        const ownBatchRestore =
          moment.metadata.origin === "restore" &&
          moment.metadata.correlationId === batchCorrelationId;
        if (!ownBatchRestore) {
          const pathKey = pathCollisionKey(moment.path);
          let ownersAtPath = pathActivity.get(pathKey);
          if (!ownersAtPath) {
            ownersAtPath = new Map();
            pathActivity.set(pathKey, ownersAtPath);
          }
          const prevMax = ownersAtPath.get(moment.objectId);
          if (prevMax === undefined || moment.momentOrder > prevMax) {
            ownersAtPath.set(moment.objectId, moment.momentOrder);
          }
        }
        const fileName = basename(moment.path).toLowerCase();
        if (fileName === "collection.yaml" || fileName === "dataset.json") {
          collectionMarkerDirs.add(dirname(moment.path).replaceAll("\\", "/"));
        }
        if (isRestoreBatch) {
          if (
            moment.metadata.origin === "restore" &&
            moment.metadata.correlationId === agentRunId &&
            !touched.has(moment.objectId)
          ) {
            touched.set(moment.objectId, {
              objectId: moment.objectId,
              latestMomentId: moment.id,
              earliestMomentId: moment.id,
              earliestMomentOrder: moment.momentOrder,
              momentCount: 1,
              latestPath: moment.path,
              paths: new Set([moment.path]),
            });
          }
          continue;
        }
        if (moment.metadata.origin === "restore") continue;
        const match = matchingAgentRunAuthor(moment.authors, agentRunId);
        if (!match) continue;
        agentAuthor ??= match;
        const existing = touched.get(moment.objectId);
        if (!existing) {
          touched.set(moment.objectId, {
            objectId: moment.objectId,
            latestMomentId: moment.id,
            earliestMomentId: moment.id,
            earliestMomentOrder: moment.momentOrder,
            momentCount: 1,
            latestPath: moment.path,
            paths: new Set([moment.path]),
          });
        } else {
          existing.earliestMomentId = moment.id;
          existing.earliestMomentOrder = Math.min(existing.earliestMomentOrder, moment.momentOrder);
          existing.momentCount += 1;
          existing.paths.add(moment.path);
        }
      }
      if (page.nextBeforeMomentOrder === null) break;
      if (pageIndex + 1 === AGENT_RUN_SCAN_MAX_PAGES) {
        truncated = true;
        break;
      }
      beforeMomentOrder = page.nextBeforeMomentOrder;
    }

    const collectionFolderCache = new Map<string, boolean>();
    const isCollectionFolder = async (folder: string): Promise<boolean> => {
      const normalized = folder.replaceAll("\\", "/");
      const cached = collectionFolderCache.get(normalized);
      if (cached !== undefined) return cached;
      if (collectionMarkerDirs.has(normalized)) {
        collectionFolderCache.set(normalized, true);
        return true;
      }
      const markers =
        normalized === "." || normalized === ""
          ? ["collection.yaml", "dataset.json"]
          : [`${normalized}/collection.yaml`, `${normalized}/dataset.json`];
      for (const marker of markers) {
        const [inEngine, onDisk] = await Promise.all([
          engine.readTextFile({ workspaceId, versionId: activeVersionId, path: marker }),
          readDiskTextState(rootPath, marker),
        ]);
        if (inEngine !== null || onDisk.kind !== "absent") {
          collectionFolderCache.set(normalized, true);
          return true;
        }
      }
      collectionFolderCache.set(normalized, false);
      return false;
    };
    const isCollectionPath = async (candidatePath: string): Promise<boolean> => {
      const fileName = basename(candidatePath).toLowerCase();
      if (
        fileName === "collection.yaml" ||
        fileName === "dataset.json" ||
        fileName === "automations.yaml"
      ) {
        return true;
      }
      let dir = dirname(candidatePath).replaceAll("\\", "/");
      for (;;) {
        if (await isCollectionFolder(dir)) return true;
        if (dir === "." || dir === "/" || dir === "") return false;
        const parent = dirname(dir).replaceAll("\\", "/");
        if (parent === dir) return false;
        dir = parent;
      }
    };

    const agentName = agentAuthor
      ? (inspectOptions.resolveAgentName?.(agentAuthor) ?? agentAuthor.agentName ?? null)
      : null;

    const pathOwners = new Map<string, Set<string>>();
    for (const entry of touched.values()) {
      for (const path of entry.paths) {
        const key = pathCollisionKey(path);
        let owners = pathOwners.get(key);
        if (!owners) {
          owners = new Set();
          pathOwners.set(key, owners);
        }
        owners.add(entry.objectId);
      }
    }
    const collidedObjectIds = new Set<string>();
    for (const owners of pathOwners.values()) {
      if (owners.size > 1) {
        for (const objectId of owners) collidedObjectIds.add(objectId);
      }
    }

    const restorable: InternalAgentRunPlanItem[] = [];
    const skipped: AgentRunUndoSkippedItem[] = [];
    const skippedPaths = new Set<string>();
    const pushSkipped = (
      path: string,
      reason: AgentRunUndoSkippedItem["reason"],
      detail: string,
    ) => {
      if (skippedPaths.has(path)) return;
      skippedPaths.add(path);
      skipped.push({ path, reason, detail });
    };

    for (const entry of touched.values()) {
      const path = entry.latestPath;
      let belongsToCollection = false;
      for (const candidatePath of entry.paths) {
        if (await isCollectionPath(candidatePath)) {
          belongsToCollection = true;
          break;
        }
      }
      if (belongsToCollection) {
        pushSkipped(
          path,
          "collection",
          "Part of a Collection. Collections keep their own History and are not changed here.",
        );
        continue;
      }

      let hasPathCollision = collidedObjectIds.has(entry.objectId);
      if (!hasPathCollision) {
        for (const candidatePath of entry.paths) {
          const owners = pathActivity.get(pathCollisionKey(candidatePath));
          if (!owners) continue;
          for (const [otherObjectId, maxOrder] of owners.entries()) {
            if (otherObjectId !== entry.objectId && maxOrder >= entry.earliestMomentOrder) {
              hasPathCollision = true;
              break;
            }
          }
          if (hasPathCollision) break;
        }
      }
      if (hasPathCollision) {
        pushSkipped(
          path,
          "path-collision",
          `Another file used this path during or after ${afterLabel}. Review it in History instead.`,
        );
        continue;
      }

      let headMomentId: string | undefined;
      let preRestoreHeadMomentId: string | undefined;
      let seenLatest = false;
      let seenEarliest = false;
      let verifiedBeforeEarliest = isRestoreBatch || !truncated;
      let pendingRestore: { momentId: string; requestId: string } | null = null;
      let skipItem: { reason: AgentRunUndoSkippedItem["reason"]; detail: string } | null = null;
      let beforeMomentOrder: number | undefined;
      walk: for (let pageIndex = 0; pageIndex < OBJECT_INTERVAL_MAX_PAGES; pageIndex += 1) {
        const page = await engine.listMoments({
          workspaceId,
          versionId: activeVersionId,
          objectId: entry.objectId,
          limit: 100,
          ...(beforeMomentOrder !== undefined ? { beforeMomentOrder } : {}),
        });
        if (pageIndex === 0) headMomentId = page.moments[0]?.id;
        for (const row of page.moments) {
          const ignored = row.syncRecordOnly || isCaptureRecoveryOrigin(row.metadata.origin);
          if (seenEarliest) {
            if (ignored) continue;
            if (
              row.metadata.origin !== "restore" &&
              matchingAgentRunAuthor(row.authors, agentRunId)
            ) {
              skipItem = {
                reason: "later-edits",
                detail:
                  "Earlier changes from this agent run are beyond the scanned History window. Restore this file individually from History.",
              };
            } else {
              verifiedBeforeEarliest = true;
            }
            break walk;
          }
          if (!seenLatest) {
            if (row.id === entry.latestMomentId) {
              seenLatest = true;
            } else if (!ignored) {
              if (
                pendingRestore === null &&
                row.metadata.origin === "restore" &&
                row.metadata.correlationId === batchCorrelationId
              ) {
                const retryRequestId = restoreRequestId(batchCorrelationId, entry.earliestMomentId);
                const applied = await engine.publicationApplied({
                  workspaceId,
                  requestId: retryRequestId,
                  momentId: row.id,
                });
                if (applied) {
                  skipItem = {
                    reason: "unchanged",
                    detail: "Already undone by an earlier attempt.",
                  };
                  break walk;
                }
                pendingRestore = { momentId: row.id, requestId: retryRequestId };
                preRestoreHeadMomentId = undefined;
                continue;
              }
              skipItem =
                row.operation === "rename"
                  ? {
                      reason: "renamed",
                      detail: `Renamed after ${afterLabel}. Restore it from its file history instead.`,
                    }
                  : !isRestoreBatch &&
                      row.metadata.origin === "restore" &&
                      row.metadata.correlationId?.startsWith(
                        REVERSE_AGENT_RUN_UNDO_CORRELATION_PREFIX,
                      )
                    ? {
                        reason: "later-edits",
                        detail:
                          "Already undone and restored again. Undo the latest restore pass in History instead.",
                      }
                    : { reason: "later-edits", detail: `Changed again after ${afterLabel}.` };
              break walk;
            }
          }
          if (preRestoreHeadMomentId === undefined) {
            preRestoreHeadMomentId = row.id;
          }
          if (seenLatest) {
            if (isRestoreBatch) {
              seenEarliest = true;
              break walk;
            }
            if (row.operation === "rename" || row.path !== path) {
              skipItem = {
                reason: "renamed",
                detail: "Renamed during this agent run. Restore it from its file history instead.",
              };
              break walk;
            }
            if (!ignored) {
              if (row.metadata.origin === "restore") {
                skipItem = {
                  reason: "later-edits",
                  detail: "Another edit occurred on this file during this agent run.",
                };
                break walk;
              }
              if (
                (row.authors?.length ?? 0) > 1 &&
                matchingAgentRunAuthor(row.authors, agentRunId)
              ) {
                skipItem = {
                  reason: "later-edits",
                  detail: "Shared with another author during this agent run.",
                };
                break walk;
              }
              if (row.authors?.length !== 1 || !matchingAgentRunAuthor(row.authors, agentRunId)) {
                skipItem = {
                  reason: "later-edits",
                  detail: "Another edit occurred on this file during this agent run.",
                };
                break walk;
              }
            }
            if (row.id === entry.earliestMomentId) {
              seenEarliest = true;
              if (!truncated) break walk;
            }
          }
        }
        if (page.nextBeforeMomentOrder === null) {
          if (seenEarliest) verifiedBeforeEarliest = true;
          break;
        }
        beforeMomentOrder = page.nextBeforeMomentOrder;
      }

      if (skipItem) {
        pushSkipped(path, skipItem.reason, skipItem.detail);
        continue;
      }
      if (
        !headMomentId ||
        !preRestoreHeadMomentId ||
        !seenLatest ||
        !seenEarliest ||
        !verifiedBeforeEarliest
      ) {
        pushSkipped(
          path,
          "later-edits",
          isRestoreBatch
            ? "History for this file changed before the undo could be verified."
            : "History for this file changed before the run could be verified.",
        );
        continue;
      }

      const [earliest, latest] = await Promise.all([
        engine.getMoment({ workspaceId, momentId: entry.earliestMomentId }),
        engine.getMoment({ workspaceId, momentId: entry.latestMomentId }),
      ]);
      if (
        !earliest ||
        !latest ||
        earliest.versionId !== activeVersionId ||
        latest.versionId !== activeVersionId
      ) {
        pushSkipped(
          path,
          "later-edits",
          "History for this file is no longer available on this version.",
        );
        continue;
      }
      if (
        !historyMomentPathsAdmitted(admitted, earliest) ||
        !historyMomentPathsAdmitted(admitted, latest)
      ) {
        const isSecret =
          resolveEffectivePolicy({
            path,
            filesPolicy: policy.filesPolicy,
            visibilityPolicy: policy.visibilityPolicy,
          }).floor === "secret";
        pushSkipped(
          path,
          isSecret ? "protected" : "untracked",
          isSecret
            ? "Protected file. Restore protected files individually from History."
            : "No longer tracked by workspace rules.",
        );
        continue;
      }

      if (inspectOptions.hasOtherWindow?.()) {
        pushSkipped(
          path,
          "other-window",
          "Open in another window. Close that window and try again.",
        );
        continue;
      }

      const current = await engine.readTextFile({
        workspaceId,
        versionId: activeVersionId,
        path,
      });
      const expectedAbsent = latest.operation === "delete";
      if (
        pendingRestore === null &&
        expectedAbsent &&
        earliest.payload.before?.contentKind === "binary" &&
        current !== null &&
        current.objectId !== entry.objectId
      ) {
        const recreated = await engine.listMoments({
          workspaceId,
          versionId: activeVersionId,
          objectId: current.objectId,
          limit: 2,
        });
        const sole = recreated.moments.length === 1 ? recreated.moments[0] : undefined;
        if (
          sole &&
          sole.metadata.origin === "restore" &&
          sole.metadata.correlationId === batchCorrelationId
        ) {
          const retryRequestId = restoreRequestId(batchCorrelationId, entry.earliestMomentId);
          const applied = await engine.publicationApplied({
            workspaceId,
            requestId: retryRequestId,
            momentId: sole.id,
          });
          if (applied) {
            pushSkipped(path, "unchanged", "Already undone by an earlier attempt.");
            continue;
          }
          pendingRestore = { momentId: sole.id, requestId: retryRequestId };
          headMomentId = sole.id;
        }
      }
      if (pendingRestore !== null) {
        const before = earliest.payload.before;
        const currentOk =
          before === null
            ? current === null || current.objectId === entry.objectId
            : current !== null &&
              (before.contentKind === "binary" || current.objectId === entry.objectId);
        if (!currentOk) {
          pushSkipped(path, "later-edits", `Changed ${afterLabel}.`);
          continue;
        }
      } else if (
        expectedAbsent ? current !== null : current === null || current.objectId !== entry.objectId
      ) {
        if (current !== null && current.objectId !== entry.objectId) {
          pushSkipped(path, "path-collision", "A different file now exists at this path.");
        } else {
          pushSkipped(path, "later-edits", `Changed ${afterLabel}.`);
        }
        continue;
      }

      const liveSession = liveYDocSessions.get(path);
      if (liveSession && !(inspectOptions.isClosableLiveSession?.(path) && liveSession.isClean())) {
        pushSkipped(path, "live-editing", "Open for live editing. Close this file and try again.");
        continue;
      }
      if (reviewPaths.has(path)) {
        pushSkipped(
          path,
          "local-changes",
          "Has unsaved edits in this window. Save or close it first.",
        );
        continue;
      }
      let retainedDraft: boolean | undefined;
      try {
        retainedDraft = await options.hasRetainedLiveDraft?.(path, entry.objectId);
      } catch {
        pushSkipped(
          path,
          "local-changes",
          "Could not check saved drafts on this device. Try again.",
        );
        continue;
      }
      if (detachedLockedDebts.has(path) || retainedDraft) {
        pushSkipped(path, "local-changes", "Has an unsaved draft on this device.");
        continue;
      }

      const expectedSha256 = expectedAbsent
        ? undefined
        : (latest.payload.after.sha256 ??
          createHash("sha256").update(latest.payload.after.text).digest("hex"));
      const disk = await readDiskTextState(rootPath, path);
      const diskMatchesPreRestore = expectedAbsent
        ? disk.kind === "absent"
        : (disk.kind === "text" || disk.kind === "binary") && disk.sha256 === expectedSha256;
      if (pendingRestore !== null) {
        const before = earliest.payload.before;
        const beforeSha256 =
          before === null
            ? undefined
            : (before.sha256 ?? createHash("sha256").update(before.text).digest("hex"));
        const diskMatchesRestored =
          before === null
            ? disk.kind === "absent"
            : (disk.kind === "text" || disk.kind === "binary") && disk.sha256 === beforeSha256;
        if (!diskMatchesPreRestore && !diskMatchesRestored) {
          pushSkipped(path, "local-changes", `Changed on disk since ${afterLabel}.`);
          continue;
        }
      } else if (!diskMatchesPreRestore) {
        pushSkipped(path, "local-changes", `Changed on disk since ${afterLabel}.`);
        continue;
      }

      if (pendingRestore === null) {
        const alreadyMatchesBefore =
          earliest.payload.before === null
            ? expectedAbsent
            : current !== null &&
              (earliest.payload.before.contentKind === "binary" || current.contentKind === "binary"
                ? current.sha256 !== undefined && current.sha256 === earliest.payload.before.sha256
                : current.text === earliest.payload.before.text);
        if (alreadyMatchesBefore) {
          pushSkipped(path, "unchanged", `Already matches its state before ${afterLabel}.`);
          continue;
        }
      }
      if (earliest.payload.before === null && truncated) {
        pushSkipped(
          path,
          "path-collision",
          `Checked the latest ${AGENT_RUN_SCAN_MAX_PAGES} History pages (${scannedChanges.toLocaleString()} ${scannedChanges === 1 ? "change" : "changes"} on this version). Older history was not checked, so a recreated file at this path cannot be verified.`,
        );
        continue;
      }
      if (
        earliest.payload.before === null &&
        (path.toLowerCase().endsWith(".excalidraw") ||
          (latest.payload.after.contentKind !== "binary" &&
            /"type"\s*:\s*"excalidraw"/.test(latest.payload.after.text.slice(0, 512))))
      ) {
        pushSkipped(
          path,
          "drawing",
          "Removing a drawing can also remove linked assets. Delete it individually from History instead.",
        );
        continue;
      }

      restorable.push({
        objectId: entry.objectId,
        path,
        earliestMomentId: entry.earliestMomentId,
        latestMomentId: entry.latestMomentId,
        headMomentId,
        preRestoreHeadMomentId,
        earliestMomentOrder: entry.earliestMomentOrder,
        paths: [...entry.paths],
        scanTopMomentOrder,
        pendingRestore,
        momentCount: entry.momentCount,
        action: earliest.payload.before === null ? "delete" : "restore",
      });
    }

    restorable.sort((a, b) => compareEnginePaths(a.path, b.path));
    if (restorable.length > MAX_AGENT_RUN_UNDO_FILES) {
      const totalRestorable = restorable.length;
      const overflow = restorable.splice(MAX_AGENT_RUN_UNDO_FILES);
      const detail = `At most ${MAX_AGENT_RUN_UNDO_FILES.toLocaleString()} files can be undone at once (${totalRestorable.toLocaleString()} files can be undone in ${isRestoreBatch ? "this undo" : "this run"}). Undo this batch, then run Undo again for the rest.`;
      for (const item of overflow) {
        pushSkipped(item.path, "batch-limit", detail);
      }
    }
    skipped.sort((a, b) => compareEnginePaths(a.path, b.path));
    const planToken = computeAgentRunPlanToken(activeVersionId, agentRunId, restorable, kind);
    return { agentName, planToken, truncated, scannedChanges, restorable, skipped };
  }

  return {
    start() {
      pollDaemonCaptureHealth();
    },

    noteWriteDeferred(path) {
      if (!stopped && !shuttingDown) liveYDocSessions.get(path)?.takeOutsideWrite();
    },

    observeFileEvents(events) {
      if (events.length === 0) return;
      const batch = events.map((event) => ({ ...event }));
      // The no-debt tombstone, recorded here at
      // watcher-delivery time rather than inside the enqueued cleanup
      // below. A close-retry's own removal check runs off the capture
      // chain, on its own timer, and a chain busy with reconciliation or a
      // version op can leave the cleanup task queued behind that work for
      // as long as it runs. A retry firing inside that window would find
      // no tombstone, because nothing had recorded it yet, and resurrect
      // the file. `detachedLockedDebts` and `expectedEvents` are plain
      // maps a synchronous read sees exactly as fresh as the enqueued
      // read would, so recording immediately only narrows the window.
      //
      // A retrying entry also gets armed directly:
      // the tombstone's own TTL (`EXPECTED_ENGINE_EVENT_EXPIRY_MS`) caps at
      // the same 10s the close-retry ladder's doubling delay eventually
      // reaches, so a delete landing right after one retry can otherwise
      // expire before the next one arrives to consume it. Calling the
      // session's own door bypasses the TTL for that session entirely —
      // nothing here can expire, because nothing here is a map entry.
      for (const event of batch) {
        if (event.operation !== "delete") continue;
        const expected = peekExpectedEvent(event.path);
        const deletedSeq = nextObservationSeq();
        if (!detachedLockedDebts.has(event.path)) {
          noteExternalDeleteWithNoDebt(event.path, expected, deletedSeq);
        }
        const live = liveYDocSessions.get(event.path);
        if (live?.status === "failing-close") {
          live.armRemovalSuppression(expected, deletedSeq);
        }
      }
      // Registry maintenance, not capture: the daemon performs the
      // disk-to-engine write, but a detached debt is JS-side bookkeeping
      // about a Y.Doc session's own close failure, and its cleanup must run
      // for every batch (see `cleanupDetachedDebtForEvent`).
      enqueue("detached-debt cleanup", async () => {
        for (const event of batch) {
          try {
            await cleanupDetachedDebtForEvent(event);
          } catch (error) {
            onError(`detached-debt cleanup of ${event.path}`, error);
          }
        }
      });
    },

    resyncFileObservation() {
      // Only outstanding sessions need absence recovery. No directory walk or
      // content read belongs here; ENOENT/ENOTDIR is the sole deletion proof.
      const paths = new Set([...liveYDocSessions.keys(), ...detachedLockedDebts.keys()]);
      const pending = (async () => {
        for (const path of paths) {
          let absent = false;
          try {
            await lstat(join(rootPath, path));
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            absent = code === "ENOENT" || code === "ENOTDIR";
          }
          if (!absent) continue;
          const expected = peekExpectedEvent(path);
          const deletedSeq = nextObservationSeq();
          if (!detachedLockedDebts.has(path))
            noteExternalDeleteWithNoDebt(path, expected, deletedSeq);
          const live = liveYDocSessions.get(path);
          if (live?.status === "failing-close") live.armRemovalSuppression(expected, deletedSeq);
          cancelSuspendedDebts(
            suspendDetachedDebts((candidate) => candidate === path),
            expected ? `dohc's own removal of ${path}` : `an external delete of ${path}`,
          );
        }
      })();
      observationResync = pending;
      return pending;
    },

    observationDrainFailed() {
      observationDrainUnavailable = true;
    },

    async retryHistoryCapture() {
      const engine = await engineStore();
      if (!engine.retryCapture) throw new Error("This workspace cannot restart History.");
      // Off the capture chain: the restart scans the whole folder, and
      // document opens wait on the chain.
      try {
        await engine.retryCapture();
      } catch (error) {
        // A pass that outlasts the settle budget is still catching up unless
        // capture stopped again, judged as the daemon judges a stopped driver
        // (degraded or terminal). A replacement still on its first scan is
        // neither, and reports not running until that scan ends.
        if (!(error instanceof EngineCaptureNotSettledError)) throw error;
        const status = await engine.watcherStatus?.();
        if (status === undefined || (!status.degraded && !status.terminal)) throw error;
        throw new HistoryStillPausedError([]);
      }
      // On the chain, so a health poll that started before the restart
      // cannot publish its stale failure after this outcome.
      await enqueueResult("history capture retry", async () => {
        let healthy = false;
        await reportCaptureOutcome(async () => {
          healthy = captureWorks(await engine.watcherStatus?.());
          return healthy;
        });
        if (!healthy) throw new HistoryStillPausedError([]);
        // Closing a page releases its dead session, so name each page once,
        // in the same order each time.
        const stopped = [...new Set(deadYDocSessions.values())].sort();
        if (stopped.length > 0) throw new HistoryStillPausedError(stopped);
      });
    },

    async saveDeletedFileAgain(path) {
      // On the chain, so no version operation moves the session between the
      // check and the write.
      const entry = await enqueueResult(`save ${path} again`, async () => {
        const live = liveYDocSessions.get(path);
        if (!live || live.orphaned) return null;
        const engine = await engineStore();
        const head = await engine.readTextFile({ workspaceId, versionId: live.versionId, path });
        await createFile(rootPath, path, head?.text ?? "", { exclusive: true }).catch(
          (error: unknown) => {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          },
        );
        return live;
      });
      if (!entry) return false;
      await entry.session.settleNow();
      return true;
    },

    keepOutsideChange(path) {
      return enqueueResult(`keep outside change to ${path}`, async () => {
        const engine = await engineStore();
        // A Stop closes the note's editors first. A capture their session
        // deferred for this path runs then; capture elsewhere is not waited on.
        if ((await engine.watcherStatus?.())?.deferredWrites.includes(path))
          await engine.flushCapture?.();
        const held = await engine.watcherStatus?.();
        if (!held?.outsideChanges.some((change) => change.path === path)) return false;
        const policy = await readPolicyForTask();
        const versionId = await activeVersionIdOf(engine);
        const head = await engine.readTextFile({ workspaceId, versionId, path });
        if (!head) throw new Error(`dohc has no saved text for ${path}.`);
        await materialize([{ kind: "write", path, text: head.text }], policy, "always");
        await engine.flushCapture?.();
        const status = await engine.watcherStatus?.();
        if (status) options.onOutsideChanges?.(outsideChangesOf(status));
        return true;
      });
    },

    setActiveAgentRun(submitted) {
      // The run as submitted; a caller changing its object later changes nothing here.
      const run = structuredClone(submitted);
      return enqueueResult("daemon capture authorship", async () => {
        const engine = await engineStore();
        if (run === null) await engine.flushCapture?.();
        await engine.setCaptureAuthor?.(
          run === null
            ? null
            : {
                kind: "agent",
                agentId: run.agentId,
                onBehalfOf: run.onBehalfOf,
                agentRunId: run.agentRunId,
                ...(run.depth > 0 ? { depth: run.depth } : {}),
              },
        );
      });
    },

    registerExpectedEngineEvents,

    writeAuthoredFile(absolutePath, content, submittedAuthor, writeOptions = {}) {
      // The author as submitted, before the write waits for its turn.
      const author = structuredClone(submittedAuthor);
      return enqueueResult("write authored file", async () => {
        refuseCallerOperationId(writeOptions.correlationId);
        refuseCallerOperationId(writeOptions.requestId);
        if (writeOptions.signal?.aborted) {
          throw new Error("The write was cancelled.");
        }
        const { relative: resolvedRelative, resolvedAbsolute } = await assertResolvedWorkspacePath({
          rootPath,
          absolutePath: resolve(absolutePath),
          spelled: absolutePath,
          label: "Authored text path",
          access: "write",
        });
        const path = resolvedRelative.replaceAll("\\", "/");
        await writeOptions.beforeWrite?.(resolvedAbsolute);
        if (path.length === 0 || isAbsolute(path) || path === ".." || path.startsWith("../")) {
          throw new Error(`Authored text path escapes the workspace: ${absolutePath}.`);
        }
        const policy = await readPolicyForTask();
        assertEngineWritablePath(path, policy);
        if (writeOptions.signal?.aborted) {
          throw new Error("The write was cancelled.");
        }
        const engine = await engineStore();
        await engine.flushCapture?.({ signal: admittedCaptureWaitAbort.signal });
        const versionId = writeOptions.versionId ?? (await activeVersionIdOf(engine));
        const metadata: ActorNeutralWriteMetadata = {
          origin: localFileOrApi(author),
          summary: `Updated ${pathBasename(path)}`,
          correlationId:
            writeOptions.correlationId ?? `authored-write-${writeOptions.requestId ?? createId()}`,
        };
        try {
          let decoded = content;
          if (typeof content !== "string" && !content.includes(0)) {
            try {
              decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
            } catch {
              /* Invalid UTF-8 is stored as bytes. */
            }
          }
          const input = {
            workspaceId,
            versionId,
            path,
            ...(writeOptions.requestId !== undefined ? { requestId: writeOptions.requestId } : {}),
            ...(writeOptions.momentId !== undefined ? { momentId: writeOptions.momentId } : {}),
            ...(writeOptions.expectedContentHash !== undefined
              ? { expectedSha256: writeOptions.expectedContentHash }
              : {}),
            ...(writeOptions.createOnly ? { createOnly: true } : {}),
            metadata,
            author,
          };
          const result =
            typeof decoded === "string"
              ? await engine.writeTextFile({ ...input, text: decoded, publish: true })
              : await engine.writeBinaryFile({ ...input, bytes: decoded });
          return {
            resolvedAbsolutePath: resolvedAbsolute,
            materializeOutcome: result.materializeOutcome,
            objectId: result.object.id,
            momentId: result.moment.id,
            deduped: result.deduped === true,
          };
        } catch (error) {
          if (
            error instanceof VersionedTextStoreError &&
            error.code === "write-precondition-failed"
          ) {
            throw new AuthoredTextChangedError(path);
          }
          if (
            writeOptions.createOnly &&
            error instanceof VersionedTextStoreError &&
            error.code === "target-path-exists"
          ) {
            throw new VersionedTextStoreError("target-path-exists", `File already exists: ${path}`);
          }
          throw error;
        }
      });
    },

    openYDocSession: (input) => openSession(input),
    openRecordSession: (path) =>
      openSession({ path, contentKind: "richdoc", onRemoteUpdate: () => undefined }, true),

    settleAndCloseLiveSessionsForPath(pathOrPrefix) {
      // Public seam for destructive ops that DON'T run through the capture chain
      // themselves (the delete IPC deletes on disk directly). Enqueued so it is
      // ordered against pending capture batches and version ops. Flushes +
      // releases every live session at OR under the path so no stale settle can
      // resurrect a deleted file / orphan the object afterward.
      //
      // Detached locked-write debts under the path are suspended, not
      // cancelled: the caller has only attempted the removal
      // yet, and the same handle that blocks the write can block the OS
      // trash and the workspace-trash fallback too. The returned finisher
      // takes the outcome — `true` cancels with a trace (the path is gone;
      // a later payment would recreate it), `false` restores and re-arms
      // (the path is still there and still owes its write).
      const match = (p: string) => pathIsAtOrUnder(p, pathOrPrefix);
      return enqueueResult("close live session for destructive op", async () => {
        const engine = await engineStore();
        const versionId = await activeVersionIdOf(engine);
        // Refuse before teardown, then recheck under the removal reservation
        // because an owner handoff can finish while its session closes.
        const ensureDeleteAllowed = async (): Promise<void> => {
          try {
            await engine.checkMove({
              workspaceId,
              versionId,
              path: pathOrPrefix,
              change: "delete",
            });
          } catch (error) {
            throw liveDocumentMutationRefusal(error, pathOrPrefix, "delete") ?? error;
          }
        };
        await ensureDeleteAllowed();
        await settleAndCloseLiveYDocSessions(match, "Saved latest edits before removing the file");
        const suspended = suspendDetachedDebts(match);
        // Held from here until the finisher reports the outcome, so a debt
        // registered inside the window cannot settle the path mid-delete.
        const closeRemovalWindow = openRemovalWindow({
          match,
          operation: "delete",
          inProgress: `dohc is still deleting ${pathOrPrefix}.`,
        });
        // Closed LAST. Both branches below are synchronous and append nothing
        // to the chain, so no task can observe a half-decided outcome — but
        // the rule is the same one the move seam needs, and stating it once is
        // cheaper than re-deriving it per seam.
        const finish = (removed: boolean) => {
          if (removed) {
            // Rescan — the snapshot is not the whole set. The disk delete
            // runs off the capture chain, so an open of this path can land on
            // the chain while it is in flight, meet the lock, and register a
            // new debt. Cancelling only what was suspended leaves that one
            // armed, and its ladder reopens the path the user just deleted.
            cancelSuspendedDebts(
              [...suspended, ...suspendDetachedDebts(match)],
              `a delete of ${pathOrPrefix}`,
            );
          } else {
            restoreSuspendedDebts(suspended);
          }
          closeRemovalWindow();
        };
        try {
          await ensureDeleteAllowed();
        } catch (error) {
          finish(false);
          throw error;
        }
        return finish;
      });
    },

    changePathsAs(paths, submitted, work, removed) {
      // The author as submitted, before the change waits for its turn.
      const authored = structuredClone(submitted);
      const match = (candidate: string) => paths.some((path) => pathIsAtOrUnder(candidate, path));
      return enqueueResult("authored path change", async () => {
        const engine = await engineStore();
        const versionId = await activeVersionIdOf(engine);
        const ensureAllowed = async (author?: MomentWriteAuthor) => {
          for (const [index, path] of paths.entries()) {
            const moving = index === 0 && authored.operation === "move";
            const folder = moving && authored.folder === true;
            // The source of a move or delete; a duplicate's source stays where it is.
            const change = moving
              ? folder
                ? "moveFolder"
                : "movePage"
              : index === 0 && authored.operation === "delete"
                ? "delete"
                : undefined;
            try {
              await engine.checkMove({
                workspaceId,
                versionId,
                path,
                ...(index === 0 && author ? { author } : {}),
                ...(change ? { change } : {}),
              });
            } catch (error) {
              throw (
                (moving
                  ? moveRefusal(error, path, folder)
                  : liveDocumentMutationRefusal(error, path, authored.operation)) ?? error
              );
            }
          }
          // A move replaces what its destination records, even a page whose
          // file is gone from disk, so the destination is checked as a delete.
          const destination = authored.operation === "move" ? paths[1] : undefined;
          if (destination !== undefined) {
            try {
              await engine.checkMove({
                workspaceId,
                versionId,
                path: destination,
                change: "delete",
              });
            } catch (error) {
              throw replaceRefusal(error, destination) ?? error;
            }
          }
        };
        // Validate the author once before settlement or disk changes.
        await ensureAllowed(authored.author);
        const duplicating = authored.operation === "duplicate";
        if (duplicating) {
          for (const entry of [...liveYDocSessions.values()]) {
            if (match(entry.path) && entry.status === "live")
              await entry.session.settleNow({
                summary: "Saved latest edits before duplicating the file",
                ifNeeded: true,
              });
          }
        } else {
          await settleAndCloseLiveYDocSessions(
            match,
            "Saved latest edits before moving or deleting the file",
          );
        }
        const source = paths[0];
        if (
          (authored.operation === "move" || authored.operation === "duplicate") &&
          source !== undefined
        ) {
          await payDebtsBeforeMove(
            source,
            match,
            (candidate) => pathIsAtOrUnder(candidate, source),
            duplicating ? "duplicate" : "rename",
          );
        }
        const suspended = duplicating ? [] : suspendDetachedDebts(match);
        const closeRemovalWindow = duplicating
          ? () => undefined
          : openRemovalWindow({
              match,
              operation: authored.operation === "duplicate" ? "move" : authored.operation,
              inProgress: `dohc is still changing ${paths.join(", ")}.`,
            });
        let result: { value: Awaited<ReturnType<typeof work>> } | undefined;
        try {
          await ensureAllowed();
          const { holdCapture, renewCapture, releaseCapture, moveFileUnderHold } = engine;
          if (!holdCapture || !renewCapture || !releaseCapture || !moveFileUnderHold) {
            throw new Error(
              "This engine cannot record the change under its author. Restart dohc to try again.",
            );
          }
          // Changes capture has seen land as their own rows first. Changes it
          // has not seen yet are recorded by recordDisk under the hold.
          await engine.flushCapture?.();
          const { holdId, leaseMs } = await holdCapture.call(engine, {
            operationId: authored.operationId,
          });
          const lease = keepCaptureHold(
            (holdId) => renewCapture.call(engine, holdId),
            holdId,
            leaseMs,
          );
          try {
            const authoredMetadata = (summary: string): ActorNeutralWriteMetadata => ({
              origin: localFileOrApi(authored.author),
              summary,
            });
            const policy = await readPolicyForTask();
            result = {
              value: await work({
                policy,
                keepsProtectedBytes: async (path, bytes) => {
                  try {
                    if (bytes.length > MAX_PROTECTED_HISTORY_BYTES) return false;
                    const text = bytes.toString("utf8");
                    if (!Buffer.from(text, "utf8").equals(bytes)) return false;
                    return await secretStoreFor().secretTextRecorded({ workspaceId, path, text });
                  } catch {
                    return false;
                  }
                },
                recordDisk: async (path, files) => {
                  const readable = async (file: string) => {
                    assertEngineWritablePath(file, policy);
                    const disk = await readDiskTextState(rootPath, file);
                    if (disk.kind === "text" || disk.kind === "binary") return disk;
                    if (disk.kind === "absent")
                      throw new Error(`${file} changed while dohc prepared the change. Try again.`);
                    if (disk.kind === "unreadable")
                      throw new Error(
                        `dohc could not read ${file}. Close any program using it, then try again.`,
                      );
                    if (!disk.reason.startsWith("oversized") && disk.reason !== "non-utf8")
                      throw new Error(
                        duplicating
                          ? `History cannot record ${file}. Choose another file to duplicate.`
                          : `History cannot record ${file}. Move or delete it yourself.`,
                      );
                    return disk;
                  };
                  // Every file is checked before any is recorded, and only one
                  // file's bytes are held at a time.
                  const single = files.length === 1 ? await readable(files[0]!) : undefined;
                  if (!single) for (const file of files) await readable(file);
                  const held: string[] = [];
                  for (const file of await orderFileSteps(
                    engine,
                    files.map((path) => ({ path, delete: false })),
                  )) {
                    const disk = single ?? (await readable(file));
                    if (disk.kind === "untracked-content") continue;
                    await writeIfChanged(engine, versionId, file, disk, {
                      origin: "local-file",
                      summary: duplicating
                        ? "Saved latest edits before duplicating the file"
                        : "Saved latest edits",
                    });
                    held.push(file);
                  }
                  // A head for a file gone from disk, or for one now over the
                  // size History keeps or no longer UTF-8, is deleted as capture would delete it.
                  const onDisk = new Set(files);
                  const kept = new Set(held);
                  const heads = await engine.listTextFileMetadata({
                    workspaceId,
                    versionId,
                    under: path,
                  });
                  const headPaths = [path, ...heads.map((head) => head.path)];
                  for (const headPath of await orderFileSteps(
                    engine,
                    headPaths.map((path) => ({ path, delete: true })),
                  )) {
                    if (
                      !pathIsAtOrUnder(headPath, path) ||
                      kept.has(headPath) ||
                      !historyPathAdmission(policy)(headPath)
                    )
                      continue;
                    await deleteIfTracked(
                      engine,
                      versionId,
                      headPath,
                      { origin: "local-file", summary: `Deleted ${pathBasename(headPath)}` },
                      undefined,
                      !onDisk.has(headPath),
                    );
                  }
                  return held;
                },
                orderFilePaths: (paths, deleting) =>
                  orderFileSteps(
                    engine,
                    paths.map((path) => ({ path, delete: deleting })),
                  ),
                readDuplicate: async (operationId, path) => {
                  const operation = await engine.readHistoryOperation({ workspaceId, operationId });
                  if (
                    operation.kind !== "file-duplicate" ||
                    operation.versionId !== versionId ||
                    operation.momentCount !== 1
                  )
                    return null;
                  const resolved = await engine.resolveFiles({
                    workspaceId,
                    versionId,
                    targets: [{ path }],
                  });
                  const current = resolved.results[0];
                  if (current?.status !== "found") return null;
                  // history.page flushes capture, so it cannot run inside this hold.
                  const latest = (
                    await engine.listMoments({
                      workspaceId,
                      versionId,
                      objectId: current.objectId,
                      limit: 1,
                    })
                  ).moments[0];
                  if (
                    latest?.objectId !== current.objectId ||
                    latest.path !== path ||
                    latest.operation !== "write" ||
                    latest.metadata.correlationId !== operationId
                  )
                    return null;
                  return { path };
                },
                hasPath: async (path) => {
                  const resolved = await engine.resolveFiles({
                    workspaceId,
                    versionId,
                    targets: [{ path }],
                  });
                  return resolved.results[0]?.status === "found";
                },
                duplicateFile: async (fromPath, toPath) => {
                  assertEngineWritablePath(toPath, policy);
                  const duplicate = engine.duplicateFileUnderHold;
                  if (!duplicate) throw new Error("Restart dohc before duplicating this file.");
                  return duplicateWithRecovery(toPath, () =>
                    duplicate.call(engine, {
                      holdId,
                      fromPath,
                      toPath,
                      author: { ...authored.author },
                    }),
                  );
                },
                moveFile: async (fromPath, toPath) => {
                  assertEngineWritablePath(toPath, policy);
                  const outcome = await moveFileUnderHold.call(engine, {
                    holdId,
                    fromPath,
                    toPath,
                  });
                  if (outcome.moved) return true;
                  if (outcome.reason === "no-replace-unsupported") return false;
                  throw new Error(
                    outcome.reason === "destination-exists"
                      ? `Something new is at ${toPath}. Choose another destination.`
                      : `${fromPath} changed while dohc prepared the change. Try again.`,
                  );
                },
                rename: async (fromPath, toPath) => {
                  assertEngineWritablePath(toPath, policy);
                  await engine.renameTextFile({
                    workspaceId,
                    versionId,
                    fromPath,
                    toPath,
                    captureHoldId: holdId,
                    metadata: authoredMetadata(`Renamed ${fromPath} to ${toPath}`),
                    author: authored.author,
                  });
                },
                delete: async (path) =>
                  (
                    await engine.deleteTextFile({
                      workspaceId,
                      versionId,
                      path,
                      onlyIfAbsentOnDisk: true,
                      captureHoldId: holdId,
                      metadata: authoredMetadata(`Deleted ${pathBasename(path)}`),
                      author: authored.author,
                    })
                  ).moment.id,
                undoDelete: (path, momentId) =>
                  engine.rollbackTextFileMutation({
                    workspaceId,
                    versionId,
                    path,
                    mutationMomentId: momentId,
                    origin: "api",
                    author: authored.author,
                  }),
              }),
            };
            return result.value;
          } finally {
            lease.stop();
            await endCaptureHold((holdId) => releaseCapture.call(engine, holdId), holdId);
          }
        } finally {
          const gone = result === undefined ? [] : removed(result.value);
          const isGone = (path: string) =>
            gone.some((removedPath) => pathIsAtOrUnder(path, removedPath));
          cancelSuspendedDebts(
            [...suspended.filter(([path]) => isGone(path)), ...suspendDetachedDebts(isGone)],
            `a change of ${paths.join(", ")}`,
          );
          restoreSuspendedDebts(suspended.filter(([path]) => !isGone(path)));
          closeRemovalWindow();
        }
      });
    },

    beginShutdown() {
      shuttingDown = true;
      ydocOpenAbort.abort();
      captureWaitAbort.abort();
      void chain.then(() => admittedCaptureWaitAbort.abort(captureWaitAbort.signal.reason));
    },

    settleAndCloseAllLiveSessions() {
      ydocOpenAbort.abort();
      return enqueueResult("close live sessions for workspace close", () =>
        settleAndCloseLiveYDocSessions(
          () => true,
          "Saved latest edits before closing the workspace",
          { tryEvery: true },
        ),
      );
    },

    async settleAndCloseLiveSessionsForSyncPause() {
      const admission = ydocOpenAbort;
      admission.abort();
      const resumeAdmission = () => {
        if (ydocOpenAbort === admission && !stopped && !captureWaitAbort.signal.aborted) {
          ydocOpenAbort = new AbortController();
        }
      };
      try {
        await enqueueResult("close live sessions for sync pause", () =>
          settleAndCloseLiveYDocSessions(() => true, "Saved latest edits before stopping sync"),
        );
      } catch (error) {
        resumeAdmission();
        throw error;
      }
      // Keep admission closed until capture retires or the caller cancels the pause.
      return resumeAdmission;
    },

    async listVersions(listOptions) {
      const engine = await engineStore();
      return versionsSnapshot(engine, listOptions?.includeArchived === true);
    },

    createVersion(name) {
      return enqueueResult("create version", async () => {
        const engine = await engineStore();
        const fromVersionId = await activeVersionIdOf(engine);
        const runSwitch = <T>(work: () => Promise<T>) =>
          options.aroundVersionSwitch ? options.aroundVersionSwitch(work) : work();
        return runSwitch(async () => {
          // Create-and-switch makes the new fork active,
          // so a session still live on the old version would settle a stale
          // projection into a version it no longer owns. Vacate live sessions
          // first, exactly as switchVersion does.
          await settleAndCloseLiveYDocSessions(
            () => true,
            "Saved latest edits before creating a version",
          );
          // Fork from exactly what's on disk right now — capture the latest
          // edits first so the new version starts as a faithful copy.
          await engine.flushCapture?.();
          const version = await engine.createNamedVersion({
            workspaceId,
            name,
            fromVersionId,
          });
          // Secrets follow versions: the fork starts with an identical
          // encrypted copy of the source version's secret files (ciphertext
          // copy — no plaintext involved).
          await secretStoreFor().forkVersion({
            workspaceId,
            fromVersionId,
            toVersionId: version.id,
          });
          // Create-and-switch: the fork is content-identical to the disk, so no
          // materialization is needed.
          await engine.setActiveVersion({ workspaceId, versionId: version.id });
          return versionsSnapshot(engine, true);
        });
      });
    },

    switchVersion(versionId) {
      return enqueueResult("switch version", async () => {
        const engine = await engineStore();
        const fromVersionId = await activeVersionIdOf(engine);
        if (versionId === fromVersionId) {
          return { activeVersionId: fromVersionId, changedFileCount: 0 };
        }
        // Fail closed before any mutation: an unknown target throws here.
        await listTextFileMetadata(engine, versionId);
        const target = (await engine.listVersions({ workspaceId, includeArchived: true })).find(
          (version) => version.id === versionId,
        );
        if (target?.archivedAtMs !== undefined) {
          throw new Error(`Restore version "${target.name}" before switching to it.`);
        }
        const runSwitch = <T>(work: () => Promise<T>) =>
          options.aroundVersionSwitch ? options.aroundVersionSwitch(work) : work();
        return runSwitch(async () => {
          // A live Y.Doc session pins its old versionId+
          // path. Materializing another version into the same folder while it
          // stays live would let a later settle write a stale projection into the
          // now-active version (two-canonical / two-lineage corruption). Flush +
          // release every live session first so the switch starts from a quiesced,
          // single-canonical folder. A teardown failure fails the switch.
          await settleAndCloseLiveYDocSessions(
            () => true,
            "Saved latest edits before switching versions",
          );
          // The daemon watcher owns the source version. Force it to settle
          // before comparing heads, otherwise both the changed-file count and
          // the version being left can be based on pre-save state.
          await engine.flushCapture?.();
          const [before, after, secretOperations] = await Promise.all([
            listTextFileMetadata(engine, fromVersionId),
            listTextFileMetadata(engine, versionId),
            // The daemon performs the actual materialization after setActive;
            // this plan is used only to include protected paths in the result.
            planSecretMaterialization(versionId, fromVersionId),
          ]);
          const beforeByPath = new Map(
            before.map((file) => [file.path, `${file.contentKind}:${file.sha256 ?? ""}`]),
          );
          const afterByPath = new Map(
            after.map((file) => [file.path, `${file.contentKind}:${file.sha256 ?? ""}`]),
          );
          const changedPaths = new Set([...beforeByPath.keys(), ...afterByPath.keys()]);
          let changedFileCount = secretOperations.length;
          for (const path of changedPaths) {
            if (beforeByPath.get(path) !== afterByPath.get(path)) changedFileCount += 1;
          }
          try {
            await engine.setActiveVersion({ workspaceId, versionId });
          } catch (error) {
            throw versionRefusalError(error, target?.name) ?? error;
          }
          return { activeVersionId: versionId, changedFileCount };
        });
      });
    },

    withVersionLock(work) {
      return enqueueResult("hold active version", work);
    },

    compareVersions(sourceVersionId, compareOptions) {
      const targetVersionId = compareOptions?.targetVersionId ?? ENGINE_MAIN_VERSION_ID;
      const afterPath = compareOptions?.afterPath;
      return enqueueResult("compare versions", async () => {
        const engine = await engineStore();
        // Capture the latest disk edits first so the comparison reflects what
        // the user actually sees in the folder. Only the first page captures:
        // a later page continues the same comparison, and re-capturing under
        // it could move the cursor's ground truth mid-walk.
        if (afterPath === undefined) {
          await engine.flushCapture?.();
        }
        const textPage = await compareVersionFilesPage(engine, {
          workspaceId,
          sourceVersionId,
          targetVersionId,
          ...(afterPath !== undefined ? { afterPath } : {}),
        });
        // Protected rows: secret files report path + status only —
        // "Protected file changed", never contents, never diffs. One engine
        // page of them: both sources page by path, and the merged page
        // ends at the smaller of the two continuations, so one cursor resumes
        // both. Rows past that boundary are re-fetched by the next page —
        // dropped here, never lost.
        const secretPage = await secretComparePage(targetVersionId, sourceVersionId, afterPath);
        const textNext = textPage.nextAfterPath;
        const secretNext = secretPage.nextAfterPath;
        const boundary =
          textNext !== null && secretNext !== null
            ? compareEnginePaths(textNext, secretNext) <= 0
              ? textNext
              : secretNext
            : (textNext ?? secretNext);
        // Every boundary comparison is in the ENGINE's path order (UTF-8
        // bytes = code points). A UTF-16 `<` here can drop a non-BMP path at
        // the boundary — or emit it twice, once per page.
        const inWindow = (path: string): boolean =>
          boundary === null || compareEnginePaths(path, boundary) <= 0;
        const files = [
          ...textPage.files.filter((change) => inWindow(change.path)),
          ...secretPage.entries
            .filter((change) => inWindow(change.path))
            .map((change): VersionFileChange => ({
              path: change.path,
              status: change.status,
              protected: true,
            })),
        ].sort((a, b) => compareEnginePaths(a.path, b.path));
        return { files, nextAfterPath: boundary };
      });
    },

    compareVersionsChangedCount(sourceVersionId) {
      return enqueueResult("count changed files", async () => {
        const engine = await engineStore();
        await engine.flushCapture?.();
        let count = 0;
        let afterPath: string | undefined;
        do {
          const page = await engine.compareVersionFilesPage({
            workspaceId,
            sourceVersionId,
            targetVersionId: ENGINE_MAIN_VERSION_ID,
            ...(afterPath !== undefined ? { afterPath } : {}),
          });
          count += page.entries.length;
          afterPath = page.nextAfterPath ?? undefined;
        } while (afterPath !== undefined);
        let secretAfterPath: string | undefined;
        do {
          const page = await secretStoreFor().compareSecretFileVersions({
            workspaceId,
            targetVersionId: ENGINE_MAIN_VERSION_ID,
            sourceVersionId,
            ...(secretAfterPath !== undefined ? { afterPath: secretAfterPath } : {}),
          });
          count += page.entries.length;
          secretAfterPath = page.nextAfterPath ?? undefined;
        } while (secretAfterPath !== undefined);
        return count;
      });
    },

    mergeVersionIntoMain(sourceVersionId) {
      return mergeVersionPair(sourceVersionId, true);
    },

    updateVersionFromMain(versionId) {
      return mergeVersionPair(versionId, false);
    },

    setVersionArchived(versionId, archived) {
      return enqueueResult(archived ? "archive version" : "restore version", async () => {
        const engine = await engineStore();
        try {
          await engine.setVersionArchived({ workspaceId, versionId, archived });
        } catch (error) {
          throw versionRefusalError(error) ?? error;
        }
      });
    },

    listOpenConflictsPage(afterConflictId, pair) {
      return readOpenConflictsPage(afterConflictId, pair);
    },

    async countOpenConflicts() {
      const engine = await engineStore();
      let count = 0;
      let afterConflictId: string | undefined;
      do {
        const page = await engine.listTextConflicts({
          workspaceId,
          status: "open",
          // Count only. Do not fetch conflict bodies that the caller will not use.
          bodies: "withheld",
          ...(afterConflictId !== undefined ? { afterConflictId } : {}),
        });
        count += page.conflicts.length;
        afterConflictId = page.nextAfterConflictId ?? undefined;
      } while (afterConflictId !== undefined);
      return count;
    },

    async countOpenMergeConflicts(pageLimit) {
      const engine = await engineStore();
      const counts = new Map<string, number>();
      let afterConflictId: string | undefined;
      for (let page = 0; page < pageLimit; page += 1) {
        const result = await engine.listTextConflicts({
          workspaceId,
          status: "open",
          bodies: "withheld",
          ...(afterConflictId !== undefined ? { afterConflictId } : {}),
        });
        for (const conflict of result.conflicts) {
          if (conflict.metadata.origin === "sync") continue;
          const versionId =
            conflict.sourceVersionId === ENGINE_MAIN_VERSION_ID
              ? conflict.targetVersionId
              : conflict.sourceVersionId;
          counts.set(versionId, (counts.get(versionId) ?? 0) + 1);
        }
        afterConflictId = result.nextAfterConflictId ?? undefined;
        if (afterConflictId === undefined) break;
      }
      return {
        versions: [...counts].map(([versionId, count]) => ({ versionId, count })),
        more: afterConflictId !== undefined,
      };
    },

    async listKeptCopies() {
      const native = await (await engineStore()).listKeptCopies();
      const outsideWriteCopies = await reportOutsideWriteCopies();
      const protectedRows = await reportProtectedCopies();
      return {
        ...native,
        ...(outsideWriteCopies === null ? {} : { outsideWriteCopies }),
        ...(protectedRows === null ? {} : { protectedCopies: protectedRows }),
      };
    },

    async saveKeptCopy(id) {
      return await (await engineStore()).saveKeptCopy(id);
    },

    restoreProtectedCopy(id, restoredBy = "you") {
      return enqueueResult("restore protected copy", async () => {
        const copy = await protectedCopies.read(id);
        if (copy === null)
          throw new ProtectedCopyFinalError("This kept change is no longer available.");
        const { path } = copy;
        const policy = await readPolicyForTask();
        assertEngineWritablePath(path, policy, { protected: true });
        const engine = await engineStore();
        const activeVersionId = await activeVersionIdOf(engine);
        if (copy.versionId !== activeVersionId) {
          throw new Error(
            "Your change was kept in a different version. Switch to that version to restore it.",
          );
        }
        if (Buffer.byteLength(copy.text) > MAX_PROTECTED_HISTORY_BYTES) {
          throw new ProtectedCopyFinalError(
            "Your change is over the 1 MB limit for protected files.",
          );
        }
        await engine.flushCapture?.();
        const secrets = secretStoreFor();
        const correlationId = `restore-${createId()}`;
        // Save what is on disk first, so Restore never loses an edit
        // capture has not saved yet, and History can bring it back.
        const disk = await readContainedSecretState(rootPath, path);
        if (disk.kind === "unreadable") throw new Error(`dohc could not read ${path} on disk.`);
        if (disk.kind === "untracked-content") {
          throw new Error(
            `dohc saves what is at ${path} first, and it cannot save that item. Move the item to another folder, then try again.`,
          );
        }
        const saved = {
          origin: "local-file" as const,
          summary: "Saved latest edits",
          correlationId,
        };
        if (disk.kind === "text") {
          await secrets.writeSecretFile({
            workspaceId,
            versionId: activeVersionId,
            path,
            text: disk.text,
            metadata: saved,
          });
        } else {
          await secrets.deleteSecretFile({
            workspaceId,
            versionId: activeVersionId,
            path,
            metadata: saved,
          });
        }
        const name = pathBasename(path);
        await secrets.writeSecretFile({
          workspaceId,
          versionId: activeVersionId,
          path,
          text: copy.text,
          metadata: {
            origin: "restore",
            summary:
              restoredBy === "agent"
                ? `An agent restored your change to ${name}`
                : `Restored your change to ${name}`,
            correlationId,
          },
        });
        if (disk.kind !== "text" || disk.text !== copy.text) {
          await materialize([{ kind: "write", path, text: copy.text, protected: true }], policy);
        }
        await protectedCopies.remove(id);
        await reportProtectedCopies();
        return { path, status: "restored" as const };
      });
    },

    discardProtectedCopy(id) {
      return enqueueResult("discard protected copy", async () => {
        const row = (await protectedCopies.list()).find(([, copyId]) => copyId === id);
        if (!(await protectedCopies.remove(id)))
          throw new ProtectedCopyFinalError("This kept change is no longer available.");
        await reportProtectedCopies();
        return {
          path: row?.[0] ?? `${PROTECTED_COPIES_PATH}/${id}.json`,
          status: "discarded" as const,
        };
      });
    },

    async heldNoteChange(input) {
      const result = await (await engineStore()).heldNoteChange(input);
      return result;
    },

    async listRetainedCopies() {
      return await (await engineStore()).listRetainedCopies();
    },

    async deleteRetainedCopies(copies) {
      return await (await engineStore()).deleteRetainedCopies(copies);
    },

    resolveConflict(conflictId, resolution, pair) {
      return enqueueResult("resolve conflict", async () => {
        const engine = await engineStore();
        // The engine refuses to resolve a file an open document holds, so
        // vacate live sessions first, as a merge does.
        await settleAndCloseLiveYDocSessions(
          () => true,
          "Saved latest edits before resolving a conflict",
        );
        await engine.flushCapture?.();
        const result = await engine.resolveTextConflict({
          workspaceId,
          conflictId,
          resolution,
          metadata: {
            origin: "api",
            summary: "Resolved a merge conflict",
            correlationId: `conflict-${conflictId}`,
          },
        });
        if (!result.placed) {
          throw new Error(
            `dohc could not keep the copy you chose for ${result.conflict.path}. The folder still has the other copy. Open the merge again and choose once more.`,
            {
              cause: new Error(
                `resolved conflict ${result.conflict.id} was not placed at ${result.conflict.path} in ${result.conflict.targetVersionId}`,
              ),
            },
          );
        }
        await engine.reconcileCapture?.();
        const remaining = await readOpenConflictsPage(undefined, pair);
        return {
          conflict: result.conflict,
          remaining,
        };
      });
    },

    async listMoments(input = {}) {
      await chain;
      const engine = await engineStore();
      const history = await engine.listHistoryPage({
        workspaceId,
        ...(input.versionId !== undefined || input.cursor !== undefined
          ? { versionId: input.versionId ?? input.cursor!.versionId }
          : {}),
        ...(input.objectId !== undefined ? { objectId: input.objectId } : {}),
        ...(input.pathPrefix !== undefined ? { pathPrefix: input.pathPrefix } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
      const activeVersionId = history.activeVersion.id;
      const textMoments: WorkspaceEngineMomentSummary[] = history.moments.map((moment) => ({
        ...moment,
        protected: false,
      }));
      const protectedMoments: WorkspaceEngineMomentSummary[] = history.protectedMoments.map(
        (moment) => ({
          id: moment.id,
          versionId: moment.versionId,
          path: moment.path,
          recordedAtMs: moment.recordedAtMs,
          operation: moment.operation,
          metadata: moment.metadata,
          momentOrder: moment.momentOrder,
          protected: true,
        }),
      );
      // Merge newest-first on a stated total order, because ties are the
      // daemon's normal regime: one reconcile pass stamps every moment it
      // produces with the same wall clock, and the two timelines' orders come
      // from independent counters, so time alone cannot rank them. The rule:
      // newer recordedAtMs first, then text before protected, then higher
      // momentOrder (a counter each store keeps for itself, so it ranks only
      // moments of the same kind), then lower id. The renderer shows this
      // order as given, so it is what the user reads.
      const merged = [...textMoments, ...protectedMoments].sort((a, b) => {
        if (a.recordedAtMs !== b.recordedAtMs) {
          return b.recordedAtMs - a.recordedAtMs;
        }
        if (a.protected !== b.protected) return a.protected ? 1 : -1;
        if (a.momentOrder !== b.momentOrder) return b.momentOrder - a.momentOrder;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      return {
        moments: merged,
        startCursor: history.startCursor,
        nextCursor: history.nextCursor,
        versionMarkers: history.versionMarkers,
        latestMomentOrder: history.latestMomentOrder,
        activeVersionId,
      };
    },

    async readMoment(momentId) {
      await chain;
      const engine = await engineStore();
      await engine.flushCapture?.();
      const moment = await engine.getMoment({ workspaceId, momentId });
      if (moment) return { protected: false, moment };
      // Protected moments live in the secret store; the detail is
      // metadata-only ("Contents are protected" — no payload exists at all).
      const secretMoment = await secretStoreFor().getSecretMoment({
        workspaceId,
        momentId,
      });
      if (secretMoment) return { protected: true, moment: secretMoment };
      return null;
    },

    async findRestoreReceipt(momentId, requestId) {
      await chain;
      const engine = await engineStore();
      const original = await engine.getMoment({ workspaceId, momentId });
      return original ? findRestoreReceipt(engine, original, requestId) : null;
    },

    async publicationApplied(momentId, requestId) {
      await chain;
      return (await engineStore()).publicationApplied({ workspaceId, requestId, momentId });
    },

    async listObjectMomentsAfter(objectId, momentId) {
      await chain;
      const engine = await engineStore();
      await engine.flushCapture?.();
      const versionId = await activeVersionIdOf(engine);
      const after: string[] = [];
      let beforeMomentOrder: number | undefined;
      for (;;) {
        const page = await engine.listMoments({
          workspaceId,
          versionId,
          objectId,
          limit: 100,
          ...(beforeMomentOrder !== undefined ? { beforeMomentOrder } : {}),
        });
        for (const moment of page.moments) {
          if (moment.id === momentId) return after;
          if (!isCaptureRecoveryOrigin(moment.metadata.origin)) after.push(moment.id);
        }
        if (page.nextBeforeMomentOrder === null) return after;
        beforeMomentOrder = page.nextBeforeMomentOrder;
      }
    },

    restoreFileToBeforeMoment(momentId, person, restoreOptions = {}) {
      const author = structuredClone(person);
      return enqueueResult("restore file", async () => {
        refuseCallerOperationId(restoreOptions.requestId);
        const policy = await readPolicyForTask();
        if (policy.errors.length) {
          throw new RestorePolicyRefusalError({
            reason: "policy-unreadable",
            unreadable: policy.unreadable,
            detail: policy.errors.join("; "),
          });
        }
        const engine = await engineStore();
        const activeVersionId = await activeVersionIdOf(engine);
        await engine.flushCapture?.();
        return restoreFileToBeforeMomentInQueue(
          engine,
          activeVersionId,
          policy,
          momentId,
          author,
          restoreOptions,
        );
      });
    },

    planUndoAgentRun(agentRunId, planOptions = {}) {
      const kind: AgentRunUndoKind = planOptions.kind ?? "agent-run";
      return enqueueResult("plan undo agent run", async () => {
        const policy = await readPolicyForTask();
        if (policy.errors.length) {
          return {
            agentRunId,
            agentName: null,
            planToken: computeAgentRunPlanToken("", agentRunId, [], kind),
            truncated: false,
            scannedChanges: 0,
            restorable: [],
            skipped: [],
            policyUnreadable: policy.unreadable,
          };
        }
        const engine = await engineStore();
        const activeVersionId = await activeVersionIdOf(engine);
        const plan = await inspectAgentRunInQueue(
          engine,
          activeVersionId,
          policy,
          agentRunId,
          planOptions,
        );
        return {
          agentRunId,
          agentName: plan.agentName,
          planToken: plan.planToken,
          truncated: plan.truncated,
          scannedChanges: plan.scannedChanges,
          restorable: plan.restorable.map(
            ({
              headMomentId: _head,
              preRestoreHeadMomentId: _preRestoreHead,
              earliestMomentOrder: _earliestOrder,
              paths: _paths,
              scanTopMomentOrder: _scanTop,
              pendingRestore: _pending,
              ...item
            }) => item,
          ),
          skipped: plan.skipped,
        };
      });
    },

    undoAgentRun(agentRunId, person, undoOptions) {
      const author = structuredClone(person);
      return enqueueResult("undo agent run", async () => {
        if (
          undoOptions.expectedTargets === undefined &&
          undoOptions.expectedPlanToken === undefined
        ) {
          throw new Error("Agent run undo requires a reviewed plan.");
        }
        const policy = await readPolicyForTask();
        if (policy.errors.length) {
          return {
            agentRunId,
            correlationId: null,
            truncated: false,
            restored: [],
            skipped: [],
            failed: [],
            policyUnreadable: policy.unreadable,
          };
        }
        const engine = await engineStore();
        const activeVersionId = await activeVersionIdOf(engine);
        const plan = await inspectAgentRunInQueue(
          engine,
          activeVersionId,
          policy,
          agentRunId,
          undoOptions,
        );
        const skipped: AgentRunUndoSkippedItem[] = [...plan.skipped];
        const targetsToRestore: InternalAgentRunPlanItem[] = [];
        if (undoOptions.expectedTargets !== undefined) {
          const expectedByObjectId = new Map<string, UndoAgentRunTarget>();
          for (const target of undoOptions.expectedTargets) {
            expectedByObjectId.set(target.objectId, target);
          }
          for (const item of plan.restorable) {
            const expected = expectedByObjectId.get(item.objectId);
            if (
              !expected ||
              expected.path !== item.path ||
              expected.earliestMomentId !== item.earliestMomentId ||
              expected.latestMomentId !== item.latestMomentId ||
              expected.action !== item.action
            ) {
              skipped.push({
                path: item.path,
                reason: "not-in-plan",
                detail: "Changed since the undo preview was loaded. Try again.",
              });
              continue;
            }
            targetsToRestore.push(item);
          }
          const seenPaths = new Set([
            ...targetsToRestore.map((item) => item.path),
            ...skipped.map((item) => item.path),
          ]);
          for (const expected of undoOptions.expectedTargets) {
            if (!seenPaths.has(expected.path)) {
              skipped.push({
                path: expected.path,
                reason: "not-in-plan",
                detail: "No longer matches the undo preview. Try again.",
              });
            }
          }
          skipped.sort((a, b) => compareEnginePaths(a.path, b.path));
        } else if (undoOptions.expectedPlanToken !== plan.planToken) {
          for (const item of plan.restorable) {
            skipped.push({
              path: item.path,
              reason: "not-in-plan",
              detail: "Changed since the undo plan was created. Run agent-run-plan again.",
            });
          }
          skipped.sort((a, b) => compareEnginePaths(a.path, b.path));
        } else {
          targetsToRestore.push(...plan.restorable);
        }

        if (targetsToRestore.length === 0) {
          return {
            agentRunId,
            correlationId: null,
            truncated: plan.truncated,
            restored: [],
            skipped,
            failed: [],
          };
        }

        const correlationId = agentRunUndoCorrelationId(
          activeVersionId,
          agentRunId,
          undoOptions.kind ?? "agent-run",
        );
        const restored: UndoAgentRunRestoredItem[] = [];
        const failed: UndoAgentRunFailedItem[] = [];
        const ownRestoredMomentIds = new Set<string>();
        let dynamicSkipAdded = false;
        for (const item of targetsToRestore) {
          if (undoOptions.hasOtherWindow?.()) {
            skipped.push({
              path: item.path,
              reason: "other-window",
              detail: "Open in another window. Close that window and try again.",
            });
            dynamicSkipAdded = true;
            continue;
          }
          const pathCollisionGuard = {
            afterMomentOrder: item.scanTopMomentOrder,
            paths: item.paths,
            ignoreMomentIds: ownRestoredMomentIds,
          };
          const pathClearSince = {
            afterMomentOrder: item.earliestMomentOrder - 1,
            allowedObjectId: item.objectId,
            expectedHeadMomentId: item.preRestoreHeadMomentId,
          };
          try {
            const outcome = item.pendingRestore
              ? await replayPendingRestoreInQueue(
                  engine,
                  activeVersionId,
                  policy,
                  item.earliestMomentId,
                  item.latestMomentId,
                  author,
                  {
                    committedMomentId: item.pendingRestore.momentId,
                    requestId: item.pendingRestore.requestId,
                    correlationId,
                    hasOtherWindow: undoOptions.hasOtherWindow,
                    pathCollisionGuard,
                    pathClearSince,
                  },
                )
              : await restoreFileToBeforeMomentInQueue(
                  engine,
                  activeVersionId,
                  policy,
                  item.earliestMomentId,
                  author,
                  {
                    expectedHeadMomentId: item.headMomentId,
                    requestId: restoreRequestId(correlationId, item.earliestMomentId),
                    correlationId,
                    hasOtherWindow: undoOptions.hasOtherWindow,
                    pathCollisionGuard,
                    pathClearSince,
                  },
                );
            ownRestoredMomentIds.add(outcome.restoredMomentId);
            restored.push({
              path: outcome.path,
              restored: outcome.restored,
              restoredMomentId: outcome.restoredMomentId,
            });
          } catch (error) {
            if (error instanceof RestoreOtherWindowError) {
              skipped.push({
                path: item.path,
                reason: "other-window",
                detail: error.message,
              });
              dynamicSkipAdded = true;
            } else if (error instanceof RestorePathCollisionError) {
              skipped.push({
                path: item.path,
                reason: "path-collision",
                detail: error.message,
              });
              dynamicSkipAdded = true;
            } else if (error instanceof RestoreHeadChangedError) {
              skipped.push({
                path: item.path,
                reason: "later-edits",
                detail:
                  (undoOptions.kind ?? "agent-run") === "restore-batch"
                    ? "Changed again after this undo."
                    : "Changed again after this agent run.",
              });
              dynamicSkipAdded = true;
            } else {
              failed.push({
                path: item.path,
                detail: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
        if (dynamicSkipAdded) {
          skipped.sort((a, b) => compareEnginePaths(a.path, b.path));
        }
        return {
          agentRunId,
          correlationId: restored.length > 0 ? correlationId : null,
          truncated: plan.truncated,
          restored,
          skipped,
          failed,
        };
      });
    },

    undoAcceptedAppResponse(input, author) {
      return enqueueResult("remove app response", async () => {
        refuseCallerOperationId(input.requestId);
        const engine = await engineStore(),
          versionId = await activeVersionIdOf(engine);
        if (versionId !== input.versionId) return { status: "conflict" as const };
        await engine.flushCapture?.();
        const creation = await engine.getMoment({ workspaceId, momentId: input.momentId }),
          creator = creation?.authors?.length === 1 ? creation.authors[0] : undefined;
        if (
          !creation ||
          creation.workspaceId !== workspaceId ||
          creation.objectId !== input.objectId ||
          creation.versionId !== versionId ||
          creation.operation !== "write" ||
          creation.syncRecordOnly ||
          creation.payload.before !== null ||
          creation.path !== input.path ||
          creation.path !== `${input.collectionPath}/${input.acceptanceId}.md` ||
          creator?.kind !== "public" ||
          creator.principalId !== input.publicPrincipalId ||
          creator.grantId !== input.grantId
        )
          return { status: "conflict" as const };
        let page = await engine.listMoments({
          workspaceId,
          versionId,
          objectId: input.objectId,
          limit: 100,
        });
        const lastKnownPath = page.moments[0]?.path ?? input.path;
        let previous = page.moments.find(
          (moment) =>
            moment.operation === "delete" && moment.metadata.correlationId === input.requestId,
        );
        while (!previous && page.nextBeforeMomentOrder !== null) {
          page = await engine.listMoments({
            workspaceId,
            versionId,
            objectId: input.objectId,
            limit: 100,
            beforeMomentOrder: page.nextBeforeMomentOrder,
          });
          previous = page.moments.find(
            (moment) =>
              moment.operation === "delete" && moment.metadata.correlationId === input.requestId,
          );
        }
        const paths = [
          ...new Set([input.path, lastKnownPath, ...(previous ? [previous.path] : [])]),
        ];
        const resolved = await engine.resolveFiles({
          workspaceId,
          versionId,
          targets: [{ objectId: input.objectId }, ...paths.map((path) => ({ path }))],
        });
        const current = resolved.results[0]?.status === "found" ? resolved.results[0] : undefined;
        const pathPresent = new Map(
          paths.map((path, index) => [path, resolved.results[index + 1]?.status === "found"]),
        );
        // A completed retry must never remove an object the owner restored later.
        if (previous && current) return { status: "deleted" as const, momentId: previous.id };
        if (previous && !current) {
          if (pathPresent.get(previous.path))
            return { status: "deleted" as const, momentId: previous.id };
          const deleted = await engine.getMoment({ workspaceId, momentId: previous.id });
          const disk = await readDiskTextState(rootPath, previous.path);
          if (disk.kind === "text") {
            if (!deleted?.payload.before || deleted.payload.before.text !== disk.text)
              return { status: "conflict" as const };
            await materialize([{ kind: "delete", path: previous.path }], await readPolicyForTask());
          } else if (disk.kind !== "absent") return { status: "conflict" as const };
          return { status: "deleted" as const, momentId: previous.id };
        }
        if (!current) {
          for (const path of new Set([input.path, lastKnownPath])) {
            if (
              !pathPresent.get(path) &&
              (await readDiskTextState(rootPath, path)).kind !== "absent"
            )
              return { status: "conflict" as const };
          }
          return { status: "already-absent" as const };
        }
        if (
          !current.path.startsWith(input.collectionPath + "/") ||
          current.path.slice(input.collectionPath.length + 1).includes("/")
        )
          return { status: "conflict" as const };
        const policy = await readPolicyForTask(),
          path = current.path;
        const disk = await readDiskTextState(rootPath, path);
        if (disk.kind !== "text") return { status: "conflict" as const };
        const snapshot = await engine.readTextFile({ workspaceId, versionId, path });
        if (!snapshot || snapshot.objectId !== input.objectId || snapshot.text !== disk.text)
          return { status: "conflict" as const };
        try {
          const result = await engine.deleteTextFile({
            workspaceId,
            versionId,
            path,
            expectedObjectId: input.objectId,
            requestId: input.requestId,
            metadata: {
              origin: "api",
              summary: "Removed app response",
              correlationId: input.requestId,
            },
            ...(author ? { author } : {}),
          });
          await materialize([{ kind: "delete", path }], policy);
          return { status: "deleted" as const, momentId: result.moment.id };
        } catch (error) {
          const reason =
            error && typeof error === "object"
              ? "code" in error
                ? error.code
                : "message" in error
                  ? error.message
                  : undefined
              : undefined;
          if (
            reason === "object-identity-mismatch" ||
            reason === "file-not-found" ||
            reason === "live-document-binding-active" ||
            reason === "live-page-owned"
          )
            return { status: "conflict" as const };
          throw error;
        }
      });
    },

    resolveFileForPath,

    async notVersioned(listFiles) {
      // A version switch queued ahead decides where the change lands. The
      // change itself queues behind it, so the wait costs nothing on Main.
      await chain;
      const engine = await engineStore();
      const versionId = await activeVersionIdOf(engine);
      // Main tracks every file it can, so there the disk is never read.
      if (versionId === ENGINE_MAIN_VERSION_ID) return null;
      // A file saved a moment ago then reads as tracked.
      await engine.flushCapture?.();
      const files = await listFiles();
      if (files.length === 0) return [];
      // A few files resolve by path. Past that, one listing of the version
      // takes fewer engine calls than resolving each file.
      let untracked: string[];
      if (files.length > MAX_FILE_RESOLVE_TARGETS * 4) {
        const tracked = new Set(
          (await listTextFileMetadata(engine, versionId)).map((file) => file.path),
        );
        untracked = files.filter((file) => !tracked.has(file));
      } else {
        const results = await resolveEngineFileTargets(
          engine,
          workspaceId,
          files.map((path) => ({ path })),
          undefined,
          versionId,
        );
        untracked = files.filter((_, index) => results[index]?.status !== "found");
      }
      // Protected files, such as .env, follow each version in the secret store.
      // A store that can't answer leaves them to be asked about.
      if (!untracked.some(isSecretPath)) return untracked;
      const secrets = new Set(
        (
          await secretStoreFor()
            .listSecretFiles({ workspaceId, versionId })
            .catch(() => [])
        ).map((stat) => stat.path),
      );
      return untracked.filter((file) => !secrets.has(file));
    },

    async fileObjectIdForPath(path) {
      return (await resolveFileForPath(path))?.objectId ?? null;
    },

    async captureUnreported() {
      await chain;
      await (await engineStore()).reconcileCapture?.();
    },

    async filePathForObjectId(objectId) {
      await chain;
      const engine = await engineStore();
      const [file] = (await engine.resolveFiles({ workspaceId, targets: [{ objectId }] })).results;
      return file?.status === "found" ? file.path : null;
    },

    writeGeneratedTextFile(input) {
      return enqueueResult("write generated text", async () => {
        const path = assertGeneratedMarkdownPath(input.path);
        const observedBytes = Buffer.byteLength(input.text, "utf8");
        if (observedBytes > MAX_DESKTOP_CAPTURE_TEXT_BYTES) {
          throw new Error(
            `Generated Markdown exceeds the in-band write limit: limit ${MAX_DESKTOP_CAPTURE_TEXT_BYTES} bytes, observed ${observedBytes} bytes: ${path}.`,
          );
        }
        if (input.recoverExistingText) {
          // Recovery may only replace an owned projection with another text
          // carrying the same durable identity; otherwise the next crash
          // retry would lose its proof of ownership.
          assertGeneratedTextRecoveryIdentity(path, input.text, input.recoverExistingText);
        }
        await settleAndCloseLiveYDocSessions(
          (candidate) => candidate === path,
          "Saved latest edits before refreshing generated content",
        );
        const policy = await readPolicyForTask();
        assertEngineWritablePath(path, policy);
        const engine = await engineStore();
        const versionId = await activeVersionIdOf(engine);
        let current = await engine.readTextFile({ workspaceId, versionId, path });
        if (current?.contentKind === "binary") {
          throw new Error(`Generated Markdown cannot replace a binary file: ${path}`);
        }
        if (
          (input.createOnly && (input.expectedObjectId || input.recoverExistingText)) ||
          (input.expectedObjectId && input.recoverExistingText)
        ) {
          throw new Error(
            "The document save request has conflicting options: createOnly, expectedObjectId, or recoverExistingText.",
          );
        }
        if (input.createOnly && current) {
          throw new Error(`Generated Markdown destination already exists: ${path}`);
        }
        if (input.expectedObjectId) {
          if (!current || current.objectId !== input.expectedObjectId) {
            throw new Error(`Generated Markdown identity no longer matches: ${path}`);
          }
        } else if (input.recoverExistingText && current) {
          assertGeneratedTextRecoveryIdentity(path, current.text, input.recoverExistingText);
        } else if (current && current.text !== input.text) {
          // First creation may be retried after a crash, but it may not adopt
          // and overwrite an unrelated tracked file merely because the path
          // happens to collide.
          throw new Error(`Generated Markdown destination already exists: ${path}`);
        }

        const disk = await readDiskTextState(rootPath, path);
        if (input.createOnly && disk.kind !== "absent") {
          throw new Error(`Generated Markdown destination already exists on disk: ${path}`);
        }
        if (
          disk.kind === "binary" ||
          disk.kind === "untracked-content" ||
          disk.kind === "unreadable"
        ) {
          throw new Error(`Generated Markdown cannot safely replace the file on disk: ${path}`);
        }
        if (input.recoverExistingText && disk.kind === "text") {
          assertGeneratedTextRecoveryIdentity(path, disk.text, input.recoverExistingText);
        }
        if (
          !current &&
          !input.recoverExistingText &&
          disk.kind === "text" &&
          disk.text !== input.text
        ) {
          throw new Error(`Generated Markdown destination already exists on disk: ${path}`);
        }

        const metadata: ActorNeutralWriteMetadata = input.metadata ?? {
          origin: "api",
          summary: `Updated generated ${pathBasename(path)}`,
          correlationId: `generated-write-${createId()}`,
        };
        // Preserve a manually edited disk preimage in history before the
        // canonical generated copy replaces it. This never grants that edit
        // authority over the chat source; it only keeps recovery honest.
        if (
          disk.kind === "text" &&
          disk.text !== current?.text &&
          (Boolean(current) || Boolean(input.recoverExistingText))
        ) {
          await writeIfChanged(engine, versionId, path, disk, {
            origin: "local-file",
            summary: `Saved edits before refreshing ${pathBasename(path)}`,
            correlationId: metadata.correlationId,
          });
          current = await engine.readTextFile({ workspaceId, versionId, path });
        }

        let changed = false;
        if (!current || current.text !== input.text) {
          const written = await engine.writeTextFile({
            workspaceId,
            versionId,
            path,
            text: input.text,
            publish: true,
            metadata,
          });
          requirePublishedWrite(path, written);
          current = written.snapshot;
          changed = true;
        }
        if (!changed && (disk.kind !== "text" || disk.text !== input.text)) {
          await materialize([{ kind: "write", path, text: input.text }], policy);
          changed = true;
        }
        if (!current) throw new Error(`Generated Markdown did not materialize: ${path}`);
        return { path, objectId: current.objectId, changed };
      });
    },

    checkGeneratedTextArchive,
    generatedTextArchiveMoved,

    archiveGeneratedTextFile(input) {
      return enqueueResult("archive generated text", async () => {
        const fromPath = assertGeneratedMarkdownPath(input.fromPath);
        const toPath = assertGeneratedMarkdownPath(input.toPath);
        if (fromPath === toPath) {
          throw new Error("Generated Markdown archive destination must be different.");
        }
        if (Boolean(input.expectedObjectId) === Boolean(input.recoverExistingText)) {
          throw new Error(
            "The document archive request requires exactly one of expectedObjectId or recoverExistingText.",
          );
        }
        await checkGeneratedTextArchive(fromPath);
        await settleAndCloseLiveYDocSessions(
          (candidate) => candidate === fromPath || candidate === toPath,
          "Saved latest edits before archiving generated content",
        );
        const policy = await readPolicyForTask();
        assertEngineWritablePath(fromPath, policy);
        assertEngineWritablePath(toPath, policy);
        const engine = await engineStore();
        const versionId = await activeVersionIdOf(engine);
        let source = await engine.readTextFile({ workspaceId, versionId, path: fromPath });
        let destination = await engine.readTextFile({ workspaceId, versionId, path: toPath });

        if (!source && !destination && input.recoverExistingText) {
          // A pre-delta projection may exist only on disk because no engine
          // object had been created yet. Capture exactly one marker-validated
          // side before continuing through the normal identity-preserving
          // archive path. Two present paths are ambiguous and fail below.
          const sourceDisk = await readDiskTextState(rootPath, fromPath);
          const destinationDisk = await readDiskTextState(rootPath, toPath);
          const recoverPath =
            sourceDisk.kind === "text" && destinationDisk.kind === "absent"
              ? fromPath
              : sourceDisk.kind === "absent" && destinationDisk.kind === "text"
                ? toPath
                : undefined;
          const recoverDisk = recoverPath === fromPath ? sourceDisk : destinationDisk;
          if (recoverPath && recoverDisk.kind === "text") {
            assertGeneratedTextRecoveryIdentity(
              recoverPath,
              recoverDisk.text,
              input.recoverExistingText,
            );
            await writeIfChanged(engine, versionId, recoverPath, recoverDisk, {
              origin: "local-file",
              summary: `Recovered generated ${pathBasename(recoverPath)}`,
              correlationId: `generated-recovery-${createId()}`,
            });
            source = await engine.readTextFile({ workspaceId, versionId, path: fromPath });
            destination = await engine.readTextFile({ workspaceId, versionId, path: toPath });
          }
        }

        if (!source) {
          // Crash-retry/idempotency: the engine rename already completed.
          if (!destination) {
            throw new Error(`Generated Markdown archive source is unavailable: ${fromPath}`);
          }
          if (destination.contentKind === "binary") {
            throw new Error(`Generated Markdown archive is unexpectedly binary: ${toPath}`);
          }
          if (input.expectedObjectId && destination.objectId !== input.expectedObjectId) {
            throw new Error(`Generated Markdown archive source is unavailable: ${fromPath}`);
          }
          if (input.recoverExistingText) {
            assertGeneratedTextRecoveryIdentity(
              toPath,
              destination.text,
              input.recoverExistingText,
            );
          }
          const sourceDisk = await readDiskTextState(rootPath, fromPath);
          const destinationDisk = await readDiskTextState(rootPath, toPath);
          if (input.recoverExistingText && sourceDisk.kind === "text") {
            assertGeneratedTextRecoveryIdentity(
              fromPath,
              sourceDisk.text,
              input.recoverExistingText,
            );
          }
          if (input.recoverExistingText && destinationDisk.kind === "text") {
            assertGeneratedTextRecoveryIdentity(
              toPath,
              destinationDisk.text,
              input.recoverExistingText,
            );
          }
          if (
            sourceDisk.kind === "binary" ||
            sourceDisk.kind === "untracked-content" ||
            sourceDisk.kind === "unreadable" ||
            (!input.recoverExistingText &&
              sourceDisk.kind === "text" &&
              sourceDisk.text !== destination.text)
          ) {
            throw new Error(
              `Generated Markdown archive source changed before recovery: ${fromPath}`,
            );
          }
          if (
            destinationDisk.kind === "binary" ||
            destinationDisk.kind === "untracked-content" ||
            destinationDisk.kind === "unreadable"
          ) {
            throw new Error(`Generated Markdown archive cannot repair its disk copy: ${toPath}`);
          }
          let published = false;
          if (destinationDisk.kind === "text" && destinationDisk.text !== destination.text) {
            const canonical = destination.text;
            await writeIfChanged(engine, versionId, toPath, destinationDisk, {
              origin: "local-file",
              summary: `Saved edits before repairing ${pathBasename(toPath)}`,
            });
            const repaired = await engine.writeTextFile({
              workspaceId,
              versionId,
              path: toPath,
              text: canonical,
              publish: true,
              metadata: input.metadata ?? {
                origin: "api",
                summary: `Repaired archived ${pathBasename(toPath)}`,
              },
            });
            requirePublishedWrite(toPath, repaired);
            published = true;
            destination = repaired.snapshot;
          }
          await materialize(
            [
              ...(published
                ? []
                : [{ kind: "write" as const, path: toPath, text: destination.text }]),
              { kind: "delete", path: fromPath },
            ],
            policy,
          );
          return {
            fromPath,
            path: toPath,
            objectId: destination.objectId,
            changed: false,
          };
        }

        if (
          source.contentKind === "binary" ||
          (input.expectedObjectId && source.objectId !== input.expectedObjectId)
        ) {
          throw new Error(`Generated Markdown identity no longer matches: ${fromPath}`);
        }
        if (input.recoverExistingText) {
          assertGeneratedTextRecoveryIdentity(fromPath, source.text, input.recoverExistingText);
        }
        if (destination) {
          throw new Error(`Generated Markdown archive destination already exists: ${toPath}`);
        }
        const sourceDisk = await readDiskTextState(rootPath, fromPath);
        const destinationDisk = await readDiskTextState(rootPath, toPath);
        if (input.recoverExistingText && sourceDisk.kind === "text") {
          assertGeneratedTextRecoveryIdentity(fromPath, sourceDisk.text, input.recoverExistingText);
        }
        if (
          sourceDisk.kind === "binary" ||
          sourceDisk.kind === "untracked-content" ||
          sourceDisk.kind === "unreadable" ||
          destinationDisk.kind !== "absent"
        ) {
          throw new Error("Generated Markdown archive paths are not safe to replace.");
        }

        const metadata: ActorNeutralWriteMetadata = input.metadata ?? {
          origin: "api",
          summary: `Archived ${pathBasename(fromPath)}`,
          correlationId: `generated-archive-${createId()}`,
        };
        const canonical = source.text;
        if (sourceDisk.kind === "text" && sourceDisk.text !== canonical) {
          await writeIfChanged(engine, versionId, fromPath, sourceDisk, {
            origin: "local-file",
            summary: `Saved edits before archiving ${pathBasename(fromPath)}`,
            correlationId: metadata.correlationId,
          });
          const repaired = await engine.writeTextFile({
            workspaceId,
            versionId,
            path: fromPath,
            text: canonical,
            publish: true,
            metadata: {
              ...metadata,
              summary: `Restored generated ${pathBasename(fromPath)} before archive`,
            },
          });
          requirePublishedWrite(fromPath, repaired);
          source = await engine.readTextFile({ workspaceId, versionId, path: fromPath });
          if (!source) throw new Error(`Generated Markdown disappeared: ${fromPath}`);
        }
        const renamed = await engine.renameTextFile({
          workspaceId,
          versionId,
          fromPath,
          toPath,
          metadata,
        });
        // Destination-first ensures a partial failure never leaves the user
        // with no readable copy. A retry recognizes the completed engine
        // rename above and repairs/removes the remaining disk path.
        await materialize(
          [
            { kind: "write", path: toPath, text: renamed.after.text },
            { kind: "delete", path: fromPath },
          ],
          policy,
        );
        return {
          fromPath,
          path: toPath,
          objectId: renamed.object.id,
          changed: true,
        };
      });
    },

    async checkFolderMove(folder) {
      const engine = await engineStore();
      const versionId = await activeVersionIdOf(engine);
      try {
        await engine.checkMove({ workspaceId, versionId, path: folder, change: "moveFolder" });
      } catch (error) {
        throw moveRefusal(error, folder, true) ?? error;
      }
    },

    async checkPageMove(path) {
      const engine = await engineStore();
      const versionId = await activeVersionIdOf(engine);
      try {
        await engine.checkMove({ workspaceId, versionId, path, change: "movePage" });
      } catch (error) {
        throw moveRefusal(error, path, false) ?? error;
      }
    },

    beginFileRename(fromPath, toPath, folder = false) {
      // Held from the vacate until the finisher reports the outcome, so a debt
      // registered inside the window cannot settle an endpoint mid-move.
      // Opened after the drain below, never before: the drain's own
      // payment is the one payment this move needs to land.
      let closeRemovalWindow: () => void = () => undefined;
      return enqueueResult("prepare rename", async () => {
        const engine = await engineStore();
        const versionId = await activeVersionIdOf(engine);
        const ensureMoveAllowed = async (): Promise<void> => {
          try {
            await engine.checkMove({
              workspaceId,
              versionId,
              path: fromPath,
              change: folder ? "moveFolder" : "movePage",
            });
          } catch (error) {
            throw moveRefusal(error, fromPath, folder) ?? error;
          }
        };
        await ensureMoveAllowed();
        // Prefix, not just exact endpoint: this method also serves directory
        // moves, so a live session or a detached debt for `dir/note.md`
        // rides a move of `dir`. Left unvacated/undrained, either can
        // materialize or reopen the moved-away child path mid-move. The
        // delete seam applies the same prefix rule to its own path. Both the
        // vacate right below and the debt drain further down share this one
        // match.
        const isSourceSide = (candidate: string): boolean => pathIsAtOrUnder(candidate, fromPath);
        const endpointMatch = (candidate: string): boolean =>
          isSourceSide(candidate) || pathIsAtOrUnder(candidate, toPath);
        // A live Y.Doc session over either endpoint (or child) is vacated
        // first, ahead of the detached-debt drain below. A
        // session recovering a stood-down path (reopened, per every
        // stand-down's own instruction) proves nothing by merely existing —
        // only a real settle does — so it needs its chance to settle here,
        // on the chain, before the drain reads whatever marker it left
        // behind. Without this order, reopening and immediately renaming
        // would refuse on a marker the session was about to clear itself.
        //
        // Required regardless: a live session over
        // either endpoint must be flushed + released before the file moves,
        // or a later settle would write the old path, resurrecting the
        // moved-from file / orphaning the object. Vacate first (a teardown
        // failure fails the rename).
        await settleAndCloseLiveYDocSessions(endpointMatch, "Saved latest edits before renaming");
        // A detached locked-write debt is another live thing a rename must
        // vacate. Its session is gone, so the vacate above cannot see it,
        // and without this drain the rename would read the stale pre-lock
        // artifact, record old bytes, and leave the retry targeting the
        // moved-from path. We are on the chain, so nothing interleaves with
        // the payment.
        //
        // The payment must prove it landed. It also resolves when it only
        // re-armed against a still-held lock, and proceeding there would
        // commit the stale artifact through writeIfChanged, replacing the
        // canonical Y.Doc head with pre-lock text, which the finisher's path
        // rollback cannot undo. The registry is the proof: a debt still
        // named after the payment did not land, so the rename refuses and
        // the debt survives for the retry ladder.
        //
        // Absence still means paid. A stood-down debt on the source refuses
        // the rename, below. One on the destination is left alone and never
        // cancelled here: cancelling before the disk move runs would destroy
        // the marker for a move that can still fail. `movePath` never
        // overwrites an existing destination (workspaceFiles.ts,
        // `destExists`), and an externally removed destination clears
        // through the watcher's own delete-cancel.
        await payDebtsBeforeMove(fromPath, endpointMatch, isSourceSide);
        // The drain above sees only the debts that exist NOW. The filesystem
        // move runs off this chain, after the finisher is handed back, so an
        // open of the source can land on the chain inside that window, meet
        // the lock, and register a debt the drain never saw. Left armed, its
        // ladder reopens the moved-from path and recreates the file the user
        // just moved away — the same hole the delete seam had.
        //
        // Cancel, not retarget. Retargeting is tempting: the write belongs to
        // the object, and the object now lives at `toPath`. But it is only
        // sound when the ENGINE rename ran, and this seam also serves folder
        // moves, binary files and untracked paths, where the destination is
        // not this debt's object at all — writing this lineage's text there
        // would be the clobber inverted. Cancelling is safe in every case and
        // loses nothing durable: the edits stay in the object's lineage, which
        // is where a moved document's text lives anyway.
        //
        // The residual, stated rather than hidden: the artifact at the
        // destination can stay stale until the document is reopened. Making
        // the pending write follow the file is a retarget feature, not this
        // fence.
        const cancelDebtsRegisteredDuringTheMove = (): void => {
          cancelSuspendedDebts(suspendDetachedDebts(endpointMatch), `a move of ${fromPath}`);
        };
        // Cancelling those entries is not the same as stopping the write they
        // authorise: it runs off the chain, after the disk move, and a payment
        // already parked in its settle RPC sails past it. The window
        // stops them from starting for as long as the move is unfinished.
        closeRemovalWindow = openRemovalWindow({
          match: endpointMatch,
          operation: "move",
          inProgress: `dohc is still moving ${fromPath}.`,
        });
        // A handoff can finish while its session is closing. Recheck before
        // handing a disk move to the caller, including the folder fallback.
        await ensureMoveAllowed();
        const policy = await readPolicyForTask();
        // THE OUTCOME, then the window — the one rule every finisher here
        // follows. It serves both moves that leave nothing to undo: the ones
        // the engine rename declined (folders, binary, untracked — the disk
        // move still happens, so they still need the fence) and the ones that
        // succeeded.
        const finishWithoutRollback: WorkspaceEngineRenameFinisher = async (ok: boolean) => {
          if (ok) cancelDebtsRegisteredDuringTheMove();
          closeRemovalWindow();
        };
        // Only a clean single-file rename between two engine-owned text paths
        // goes through the engine rename (preserving the stable object id);
        // everything else falls back to the watcher's delete+write capture.
        if (!policyTracksPath(fromPath, policy) || !policyTracksPath(toPath, policy)) {
          return finishWithoutRollback;
        }
        const toCheck = validateUserWritePath(toPath);
        if (!toCheck.ok || toCheck.normalized !== toPath) {
          return finishWithoutRollback;
        }
        const disk = await readDiskTextState(rootPath, fromPath);
        if (disk.kind !== "text") return finishWithoutRollback;
        try {
          // Sync the latest disk content first so the rename moment carries
          // exactly what moves on disk.
          await writeIfChanged(engine, versionId, fromPath, disk, {
            origin: "local-file",
            summary: "Saved latest edits",
          });
          await engine.renameTextFile({
            workspaceId,
            versionId,
            fromPath,
            toPath,
            metadata: {
              origin: "local-file",
              summary: `Renamed ${fromPath} to ${toPath}`,
            },
          });
        } catch (error) {
          const refusal = liveDocumentMutationRefusal(error, fromPath, "move");
          if (refusal) throw refusal;
          // Other engine refusals can fall back to the watcher's capture.
          onError(`prepare rename of ${fromPath}`, error);
          return finishWithoutRollback;
        }
        const cancel = registerExpectedEngineEvents([{ path: fromPath }]);
        return async (ok: boolean) => {
          // A move that landed has nothing to undo, so it ends exactly like
          // one the engine never recorded.
          if (ok) return finishWithoutRollback(true);
          cancel();
          // The disk move failed after the engine recorded the rename: rename
          // back so engine state keeps mirroring the folder. Forward history —
          // both rename moments stay visible.
          //
          // THE WINDOW SPANS THE ROLLBACK. Closing it here only appends the
          // rollback to the chain, and whatever is already queued runs first —
          // against an engine whose object sits at toPath while the file is
          // still at fromPath. A payment released into that gap settles
          // fromPath against an identity that is about to stop existing. The
          // move is not over until its engine state is back, so neither is the
          // window.
          try {
            await enqueueResult("rename rollback", async () => {
              await engine.renameTextFile({
                workspaceId,
                versionId,
                fromPath: toPath,
                toPath: fromPath,
                metadata: {
                  origin: "local-file",
                  summary: `Rename of ${fromPath} did not complete`,
                },
              });
            });
          } catch (error) {
            onError("rename rollback", error);
          } finally {
            // A rollback that failed leaves the engine mid-move, but holding
            // the window past that would silence these paths' debts for good.
            // Close it either way; the trace above is what says the engine and
            // the folder disagree.
            closeRemovalWindow();
          }
        };
      }).catch((error: unknown) => {
        // Unlike the delete seam, this one still reads policy, opens the
        // engine and touches disk after the window opens. A throw there hands
        // the caller no finisher, and a leaked window silences these
        // endpoints' debts for the workspace's lifetime.
        closeRemovalWindow();
        throw error;
      });
    },

    onDurableLocalChange(handler) {
      if (stopped || shuttingDown) return () => {};
      durableLocalListeners.add(handler);
      return () => {
        durableLocalListeners.delete(handler);
      };
    },
    get shuttingDown() {
      return shuttingDown || stopped;
    },
    runRelaySync(task) {
      return enqueueResult("relay sync", async () => {
        // A joined daemon can pull before any capture task has opened the
        // versioned store. The incoming moments target `main`, so create that
        // version before the relay applies them.
        const engine = await engineStore();
        const materializePage: MaterializeRelayPullPage = async (changed) => {
          if (changed.length === 0) return;
          // Policy and active-version reads only when there is disk work: a
          // quiescent relay tick does not need either one.
          const policy = await readPolicyForTask();
          const activeVersionId = await activeVersionIdOf(engine);
          const materializations: MaterializeOperation[] = [];
          let locked: boolean | undefined;
          for (const change of changed) {
            // A failed disk materialization leaves the relay cursor behind.
            // If the user switches versions before the retry, the redelivered
            // path still belongs to the version that produced it. Never read
            // from or delete the newly active version's disk projection.
            if (change.versionId !== activeVersionId) continue;
            if (change.operation === "delete") {
              materializations.push({
                kind: "delete",
                path: change.path,
                ...(change.contentKind === "secret" ? { protected: true } : {}),
              });
              continue;
            }
            if (change.contentKind === "secret") {
              locked ??= !(await secretKeyFileExists());
              if (locked) continue;
              const materialized = await secretStoreFor().materializeSecretFile({
                workspaceId,
                versionId: change.versionId,
                path: change.path,
              });
              if (!materialized.present) {
                throw new Error(`Protected content for ${change.path} is no longer available.`);
              }
              materializations.push({
                kind: "write",
                path: change.path,
                text: materialized.text,
                protected: true,
              });
              continue;
            }
            if (change.contentKind === "binary") {
              const bytes = await engine.readBinaryFile({
                workspaceId,
                versionId: activeVersionId,
                path: change.path,
              });
              if (!bytes) {
                throw new Error(`Binary content for ${change.path} is no longer available.`);
              }
              materializations.push({ kind: "write-binary", path: change.path, bytes });
              continue;
            }
            const snapshot = await engine.readTextFile({
              workspaceId,
              versionId: change.versionId,
              path: change.path,
            });
            if (!snapshot) continue;
            materializations.push(await materializeWriteForSnapshot(engine, snapshot));
          }
          const heads: { path: string; diskSha256: string | null }[] = [];
          await materialize(materializations, policy, "unrecorded", heads);
          if (heads.length) {
            await engine.materializeHeads(heads).catch((error: unknown) => {
              const target = heads.length === 1 ? heads[0]!.path : `${heads.length} files`;
              throw new Error(`Could not update ${target} on disk: ${errorMessage(error)}`, {
                cause: error,
              });
            });
          }
          if (locked !== undefined) options.onProtectedFilesLocked?.(locked);
          // The daemon watcher must manifest the pulled disk state before the
          // caller can make its next edit. Otherwise a fast local edit can
          // coalesce with this materialization as the path's first sight, and
          // capture correctly refuses to claim the foreign sync head.
          await engine.reconcileCapture?.();
        };
        return await task(materializePage);
      });
    },

    restoreLockedProtectedFiles() {
      return enqueueResult("restore locked protected files", async () => {
        if (!(await secretKeyFileExists())) return;
        const engine = await engineStore();
        const policy = await readPolicyForTask();
        const activeVersionId = await activeVersionIdOf(engine);
        const absent: MaterializeOperation[] = [];
        for (const operation of await planSecretMaterialization(activeVersionId, activeVersionId))
          if (operation.kind === "write" && !(await presentOnDisk(operation.path)))
            absent.push(operation);
        await materialize(absent, policy);
        await engine.reconcileCapture?.();
        options.onProtectedFilesLocked?.(false);
      });
    },

    flush() {
      if (captureWaitAbort.signal.aborted) {
        return Promise.reject(captureWaitAbort.signal.reason);
      }
      return enqueueResult("flush capture", async () => {
        const engine = await engineStore();
        await drainPendingCollectionAdoptions(engine);
        await engine.flushCapture?.();
        await drainPendingCollectionAdoptions(engine);
      });
    },

    async stop() {
      // Everything already enqueued (including the watcher's final settled
      // batch) still runs; only new work is refused.
      stopped = true;
      durableLocalListeners.clear();
      ydocOpenAbort.abort();
      if (daemonCaptureHealthTimer !== null) {
        clearTimeout(daemonCaptureHealthTimer);
        daemonCaptureHealthTimer = null;
      }
      await chain;
      await discardObsoleteDrafts();
      try {
        if (store) {
          try {
            await drainPendingCollectionAdoptions(store);
            // Normal stop captures the last disk edits. Explicit shutdown
            // cancels convergence before session retirement and skips this wait.
            if (!captureWaitAbort.signal.aborted) await store.flushCapture?.();
          } catch (error) {
            // A refused store was never opened, so nothing is pending in
            // it. Failing the stop here would block the move-aside rebuild,
            // which closes the capture first. Quit abandons a store whose
            // workspace never finished opening for the same reason.
            const cancelled =
              (captureWaitAbort.signal.aborted && error === captureWaitAbort.signal.reason) ||
              error instanceof EngineWorkspaceShuttingDownError;
            if (!cancelled && engineStoreRefusalOf(error) === null) throw error;
          }
        }
      } finally {
        captureWaitAbort.abort();
        admittedCaptureWaitAbort.abort(captureWaitAbort.signal.reason);
        await releaseRetainedCollectionAdoptionProviders(new Set());
        // App quit may abandon a dead generation's retained release obligation:
        // the daemon process exits immediately afterward and releases every
        // workspace/session lease. Interactive lifecycle operations never use
        // this force-drop path; they must converge through closeEntry first.
        // Release every store this capture owns, so repeated workspace
        // switches never accumulate session leases or SQLite handles. An
        // injected store belongs to its creator and is left open. A degraded
        // daemon flush must not strand either close.
        if (!options.store && store) {
          await store.close().catch(() => undefined);
        }
        if (!options.secretStore && secretStore) {
          await secretStore.close().catch(() => undefined);
        }
      }
    },
  };
}
