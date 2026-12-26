import {
  ListWorkspaceFilesPayload,
  ListWorkspaceFilesResult,
  CreateWorkspaceFilePayload,
  CreateWorkspaceFileResult,
  CreateWorkspaceFolderPayload,
  MoveWorkspacePathPayload,
  MoveWorkspacePathResult,
  DeleteWorkspacePathPayload,
  DeleteWorkspacePathResult,
  UndoHistoryOperationPayload,
  UndoHistoryOperationResult,
  ExportWorkspaceZipPayload,
  ExportWorkspaceZipResult,
  ExportDocumentFilePayload,
  ExportDocumentFileResult,
  ImportWorkspaceFilesPayload,
  ImportWorkspaceFilesResult,
  ReadWorkspaceTextPayload,
  ReadWorkspaceTextResult,
  ReadDocumentPreviewPayload,
  FileTokensPayload,
  FileTokensResult,
  WriteWorkspaceTextPayload,
  WriteWorkspaceTextResult,
  WriteWorkspaceAssetPayload,
  PickImageFilesPayload,
  PickImageFilesResult,
  OpenFileExternallyPayload,
  ReadExternalOpenResult,
} from "./bridgeContract";
import type { OperationTable } from "./operationTable";
import { DocumentPreviewResult } from "./documentPreview";

const mutationReason = "The mutation owner retains renderer admission, writable/share checks, and its mutation lease.";
const mutationCheck = {
      check:
        "workspaceFileMutationOwner.runAdmittedMutation + withStaleSensitiveWorkspaceOperation",
      reason:
        mutationReason,
    } as const;
const dialogCheck = {
      check: "exactRendererWorkspaceReferences.capture/withReference",
      reason:
        "The handler captures the workspace before the native dialog and rechecks that exact reference after it closes.",
    } as const;

export const workspaceFileOperations = {
  listWorkspaceFiles: {
    capabilityId: "file.list",
    channel: "desktop:list-workspace-files",
    reads: true,
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "File listing stopped because this window changed workspaces.",
    payload: ListWorkspaceFilesPayload,
    result: ListWorkspaceFilesResult,
  },
  createWorkspaceFile: {
    capabilityId: "file.create",
    channel: "desktop:create-workspace-file",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: mutationCheck,
    payload: CreateWorkspaceFilePayload,
    result: CreateWorkspaceFileResult,
  },
  createWorkspaceFolder: {
    capabilityId: "folder.create",
    channel: "desktop:create-workspace-folder",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: mutationCheck,
    payload: CreateWorkspaceFolderPayload,
    result: CreateWorkspaceFileResult,
  },
  moveWorkspacePath: {
    capabilityId: "file.move",
    channel: "desktop:move-workspace-path",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check:
        "workspaceFileMutationOwner.runAdmittedMutation + moveWorkspacePathByHand/withExclusiveWorkspaceOperation",
      reason:
        mutationReason,
    },
    payload: MoveWorkspacePathPayload,
    result: MoveWorkspacePathResult,
  },
  deleteWorkspacePath: {
    capabilityId: "file.delete",
    channel: "desktop:delete-workspace-path",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check:
        "workspaceFileMutationOwner.runAdmittedMutation + deleteWorkspacePathByHand/withExclusiveWorkspaceOperation",
      reason:
        mutationReason,
    },
    payload: DeleteWorkspacePathPayload,
    result: DeleteWorkspacePathResult,
  },
  undoHistoryOperation: {
    capabilityId: "history.operation.undo",
    channel: "desktop:undo-history-operation",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check:
        "workspaceFileMutationOwner.runAdmittedMutation + undoWorkspaceHistoryOperation/withExclusiveWorkspaceOperation",
      reason:
        mutationReason,
    },
    payload: UndoHistoryOperationPayload,
    result: UndoHistoryOperationResult,
  },
  exportWorkspaceZip: {
    capabilityId: "file.zip.export",
    channel: "desktop:export-workspace-zip",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: dialogCheck,
    payload: ExportWorkspaceZipPayload,
    result: ExportWorkspaceZipResult,
  },
  exportDocumentFile: {
    capabilityId: "document.file.export",
    channel: "desktop:export-document-file",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: dialogCheck,
    payload: ExportDocumentFilePayload,
    result: ExportDocumentFileResult,
  },
  importWorkspaceFiles: {
    capabilityId: "file.import",
    channel: "desktop:import-workspace-files",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check:
        "exactRendererWorkspaceReferences.capture/withReference + withRendererWorkspaceOperation + withStaleSensitiveWorkspaceOperation",
      reason:
        "Native picks retain the captured workspace reference; dropped paths retain renderer admission and the import lease.",
    },
    payload: ImportWorkspaceFilesPayload,
    result: ImportWorkspaceFilesResult,
  },
  readWorkspaceText: {
    capabilityId: "file.text.read",
    channel: "desktop:read-workspace-text",
    reads: true,
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "File read stopped because this window changed workspaces.",
    payload: ReadWorkspaceTextPayload,
    result: ReadWorkspaceTextResult,
  },
  fileTokens: {
    capabilityId: "file.read",
    channel: "desktop:file-tokens",
    reads: true,
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "File check stopped because this window changed workspaces.",
    payload: FileTokensPayload,
    result: FileTokensResult,
  },
  readDocumentPreview: {
    capabilityId: "file.read",
    channel: "desktop:read-document-preview",
    reads: true,
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "Preview stopped because this window changed workspaces.",
    payload: ReadDocumentPreviewPayload,
    result: DocumentPreviewResult,
  },
  writeWorkspaceText: {
    capabilityId: "file.text.write",
    channel: "desktop:write-workspace-text",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: mutationCheck,
    payload: WriteWorkspaceTextPayload,
    result: WriteWorkspaceTextResult,
  },
  writeWorkspaceAsset: {
    capabilityId: "file.asset.write",
    channel: "desktop:write-workspace-asset",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: mutationCheck,
    payload: WriteWorkspaceAssetPayload,
  },
  pickImageFiles: {
    capabilityId: "file.image.pick",
    channel: "desktop:pick-image-files",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: dialogCheck,
    payload: PickImageFilesPayload,
    result: PickImageFilesResult,
  },
  openFileExternally: {
    capabilityId: "file.external.open",
    channel: "desktop:open-file-externally",
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "External file open stopped because this window changed workspaces.",
    payload: OpenFileExternallyPayload,
  },
  readExternalOpen: {
    capabilityId: "file.external.open",
    channel: "desktop:read-external-open",
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "External file open stopped because this window changed workspaces.",
    payload: OpenFileExternallyPayload,
    result: ReadExternalOpenResult,
  },
} satisfies OperationTable;
