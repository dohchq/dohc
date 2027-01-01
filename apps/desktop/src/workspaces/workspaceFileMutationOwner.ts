import type { RecordShareMove } from "./workspaceShareMoves";
import { SaveOfficeCopyPayload } from "../ipc/contracts/files";
import { checkOfficePackage, officeDestination } from "./officeCopy";
import { duplicateWorkspaceFile } from "./workspaceDuplicate";
import { DuplicateWorkspaceFilePayload, DuplicateWorkspaceFileResult } from "../ipc/bridgeContract";
import { createHash, randomUUID } from "node:crypto";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import {
  MAX_VERSIONED_BINARY_FILE_BYTES,
  VersionedTextStoreError,
} from "@dohc/workspace-contracts/engine";

import {
  CreateWorkspaceFilePayload,
  CreateWorkspaceFileResult,
  CreateWorkspaceFolderPayload,
  DeleteWorkspacePathPayload,
  DeleteWorkspacePathResult,
  UndoHistoryOperationPayload,
  ReadHistoryOperationPayload,
  ReadHistoryOperationResult,
  MoveWorkspacePathPayload,
  MoveWorkspacePathResult,
  WriteWorkspaceAssetPayload,
  WriteWorkspaceTextPayload,
  WriteWorkspaceTextResult,
} from "../ipc/bridgeContract";
import { refuseMoveAcrossShareMount } from "./shareMounts";
import {
  type ShareViewFileChangeOutcome,
  type ShareViewFileChangeValue,
  type ShareViewFiles,
} from "./shareViewFiles";
import { shareMountRegistryIsPresent, storedShareMounts } from "./shareViewFilesTarget";
import { shareViewIsPresent } from "./shareViewMarker";
import {
  SHARE_VIEW_EMPTY_FOLDER_REFUSAL,
  workspaceWriteRefusal,
  writableLocalHome,
} from "./shareWriteGate";
import {
  normalizeWorkspaceImageAssetPath,
  prepareWorkspaceFileRead,
  resolveWorkspaceFile,
  resolveWorkspaceMaterializePath,
  withExclusiveWorkspaceOperation,
  readCurrentContentHash,
  refuseSaveOverNonUtf8,
  withOrderedWorkspaceTargetPathInLease,
  withStaleSensitiveWorkspaceOperation,
  writeWorkspaceAssetInLease,
  writeWorkspaceText,
  writeWorkspaceTextInTurn,
} from "./workspaceAssets";
import {
  AuthoredTextChangedError,
  AuthoredVersionChangedError,
  CaptureNotReadyError,
  EngineWritePolicyError,
  requirePublishedWrite,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import { historyPathAdmission, readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";
import type { LocalPersonAuthor } from "./desktopRecordEdits";
import {
  readWorkspaceHistoryOperation,
  undoWorkspaceHistoryOperation,
  type OperationHistory,
} from "./workspaceHistoryOperations";
import { beginPendingRecovery, type DeleteUndoResult } from "./workspaceDeleteRecovery";
import {
  assertMoveDocumentKind,
  deleteWorkspacePathByHand,
  moveWorkspacePathByHand,
} from "./workspaceFileMoves";
import {
  createFile,
  createFolder,
  normalizeWorkspaceMovePaths,
  prepareNewFile,
} from "./workspaceFiles";

type WorkspaceFileMutationIpcHandler<Event, Result = void> = (
  event: Event,
  payload: unknown,
) => Promise<Result>;

/** What a caller checks around a move, throwing to refuse it. */
export interface MoveGuard<Workspace> {
  /** Last before the move waits for the workspace's lock, so open editors can still save. */
  before(workspace: Readonly<Workspace>): Promise<void>;
  /** Once, with the lock held, right before the disk changes. */
  admit(workspace: Readonly<Workspace>): Promise<void>;
}

export interface WorkspaceFileMutationOwner<
  Event,
  Workspace extends WorkspaceFileMutationWorkspace = WorkspaceFileMutationWorkspace,
> {
  createFile: WorkspaceFileMutationIpcHandler<Event, CreateWorkspaceFileResult>;
  createFolder: WorkspaceFileMutationIpcHandler<Event, CreateWorkspaceFileResult>;
  duplicateFile: WorkspaceFileMutationIpcHandler<
    Event,
    import("zod").infer<typeof DuplicateWorkspaceFileResult>
  >;
  /** `guard` can refuse a move in a workspace this computer owns. */
  movePath(
    event: Event,
    payload: unknown,
    guard?: MoveGuard<Workspace>,
  ): Promise<MoveWorkspacePathResult>;
  deletePath: WorkspaceFileMutationIpcHandler<Event, DeleteWorkspacePathResult>;
  undoHistoryOperation: WorkspaceFileMutationIpcHandler<Event, DeleteUndoResult>;
  readHistoryOperation: WorkspaceFileMutationIpcHandler<
    Event,
    import("zod").infer<typeof ReadHistoryOperationResult>
  >;
  writeText: WorkspaceFileMutationIpcHandler<Event, WriteWorkspaceTextResult>;
  writeAsset: WorkspaceFileMutationIpcHandler<Event>;
  saveOfficeCopy: WorkspaceFileMutationIpcHandler<Event, CreateWorkspaceFileResult>;
}

export interface WorkspaceFileMutationWorkspace {
  readOnly?: boolean;
  workspaceId: string;
  rootPath: string;
  shareView?: unknown;
  shareMounts?: unknown;
}

export interface WorkspaceFileMutationYDocPort {
  withDocumentUnowned<T>(authorityId: symbol, path: string, mutation: () => Promise<T>): Promise<T>;
  markDeletedUnderPath(authorityId: symbol, pathOrPrefix: string): void;
}

export interface WorkspaceFileMutationAuthority<Workspace extends WorkspaceFileMutationWorkspace> {
  readonly authorityId: symbol;
  readonly workspace: Readonly<Workspace>;
  readonly signal: AbortSignal;
  readonly capture: MutationCapture | null;
  readonly yDocSessions: WorkspaceFileMutationYDocPort;
  assertCurrent(): void;
}

type MutationCapture = Pick<
  WorkspaceEngineCapture,
  "changePathsAs" | "beginFileRename" | "writeAuthoredFile" | "withOpenVersion"
>;

function assertWritableWorkspace(workspace: WorkspaceFileMutationWorkspace): void {
  const refusal = workspaceWriteRefusal(workspace.shareView);
  if (refusal) throw new Error(refusal);
}

const targetExists = (error: unknown) =>
  error instanceof VersionedTextStoreError && error.code === "target-path-exists";

/**
 * Writes the person's file through the engine, so History credits the person
 * when the write lands and no agent run holding the workspace can claim it
 * when capture sees the file later. Answers false, having written nothing,
 * where History does not record the path or cannot take the write now; the
 * caller then writes the disk itself, as capture records the same either way.
 */
async function writeAsPerson(
  capture: MutationCapture | null,
  rootPath: string,
  absolutePath: string,
  content: string | Uint8Array,
  person: LocalPersonAuthor,
  options: {
    expectedContentHash?: string;
    expectedVersionId?: string;
    // False for a write that must go through History. Its version and content
    // conflicts stay distinct, as it can't fall back to disk.
    typedNotReady?: false;
    createOnly?: boolean;
    signal: AbortSignal;
  },
): Promise<boolean> {
  // `absolutePath` is where the caller's check resolved. The write keeps to
  // it, and the check repeats before the caller writes the disk instead.
  const path = await stillChecked(rootPath, absolutePath);
  if (!capture) return false;
  // History keeps no file over this size, so capture has nothing to credit.
  const size = typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
  if (size > MAX_VERSIONED_BINARY_FILE_BYTES) return false;
  if (!historyPathAdmission(await readWorkspaceEnginePolicy(rootPath))(path)) return false;
  try {
    const outcome = await capture.writeAuthoredFile(absolutePath, content, person, {
      typedNotReady: true,
      ...options,
      beforeWrite: async (resolvedAbsolute) => {
        if (resolvedAbsolute !== absolutePath) throw pathChanged();
      },
    });
    requirePublishedWrite(path, outcome);
    return true;
  } catch (error) {
    const notReady =
      error instanceof CaptureNotReadyError || error instanceof EngineWritePolicyError;
    // Nothing was written, and the caller may write the disk next.
    if (notReady || targetExists(error)) await stillChecked(rootPath, absolutePath);
    if (notReady) return false;
    throw error;
  }
}

async function readImage(rootPath: string, path: string): Promise<Uint8Array> {
  const source = await prepareWorkspaceFileRead(rootPath, normalizeWorkspaceImageAssetPath(path));
  // Where the path leads must be an image too.
  normalizeWorkspaceImageAssetPath(source.path);
  return (await source.readAsset()).bytes;
}

const pathChanged = () => new Error("The file path changed. Check where the path now points.");

// Answers the workspace path of a file already checked, refusing when the
// path no longer resolves where that check did.
async function stillChecked(rootPath: string, checked: string): Promise<string> {
  const target = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: checked,
    spelled: checked,
    label: "File path",
    access: "write",
  });
  if (target.resolvedAbsolute !== checked) throw pathChanged();
  return target.relative.replaceAll("\\", "/");
}

/**
 * Owns renderer-requested workspace file changes from IPC admission through
 * result validation. Callers choose a method; the owner chooses the storage
 * route, scheduler, engine coordination, and recovery path.
 */
export function createWorkspaceFileMutationOwner<
  IpcEvent,
  Workspace extends WorkspaceFileMutationWorkspace,
>(dependencies: {
  historyFor(workspace: Readonly<Workspace>): OperationHistory;
  assertTrustedSender(event: IpcEvent): void;
  withRendererWorkspaceOperation<Result>(
    event: IpcEvent,
    workspaceId: string,
    work: (authority: WorkspaceFileMutationAuthority<Workspace>) => Promise<Result>,
  ): Promise<Result>;
  shareViewFiles: Pick<ShareViewFiles, "change">;
  trashItem(path: string): Promise<void>;
  /** This computer's person, read when a request arrives. */
  localPerson(): Promise<LocalPersonAuthor>;
  notifyRenderer(workspaceId: string): void;
  onPathSetChanged?(workspaceId: string): void;
  recordShareMove?: RecordShareMove;
  /** Catches a live page, or a folder holding one, up with the server before it moves. */
  beforeMove?(workspaceId: string, storedSpelling: () => Promise<string>): Promise<void>;
  // A file in a share view was created or saved, and its change is in the
  // share view's journal. The shell answers with a direct push.
  shareViewEdited(workspaceId: string): void;
  logError(message: string, error: unknown): void;
}): WorkspaceFileMutationOwner<IpcEvent, Workspace> {
  const shareTarget = (workspace: { readonly workspaceId: string }) => ({
    kind: "standalone" as const,
    workspaceId: workspace.workspaceId,
  });

  // A committed create or save: the change is journaled, so a direct push can
  // carry it.
  const editedShareViewValue = (
    workspaceId: string,
    outcome: ShareViewFileChangeOutcome,
  ): ShareViewFileChangeValue => {
    const value = committedShareViewChangeValue(workspaceId, outcome);
    dependencies.shareViewEdited(workspaceId);
    return value;
  };

  const committedShareViewChangeValue = (
    workspaceId: string,
    outcome: ShareViewFileChangeOutcome,
  ): ShareViewFileChangeValue => {
    if (outcome.status === "committed") {
      if (outcome.projection === "pending") {
        dependencies.notifyRenderer(workspaceId);
      }
      return outcome.value;
    }
    dependencies.notifyRenderer(workspaceId);
    dependencies.logError("[desktop] shared file change did not finish cleanly", outcome);
    if (outcome.status === "partial") {
      throw new Error(
        "Part of the shared file change completed before the operation stopped. Refresh the shared view before you continue.",
      );
    }
    throw new Error(
      "dohc could not confirm whether the shared file changed. Refresh the shared view before you continue.",
    );
  };

  const structuralShareViewChangeValue = (
    workspaceId: string,
    outcome: ShareViewFileChangeOutcome,
    markWorkspaceChanged: () => void,
  ): ShareViewFileChangeValue => {
    // ShareViewFiles throws when it proves that a refusal had no canonical
    // effect. Every returned structural outcome either changed state or cannot
    // rule that out, so record it before outcome or value validation can throw.
    markWorkspaceChanged();
    return committedShareViewChangeValue(workspaceId, outcome);
  };

  const admitMutation = <Payload>(
    event: IpcEvent,
    payload: unknown,
    parse: (value: unknown) => Payload,
  ): Payload => {
    dependencies.assertTrustedSender(event);
    return parse(payload);
  };

  type MutationWork<Payload, Result> = (input: {
    input: Payload;
    workspace: Readonly<Workspace>;
    signal: AbortSignal;
    receivedShare: boolean;
    authorityId: symbol;
    capture: MutationCapture | null;
    yDocSessions: WorkspaceFileMutationYDocPort;
    assertCurrent(): void;
  }) => Promise<Result>;

  const runAdmittedMutation = <Payload extends { workspaceId: string }, Result>(
    event: IpcEvent,
    input: Payload,
    work: MutationWork<Payload, Result>,
  ): Promise<Result> =>
    dependencies.withRendererWorkspaceOperation(
      event,
      input.workspaceId,
      async (authority) =>
        await work({
          input,
          workspace: authority.workspace,
          signal: authority.signal,
          receivedShare: shareViewIsPresent(authority.workspace.shareView),
          authorityId: authority.authorityId,
          capture: authority.capture,
          yDocSessions: authority.yDocSessions,
          assertCurrent: () => authority.assertCurrent(),
        }),
    );

  const createShareViewFile = async (
    lease: Parameters<ShareViewFiles["change"]>[0],
    workspace: Readonly<WorkspaceFileMutationWorkspace>,
    path: string,
    initialText: string,
  ): Promise<string> => {
    const created = editedShareViewValue(
      workspace.workspaceId,
      await dependencies.shareViewFiles.change(lease, shareTarget(workspace), {
        kind: "create",
        path,
        initialText,
      }),
    );
    if (typeof created !== "string")
      throw new Error("Shared file create returned an invalid result.");
    return created;
  };

  return {
    createFile: async (event, payload) => {
      const request = admitMutation(event, payload, CreateWorkspaceFilePayload.parse);
      // History credits whoever asked, read before the create waits for its workspace.
      const person = await dependencies.localPerson();
      return await runAdmittedMutation(
        event,
        request,
        async ({ input, workspace, receivedShare, signal, capture }) => {
          if (receivedShare && input.expectedVersionId !== undefined)
            throw new Error("A received share cannot create a file in a workspace version.");
          if (!receivedShare) assertWritableWorkspace(workspace);
          return withStaleSensitiveWorkspaceOperation(workspace.rootPath, async (lease) => {
            const path = receivedShare
              ? await createShareViewFile(lease, workspace, input.relativePath, input.initialText)
              : await createFileAs(lease, workspace.rootPath, input, person, capture, signal);
            dependencies.onPathSetChanged?.(workspace.workspaceId);
            return CreateWorkspaceFileResult.parse({ path });
          });
        },
      );
    },

    createFolder: async (event, payload) => {
      const request = admitMutation(event, payload, CreateWorkspaceFolderPayload.parse);
      return await runAdmittedMutation(
        event,
        request,
        async ({ input, workspace, receivedShare, capture }) => {
          if (receivedShare) throw new Error(SHARE_VIEW_EMPTY_FOLDER_REFUSAL);
          assertWritableWorkspace(workspace);
          return withStaleSensitiveWorkspaceOperation(workspace.rootPath, async () => {
            const create = () =>
              createFolder(workspace.rootPath, input.relativePath, {
                exclusive: input.exclusive,
              });
            const path = await inCreateVersion(capture, input.expectedVersionId, create);
            dependencies.onPathSetChanged?.(workspace.workspaceId);
            return CreateWorkspaceFileResult.parse({ path });
          });
        },
      );
    },

    duplicateFile: async (event, payload) => {
      const request = admitMutation(event, payload, DuplicateWorkspaceFilePayload.parse);
      const person = await dependencies.localPerson();
      return runAdmittedMutation(
        event,
        request,
        async ({ input, workspace, assertCurrent, capture }) => {
          if (!capture) throw new Error("Restart dohc before duplicating this file.");
          const duplicated = DuplicateWorkspaceFileResult.parse(
            await duplicateWorkspaceFile(
              { workspace, assertCurrent },
              input.relativePath,
              person,
              capture,
            ),
          );
          dependencies.onPathSetChanged?.(workspace.workspaceId);
          return duplicated;
        },
      );
    },
    movePath: async (event, payload, guard) => {
      const request = admitMutation(event, payload, MoveWorkspacePathPayload.parse);
      const person = await dependencies.localPerson();
      let published = false;
      let resolve!: (value: MoveWorkspacePathResult) => void, reject!: (error: unknown) => void;
      const result = new Promise<MoveWorkspacePathResult>((done, failed) => {
        resolve = done;
        reject = failed;
      });
      const recording = runAdmittedMutation(
        event,
        request,
        async ({
          input,
          workspace,
          signal,
          receivedShare,
          capture,
          authorityId,
          yDocSessions,
          assertCurrent,
        }) => {
          if (!receivedShare) {
            assertWritableWorkspace(workspace);
            const history = dependencies.historyFor(workspace);
            const moved = MoveWorkspacePathResult.parse(
              await moveWorkspacePathByHand({ workspace, assertCurrent }, input, person, {
                capture,
                requestId: randomUUID(),
                trashItem: dependencies.trashItem,
                beforeMove: async (storedSpelling) => {
                  await dependencies.beforeMove?.(workspace.workspaceId, storedSpelling);
                  await guard?.before(workspace);
                },
                recordShareMove: dependencies.recordShareMove,
                linkRewrites: history.rewriteHistoryLinks
                  ? {
                      signal,
                      history: { rewriteHistoryLinks: history.rewriteHistoryLinks.bind(history) },
                    }
                  : undefined,
                onRecorded: (path, operationId) => {
                  dependencies.onPathSetChanged?.(workspace.workspaceId);
                  const value = MoveWorkspacePathResult.parse({
                    path,
                    operationId,
                    undo: { available: true },
                  });
                  const release = beginPendingRecovery(operationId, { signal, waitForReads: true });
                  published = true;
                  resolve(value);
                  return release;
                },
                markDeleted: (path) => yDocSessions.markDeletedUnderPath(authorityId, path),
                admit: () =>
                  refuseMoveAcrossShareMount(
                    workspace.rootPath,
                    input.fromPath,
                    input.toPath,
                    storedShareMounts(workspace),
                    shareMountRegistryIsPresent(workspace),
                  ),
                ...(guard && { beforeRename: () => guard.admit(workspace) }),
              }),
            );
            dependencies.onPathSetChanged?.(workspace.workspaceId);
            return moved;
          }
          if (guard) throw new Error("Move files in the workspace they came from.");
          return withExclusiveWorkspaceOperation(workspace.rootPath, async (markChanged, lease) => {
            const { fromPath, toPath } = normalizeWorkspaceMovePaths(input.fromPath, input.toPath);
            assertMoveDocumentKind(fromPath, toPath, "rename");
            const path = structuralShareViewChangeValue(
              workspace.workspaceId,
              await dependencies.shareViewFiles.change(lease, shareTarget(workspace), {
                kind: "move",
                fromPath,
                toPath,
              }),
              markChanged,
            );
            if (typeof path !== "string")
              throw new Error("Shared file move returned an invalid result.");
            dependencies.onPathSetChanged?.(workspace.workspaceId);
            return MoveWorkspacePathResult.parse({ path });
          });
        },
      );
      void recording.then(resolve, (error) => {
        if (published) dependencies.logError("Could not finish recording the file move", error);
        reject(error);
      });
      return result;
    },

    readHistoryOperation: async (event, payload) => {
      const request = admitMutation(event, payload, ReadHistoryOperationPayload.parse);
      return runAdmittedMutation(event, request, ({ input, workspace, signal, assertCurrent }) =>
        readWorkspaceHistoryOperation(
          { workspace, signal, assertCurrent },
          input,
          dependencies.historyFor(workspace),
          { agent: false },
        ),
      );
    },

    undoHistoryOperation: async (event, payload) => {
      const request = admitMutation(event, payload, UndoHistoryOperationPayload.parse);
      const person = await dependencies.localPerson();
      return runAdmittedMutation(
        event,
        request,
        async ({ input, workspace, signal, assertCurrent }) => {
          const undone = await undoWorkspaceHistoryOperation(
            { workspace, signal, assertCurrent },
            input,
            person,
            {
              history: dependencies.historyFor(workspace),
              agent: false,
            },
          );
          dependencies.onPathSetChanged?.(workspace.workspaceId);
          return undone;
        },
      );
    },

    deletePath: async (event, payload) => {
      const request = admitMutation(event, payload, DeleteWorkspacePathPayload.parse);
      // History credits whoever asked, read before the delete waits for its workspace.
      const person = await dependencies.localPerson();
      return await runAdmittedMutation(
        event,
        request,
        async ({
          input,
          workspace,
          receivedShare,
          authorityId,
          capture,
          yDocSessions,
          assertCurrent,
        }) => {
          if (receivedShare && input.emptyFolderOnly)
            throw new Error(SHARE_VIEW_EMPTY_FOLDER_REFUSAL);
          if (receivedShare && input.expectedVersionId !== undefined)
            throw new Error("A received share cannot delete a file in a workspace version.");
          if (!receivedShare) {
            assertWritableWorkspace(workspace);
            const deleted = DeleteWorkspacePathResult.parse(
              await deleteWorkspacePathByHand(
                { workspace, assertCurrent },
                input.relativePath,
                person,
                {
                  capture,
                  emptyFolderOnly: input.emptyFolderOnly,
                  expectedVersionId: input.expectedVersionId,
                  confirmNotVersioned: input.confirmNotVersioned,
                  requestId: randomUUID(),
                  trashItem: dependencies.trashItem,
                  markDeleted: (path) => yDocSessions.markDeletedUnderPath(authorityId, path),
                },
              ),
            );
            dependencies.onPathSetChanged?.(workspace.workspaceId);
            return deleted;
          }
          return await withExclusiveWorkspaceOperation(
            workspace.rootPath,
            async (markWorkspaceChanged, lease) => {
              const result = structuralShareViewChangeValue(
                workspace.workspaceId,
                await dependencies.shareViewFiles.change(lease, shareTarget(workspace), {
                  kind: "delete",
                  path: input.relativePath,
                }),
                markWorkspaceChanged,
              );
              if (typeof result !== "object" || result === null || !("trashed" in result)) {
                throw new Error("Shared file delete returned an invalid result.");
              }
              dependencies.onPathSetChanged?.(workspace.workspaceId);
              return DeleteWorkspacePathResult.parse(result);
            },
          );
        },
      );
    },

    writeText: async (event, payload) => {
      const request = admitMutation(event, payload, WriteWorkspaceTextPayload.parse);
      // History credits whoever asked, read before the save waits for its workspace.
      const person = await dependencies.localPerson();
      return await runAdmittedMutation(
        event,
        request,
        async ({ input, workspace, receivedShare, authorityId, yDocSessions, signal, capture }) => {
          if (input.localMainOnly && !writableLocalHome(workspace))
            throw new Error("This edit needs a writable local home.");
          if (!receivedShare) assertWritableWorkspace(workspace);
          if (receivedShare) {
            const result = await withStaleSensitiveWorkspaceOperation(
              workspace.rootPath,
              async (lease) =>
                editedShareViewValue(
                  workspace.workspaceId,
                  await dependencies.shareViewFiles.change(lease, shareTarget(workspace), {
                    kind: "save",
                    path: input.relativePath,
                    text: input.text,
                    expectedContentHash: input.expectedContentHash,
                  }),
                ),
            );
            return WriteWorkspaceTextResult.parse(result);
          }
          const result = await withStaleSensitiveWorkspaceOperation(
            workspace.rootPath,
            async (lease) => {
              let path: string;
              let realTarget: string;
              try {
                ({ resolvedPath: path, realTarget } = await resolveWorkspaceFile(
                  workspace.rootPath,
                  input.relativePath,
                  "write",
                ));
              } catch (error) {
                const code = (error as NodeJS.ErrnoException)?.code;
                if (code === "ENOENT" || code === "ENOTDIR") {
                  return {
                    status: "conflict" as const,
                    currentContentHash: null,
                  };
                }
                throw error;
              }
              return yDocSessions.withDocumentUnowned(authorityId, path, async () => {
                const saved = await saveTextAs(
                  lease,
                  workspace.rootPath,
                  realTarget,
                  input.text,
                  input.expectedContentHash,
                  person,
                  capture,
                  signal,
                  input.localMainOnly,
                  input.expectedVersionId,
                );
                if (saved) return saved;
                if (input.localMainOnly) throw historyUnavailable();
                return writeWorkspaceText(
                  workspace.rootPath,
                  path,
                  input.text,
                  input.expectedContentHash,
                  lease,
                );
              });
            },
          );
          return WriteWorkspaceTextResult.parse(result);
        },
      );
    },

    saveOfficeCopy: async (event, payload) => {
      const request = admitMutation(event, payload, SaveOfficeCopyPayload.parse);
      const person = await dependencies.localPerson();
      return runAdmittedMutation(
        event,
        request,
        async ({ workspace, input, signal, capture, assertCurrent }) => {
          assertWritableWorkspace(workspace);
          if (workspace.readOnly) throw new Error("This home is read-only.");
          if (!capture) throw historyUnavailable();
          await checkOfficePackage(input.relativePath, input.bytes);
          const { rootPath } = workspace;
          return withStaleSensitiveWorkspaceOperation(rootPath, async (lease) => {
            let start = 1;
            for (;;) {
              const { path, target, next } = await officeDestination(
                rootPath,
                input.relativePath,
                start,
              );
              await refuseMoveAcrossShareMount(
                rootPath,
                input.relativePath,
                path,
                storedShareMounts(workspace),
                shareMountRegistryIsPresent(workspace),
              );
              const checked = await prepareNewFile(rootPath, path, input.bytes);
              if (checked.target !== target) throw pathChanged();
              assertCurrent();
              try {
                const written = await withOrderedWorkspaceTargetPathInLease(
                  rootPath,
                  lease,
                  target,
                  () =>
                    writeAsPerson(capture, rootPath, target, input.bytes, person, {
                      createOnly: true,
                      expectedVersionId: input.versionId,
                      typedNotReady: false,
                      signal,
                    }),
                );
                if (!written) throw historyUnavailable();
              } catch (error) {
                if (targetExists(error)) {
                  start = next;
                  continue;
                }
                throw error;
              }
              dependencies.onPathSetChanged?.(workspace.workspaceId);
              return { path };
            }
          });
        },
      );
    },

    writeAsset: async (event, payload) => {
      const request = admitMutation(event, payload, WriteWorkspaceAssetPayload.parse);
      // History credits whoever asked, read before the write waits for its workspace.
      const person = await dependencies.localPerson();
      return await runAdmittedMutation(
        event,
        request,
        async ({ input, workspace, authorityId, yDocSessions, signal, capture }) => {
          assertWritableWorkspace(workspace);
          await withStaleSensitiveWorkspaceOperation(workspace.rootPath, async (lease) => {
            const requestedPath = normalizeWorkspaceImageAssetPath(input.relativePath);
            const bytes =
              "bytes" in input ? input.bytes : await readImage(workspace.rootPath, input.copyOf);
            const path = await resolveWorkspaceMaterializePath(workspace.rootPath, requestedPath);
            if (liveDocumentKindForPath(path.resolvedPath) !== null) {
              throw new Error("A live document cannot be replaced by an image attachment.");
            }
            await yDocSessions.withDocumentUnowned(authorityId, path.resolvedPath, async () => {
              // The resolved path must still name an image.
              normalizeWorkspaceImageAssetPath(path.resolvedPath);
              const absolute = path.resolvedAbsolute;
              try {
                const written = await withOrderedWorkspaceTargetPathInLease(
                  workspace.rootPath,
                  lease,
                  absolute,
                  () =>
                    writeAsPerson(capture, workspace.rootPath, absolute, bytes, person, {
                      createOnly: true,
                      signal,
                    }),
                );
                if (written) return;
              } catch (error) {
                // An attachment already there: the disk write accepts the same bytes and refuses others.
                if (!targetExists(error)) throw error;
              }
              await writeWorkspaceAssetInLease(workspace.rootPath, lease, path, bytes);
            });
            dependencies.onPathSetChanged?.(workspace.workspaceId);
          });
        },
      );
    },
  };
}

const historyUnavailable = () => new Error("History is unavailable. Try again when it’s ready.");

// Saves the person's text through the engine, or on the disk for text that
// names its version. Answers null when the caller writes the disk itself.
async function saveTextAs(
  lease: Parameters<typeof withOrderedWorkspaceTargetPathInLease>[1],
  rootPath: string,
  realTarget: string,
  text: string,
  expectedContentHash: string,
  person: LocalPersonAuthor,
  capture: MutationCapture | null,
  signal: AbortSignal,
  localMainOnly?: boolean,
  expectedVersionId?: string,
): Promise<WriteWorkspaceTextResult | null> {
  const contentHash = createHash("sha256").update(text).digest("hex");
  try {
    // Whoever holds a file's turn may wait for capture's, never the other way round.
    return await withOrderedWorkspaceTargetPathInLease(rootPath, lease, realTarget, async () => {
      await refuseSaveOverNonUtf8(realTarget, expectedContentHash);
      // Text the file already holds needs no write, and History no new row.
      const unchanged =
        !localMainOnly &&
        contentHash === expectedContentHash &&
        (await readCurrentContentHash(realTarget)) === contentHash;
      const written = { status: "written" as const, contentHash };
      if (unchanged && expectedVersionId === undefined) return written;
      if (
        !unchanged &&
        (await writeAsPerson(capture, rootPath, realTarget, text, person, {
          expectedContentHash,
          signal,
          ...(expectedVersionId !== undefined && { expectedVersionId }),
          ...(localMainOnly && { expectedVersionId: "main", typedNotReady: false }),
        }))
      )
        return written;
      if (localMainOnly || expectedVersionId === undefined) return null;
      const save = async (open: string | null) => {
        // No version can open without the engine. If it never said which one is, text
        // from Main may still land, as it does where there are no versions: its hash
        // must match the file. Text from another version needs that version confirmed.
        if (open === null && expectedVersionId !== "main") throw historyUnavailable();
        if ((open ?? "main") !== expectedVersionId) return { status: "version-changed" as const };
        if (unchanged) return written;
        await stillChecked(rootPath, realTarget);
        return writeWorkspaceTextInTurn(realTarget, text, expectedContentHash);
      };
      return capture ? capture.withOpenVersion(save) : save(null);
    });
  } catch (error) {
    if (!localMainOnly && error instanceof AuthoredVersionChangedError)
      return { status: "version-changed" };
    if (!(error instanceof AuthoredTextChangedError)) throw error;
    return {
      status: "conflict",
      currentContentHash: await readCurrentContentHash(realTarget),
      ...(error.keptInHistory && { keptInHistory: true as const }),
    };
  }
}

// Directory creation is already a mutation, including parents made while
// preparing a file. Only hold the capture chain for the disk operation here.
async function inCreateVersion<T>(
  capture: MutationCapture | null,
  expectedVersionId: string | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (expectedVersionId === undefined) return operation();
  if (!capture) throw historyUnavailable();
  return capture.withOpenVersion(
    async (open) => {
      if (open === null) throw historyUnavailable();
      if (open !== expectedVersionId) throw new AuthoredVersionChangedError();
      return operation();
    },
    { confirmInitial: true },
  );
}

// Creates the person's new file through the engine, or on the disk where the
// engine does not record it. Answers the path as spelled and normalized.
async function createFileAs(
  lease: Parameters<typeof withOrderedWorkspaceTargetPathInLease>[1],
  rootPath: string,
  input: CreateWorkspaceFilePayload,
  person: LocalPersonAuthor,
  capture: MutationCapture | null,
  signal: AbortSignal,
): Promise<string> {
  const { relativePath, initialText, exclusive, expectedVersionId } = input;
  const { normalized, target } = await inCreateVersion(capture, expectedVersionId, () =>
    prepareNewFile(rootPath, relativePath, initialText),
  );
  const create = () => createFile(rootPath, relativePath, initialText, { exclusive });
  try {
    const path = await withOrderedWorkspaceTargetPathInLease(rootPath, lease, target, async () => {
      const written = await writeAsPerson(capture, rootPath, target, initialText, person, {
        createOnly: true,
        ...(expectedVersionId !== undefined && { expectedVersionId }),
        signal,
      });
      if (written) return normalized;
      if (expectedVersionId === undefined) return null;
      // A new file has no previous hash to check. Keep the file's turn and the
      // confirmed version through the disk create when History couldn't take it.
      return inCreateVersion(capture, expectedVersionId, async () => {
        await stillChecked(rootPath, target);
        return create();
      });
    });
    if (path !== null) return path;
  } catch (error) {
    if (!targetExists(error)) throw error;
    // Without `exclusive`, a file already there is the one asked for.
    if (!exclusive) return normalized;
    throw Object.assign(new Error(`EEXIST: file already exists, ${relativePath}`), {
      code: "EEXIST",
    });
  }
  return create();
}
