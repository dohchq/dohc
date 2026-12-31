import { WRITE_ASSET_MAX_BYTES } from "./bridgeConstants";
import { CHANNELS } from "./channels";
import { peekVersionMismatchError } from "./errorWords";
import { ListWorkspaceHeadingsPayload, ListWorkspaceHeadingsResult } from "./contracts/files";
import { extractWorkspaceHeadings, workspaceHeadingRecords } from "../workspaces/workspaceHeadings";
import { contentToken, createFileTokens } from "../workspaces/fileTokens";
import { documentPreviews } from "../workspaces/documentPreviews";
import { checkOfficePackage, checkOfficeSize, officeDestination } from "../workspaces/officeCopy";
import { stat } from "node:fs/promises";
import { canvasSizeSkip, isLargeFile } from "../workspaces/largeFiles";
import { basename, isAbsolute } from "node:path";
import { validateUserReadPath } from "@dohc/workspace-core";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import type { WorkReferenceResolution } from "@dohc/workspace-engine-client/daemon";
import { isCanvasDragFile } from "../canvasFileDrag";
import type { OperationHandlers } from "./operationTable";
import type { workspaceFileOperations } from "./workspaceFileOperations";
import {
  type WorkspacePathListing,
  MAX_PICKED_IMAGES,
  type PickImageFilesResult,
  type ReadWorkspaceTextResult,
} from "./contracts/files";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { createExactRendererWorkspaceReferenceOwner } from "../window/exactRendererWorkspaceReference";
import type { WorkspaceFileListingCache } from "../workspaces/workspaceFileListingCache";
import type { WorkspaceFileMutationOwner } from "../workspaces/workspaceFileMutationOwner";
import {
  type ShareViewFiles,
  type ShareViewFilesTarget,
  type ShareViewFileChangeOutcome,
} from "../workspaces/shareViewFiles";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";
import { writableLocalHome } from "../workspaces/shareWriteGate";
import { roomSharing, type Room, type RoomWorkspace } from "../workspaces/room";
import { readRoomLayout } from "../workspaces/roomLayout";
import { assertExportPaths } from "../workspaces/exportPaths";
import { stageDragCopy } from "../workspaces/openedCopy";
import {
  policyAdmitsNewPath,
  readWorkspaceEnginePolicy,
} from "../workspaces/workspaceEnginePolicyFile";
import { shareMountRegistryIsPresent, storedShareMounts } from "../workspaces/shareViewFilesTarget";
import { refuseImportIntoShareProjection } from "../workspaces/shareMounts";
import {
  mediaTypeForExtension,
  resolveWorkspaceFile,
  withStaleSensitiveWorkspaceOperation,
} from "../workspaces/workspaceAssets";
import {
  copyIntoWorkspace,
  importDroppedPaths,
  importHolds,
  screenDroppedPaths,
  screenPickedPaths,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_TOTAL_BYTES,
  ZIP_TOO_LARGE_REFUSAL,
  type ImportCopyOutcome,
} from "../workspaces/workspaceFiles";
import { readWorkspaceListingVisibility } from "../workspaces/workspaceListingVisibility";
import { fileOrigin, markedCopyOf, type MarkedCopies } from "../workspaces/markedCopies";
import { collectOwnedWorkspaceZipEntries } from "../workspaces/ownedWorkspaceZip";
import { buildStoreZip, type ZipEntry } from "../workspaces/zipWriter";

type FileDialogOptions = {
  title?: string;
  defaultPath?: string;
  filters?: { name: string; extensions: string[] }[];
};

/**
 * Runs `work` with the open version, and refuses its result when the version changed meanwhile,
 * also when it changed back.
 * A read takes its file's turn, and whoever holds that may be waiting for the version lock, so
 * the lock is held only to ask which version is open.
 */
export async function atOneVersion<T>(
  openVersion: () => Promise<{ versionId: string | null; changes?: number }>,
  work: (activeVersionId: string | null) => Promise<T>,
): Promise<T> {
  const before = await openVersion();
  const result = await work(before.versionId);
  const after = await openVersion();
  if (after.versionId !== before.versionId || after.changes !== before.changes)
    throw peekVersionMismatchError();
  return result;
}

export function createWorkspaceFilesIpc<
  Sender,
  Event extends { sender: Sender },
  Workspace extends RegistryEntry & { attachmentId: symbol },
  Operation extends {
    workspace: Workspace;
    session: { generation: number };
    signal?: AbortSignal;
    assertCurrent(): void;
  },
>(dependencies: {
  app: { readonly isPackaged: boolean };
  dialog: {
    showOpenDialog(
      options: FileDialogOptions & {
        properties: ("openFile" | "multiSelections")[];
      },
    ): Promise<{ canceled: boolean; filePaths: string[] }>;
    showSaveDialog(options: FileDialogOptions): Promise<{ canceled: boolean; filePath?: string }>;
  };
  shell: { openPath(path: string): Promise<string> };
  // Where and how a file from another person becomes the copy the OS opens.
  markedCopies: MarkedCopies;
  beginFileDrag(event: Event): { pressed(): boolean; start(file: string): boolean };
  resolveReference(
    workspace: Workspace,
    reference: string,
  ): Promise<WorkReferenceResolution | null>;
  withRendererWorkspaceOperation<Result>(
    sender: Sender,
    workspaceId: string,
    inactiveMessage: string,
    work: (operation: Operation) => Result | Promise<Result>,
  ): Promise<Result>;
  exactRendererWorkspaceReferences: ReturnType<
    typeof createExactRendererWorkspaceReferenceOwner<Sender, Workspace, Operation>
  >;
  workspaceFileListings: Pick<
    WorkspaceFileListingCache,
    "list" | "listWithRevision" | "isCurrent"
  > &
    Partial<Pick<WorkspaceFileListingCache, "invalidate">>;
  canUseCachedFileListing?: (workspace: Workspace) => boolean;
  waitingList?: (
    operation: Operation,
    visible: (path: string) => boolean,
  ) => Promise<
    { path: string; datasetId: string; tableId: string; uncertain: boolean } | undefined
  >;
  workspaceFileMutations: WorkspaceFileMutationOwner<Event>;
  listOwnedWorkspaceFilesFor(workspace: Workspace): Promise<WorkspacePathListing>;
  lookupOwnedWorkspaceFilesFor(
    workspace: Workspace,
    paths: readonly string[],
  ): Promise<WorkspacePathListing>;
  readOwnedWorkspaceTextFor(workspace: Workspace, path: string): Promise<ReadWorkspaceTextResult>;
  readOwnedWorkspaceAssetFor(
    workspace: Workspace,
    path: string,
    expectedObjectId?: string,
    restrictTo?: "exact-local",
  ): Promise<{ bytes: Buffer }>;
  assertWritableWorkspace(workspace: Workspace): void;
  shareViewFiles: Pick<ShareViewFiles, "list" | "read" | "change">;
  listWorkspaces(): Pick<RegistryEntry, "workspaceId" | "rootPath" | "shareView">[];
  ensureOwnedProjectionCurrent(workspace: Workspace, path: string): Promise<void>;
  renderHtmlToPdf(html: string): Promise<Uint8Array>;
  exportRoom?(workspace: Workspace, channelId: string): Promise<Room | null>;
  roomHome?(workspaceId: string): RoomWorkspace | null;
  notifyRenderer(input: { workspaceId: string }): void;
  /** Runs a read with the open version, and refuses when that changes meanwhile (`atOneVersion`). */
  withVersionLock?: <Result>(
    workspace: Workspace,
    work: (activeVersionId: string | null) => Promise<Result>,
  ) => Promise<Result>;
  // Files over 10 MB. Left out: they may not come in.
  largeFiles?: {
    // Asks the person when this workspace has none yet.
    allow(workspace: Workspace, sender: Sender): Promise<boolean>;
    copied(workspace: Workspace, paths: readonly string[]): void;
  };
  // Runs an import's copy so History credits the files that landed to the
  // person who imported them, even while an agent runs.
  importAsPerson?: <Result>(
    workspace: Workspace,
    copy: () => Promise<Result>,
    landed: (result: Result) => readonly string[],
  ) => Promise<Result>;
}) {
  const {
    app,
    dialog,
    shell,
    markedCopies,
    withRendererWorkspaceOperation,
    exactRendererWorkspaceReferences,
    workspaceFileListings,
    canUseCachedFileListing,
    workspaceFileMutations,
    listOwnedWorkspaceFilesFor,
    lookupOwnedWorkspaceFilesFor,
    readOwnedWorkspaceTextFor,
    assertWritableWorkspace,
    shareViewFiles,
    listWorkspaces,
    ensureOwnedProjectionCurrent,
    renderHtmlToPdf,
    notifyRenderer,
    withVersionLock,
    largeFiles,
    importAsPerson = (_workspace, copy) => copy(),
  } = dependencies;
  const previews = documentPreviews<Sender>();
  const fileTokens = createFileTokens();
  function privateRoom(workspace: Workspace, room: Room) {
    const home = dependencies.roomHome?.(workspace.workspaceId);
    return home && !home.remote && !home.pausedRemote && roomSharing(home, room) === "private";
  }
  async function checkDragExport(workspace: Workspace, path: string) {
    const policy = await readWorkspaceEnginePolicy(workspace.rootPath);
    if (policy.errors.length || !policyAdmitsNewPath(policy, path))
      throw new Error("Check this home’s file rules before exporting.");
    assertExportPaths(
      { status: "ready", rules: policy.visibilityPolicy ?? [], ignoresCase: policy.ignoresCase },
      [path],
    );
  }
  // Native dialogs cannot be driven by Playwright, so every dialog-backed IPC
  // gets one seam of the same shape: a DOHC_TEST_* env var holding a JSON array
  // of absolute paths, honored only in an unpackaged test build. Shared so the
  // import and image-picker seams cannot drift apart in their validation.
  function testAbsolutePaths(envName: string, maxEntries: number): string[] | null {
    if (process.env.DOHC_DESKTOP_TEST !== "1" || app.isPackaged) return null;
    const raw = process.env[envName];
    if (!raw) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${envName} must be a JSON array of absolute paths`);
    }
    if (!Array.isArray(parsed) || parsed.length > maxEntries) {
      throw new Error(`${envName} must be an array with at most ${maxEntries} paths`);
    }
    const paths: string[] = [];
    for (const entry of parsed) {
      if (
        typeof entry !== "string" ||
        entry.length === 0 ||
        entry.length > 4096 ||
        !isAbsolute(entry)
      ) {
        throw new Error(`${envName} entries must be absolute paths`);
      }
      paths.push(entry);
    }
    return paths;
  }

  async function collectShareTargetZipEntries(input: {
    target: ShareViewFilesTarget;
    rootName: string;
    relativePath?: string;
  }): Promise<{ entries: ZipEntry[]; baseName: string }> {
    const listed = await shareViewFiles.list(input.target);
    let selectedPath: string | undefined;
    if (input.relativePath !== undefined) {
      const validated = validateUserReadPath(input.relativePath, { platform: process.platform });
      if (!validated.ok) {
        throw new Error(`Invalid export path (${validated.reason}): ${input.relativePath}`);
      }
      selectedPath = validated.normalized;
      if (classifyEngineFilePathForRead(selectedPath, process.platform).kind === "secret") {
        throw new Error(`Secret files never leave the workspace in an export: ${selectedPath}`);
      }
    }
    const selected = listed.files.filter(
      (file) =>
        selectedPath === undefined ||
        file.path === selectedPath ||
        file.path.startsWith(`${selectedPath}/`),
    );
    if (
      selectedPath !== undefined &&
      selected.length === 0 &&
      !(listed.folders ?? []).includes(selectedPath)
    ) {
      throw new Error(`Export path does not exist: ${selectedPath}`);
    }
    const entries: ZipEntry[] = [];
    let totalBytes = 0;
    for (const file of selected) {
      if (classifyEngineFilePathForRead(file.path, process.platform).kind === "secret") continue;
      const read = await shareViewFiles.read(input.target, {
        kind: "asset",
        path: file.path,
      });
      if (read.kind !== "asset") {
        throw new Error("Shared export read returned an invalid result.");
      }
      totalBytes += read.bytes.byteLength;
      if (entries.length >= MAX_ZIP_ENTRIES || totalBytes > MAX_ZIP_TOTAL_BYTES) {
        throw new Error(ZIP_TOO_LARGE_REFUSAL);
      }
      const archivePath =
        selectedPath === undefined
          ? file.path
          : file.path === selectedPath
            ? basename(selectedPath)
            : `${basename(selectedPath)}/${file.path.slice(selectedPath.length + 1)}`;
      entries.push({ path: archivePath, data: read.bytes });
    }
    const name = selectedPath === undefined ? input.rootName : basename(selectedPath);
    return {
      entries,
      baseName: name.replace(/\.[^.]+$/, "") || name,
    };
  }

  async function collectOwnedZipEntries(
    workspace: Workspace,
    relativePath?: string,
  ): Promise<{ entries: ZipEntry[]; baseName: string }> {
    return collectOwnedWorkspaceZipEntries({
      workspace,
      ...(relativePath === undefined ? {} : { relativePath }),
      collectShare: collectShareTargetZipEntries,
    });
  }

  function shareViewImportResult(
    workspaceId: string,
    outcome: ShareViewFileChangeOutcome,
  ): ImportCopyOutcome {
    if (outcome.status === "committed") {
      if (outcome.projection === "pending") notifyRenderer({ workspaceId });
      if (
        typeof outcome.value !== "object" ||
        outcome.value === null ||
        !("imported" in outcome.value) ||
        !("skipped" in outcome.value)
      ) {
        throw new Error("Shared file import returned an invalid result.");
      }
      return outcome.value as ImportCopyOutcome;
    }
    notifyRenderer({ workspaceId });
    console.error("[desktop] shared file import did not finish cleanly", outcome);
    if (outcome.status === "partial") {
      const imported = outcome.effects
        .filter((effect) => effect.before === "absent" && effect.after === "present")
        .map((effect) => effect.path);
      return {
        imported,
        skipped: 0,
        interrupted: true,
      };
    }
    throw new Error(
      "dohc could not confirm which shared files were imported. Do not retry the whole import. Refresh the shared view, then choose only files that are still missing.",
    );
  }

  return {
    listWorkspaceFiles: async (input, { operation }) => {
      const workspace = operation.workspace;
      const listing =
        input.filePath !== undefined
          ? await lookupOwnedWorkspaceFilesFor(workspace, [input.filePath])
          : canUseCachedFileListing && !canUseCachedFileListing(workspace)
            ? await listOwnedWorkspaceFilesFor(workspace)
            : await workspaceFileListings.list({
                workspaceId: workspace.workspaceId,
                attachmentId: workspace.attachmentId,
                allowCached: input.allowCached === true,
                load: async () => await listOwnedWorkspaceFilesFor(workspace),
              });
      const visibility = await readWorkspaceListingVisibility(workspace);
      if (input.includeListDelivery && !workspace.shareView && visibility.status === "ready") {
        const policy = prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
        const files = new Set(listing.files.map((file) => file.path));
        const visible = (p: string) =>
          files.has(p) &&
          policy(p).visibility === "visible" &&
          classifyEngineFilePathForRead(p, process.platform).kind === "tracked";
        const list = await dependencies.waitingList?.(operation, visible);
        operation.assertCurrent();
        if (list) {
          const { datasetId, tableId, uncertain: attention } = list;
          const listChangesWaiting = { datasetId, tableId, attention };
          const marked = listing.files.map((file) =>
            file.path === list.path ? { ...file, listChangesWaiting } : file,
          );
          return { ...listing, visibility, files: marked };
        }
      }
      // registerOperations parses this against the operation's result schema
      // (ListWorkspaceFilesResult); a mature home lists thousands of entries.
      return { ...listing, visibility };
    },

    refreshCanvasFiles: async ({ previousRevision }, { operation }) => {
      const workspace = operation.workspace;
      const { workspaceId, attachmentId } = workspace;
      const load = () => listOwnedWorkspaceFilesFor(workspace);
      if (canUseCachedFileListing?.(workspace)) {
        const { listing, revision } = await workspaceFileListings.listWithRevision({
          workspaceId,
          attachmentId,
          allowCached: true,
          load,
        });
        const visibility = await readWorkspaceListingVisibility(workspace);
        operation.assertCurrent();
        // A watcher failure or replacement while reading policy retires this
        // snapshot. Only main's current settled walk can vouch for the names.
        if (
          canUseCachedFileListing(workspace) &&
          workspaceFileListings.isCurrent(workspaceId, attachmentId, revision)
        ) {
          if (listing.cached && revision === previousRevision)
            return { kind: "unchanged", cached: true, visibility, revision };
          return { kind: "full", listing: { ...listing, visibility }, revision };
        }
        // A fresh walk still answers its callers, including those that joined
        // it. Drop the revision so the next refresh cannot reuse those names.
        if (!listing.cached) return { kind: "full", listing: { ...listing, visibility } };
      }
      const listing = await load();
      const visibility = await readWorkspaceListingVisibility(workspace);
      return { kind: "full", listing: { ...listing, visibility } };
    },

    createWorkspaceFile: (input, { event }) => workspaceFileMutations.createFile(event, input),
    createWorkspaceFolder: (input, { event }) => workspaceFileMutations.createFolder(event, input),
    moveWorkspacePath: (input, { event }) => workspaceFileMutations.movePath(event, input),
    deleteWorkspacePath: (input, { event }) => workspaceFileMutations.deletePath(event, input),
    undoHistoryOperation: (input, { event }) =>
      workspaceFileMutations.undoHistoryOperation(event, input),
    exportWorkspaceZip: async (input, { event }) => {
      const inactiveMessage = "Export stopped because this window changed workspaces.";
      const workspaceReference = await exactRendererWorkspaceReferences.capture(
        event.sender,
        input.workspaceId,
        inactiveMessage,
      );
      // Gather + bound before asking where to save: an over-limit export
      // refuses without ever showing a dialog.
      const { entries, baseName } = await exactRendererWorkspaceReferences.withReference(
        event.sender,
        workspaceReference,
        inactiveMessage,
        (operation) => collectOwnedZipEntries(operation.workspace, input.relativePath),
      );
      // Test seam (DOHC_TEST_PICK_PATH precedent): native save dialogs cannot
      // be driven by Playwright. Read per-invoke so a spec can repoint it.
      const testSave = process.env.DOHC_TEST_SAVE_PATH;
      let target: string | null;
      if (process.env.DOHC_DESKTOP_TEST === "1" && !app.isPackaged && testSave) {
        target = testSave;
      } else {
        const result = await dialog.showSaveDialog({
          title: "Export as zip",
          defaultPath: `${baseName}.zip`,
          filters: [{ name: "Zip archive", extensions: ["zip"] }],
        });
        target = result.canceled ? null : (result.filePath ?? null);
      }
      return exactRendererWorkspaceReferences.withReference(
        event.sender,
        workspaceReference,
        inactiveMessage,
        async (operation) => {
          if (target === null) {
            return { path: null };
          }
          const { writeFile } = await import("node:fs/promises");
          operation.assertCurrent();
          await writeFile(target, buildStoreZip(entries));
          operation.assertCurrent();
          return { path: target };
        },
      );
    },

    // HTML and Markdown are ready to write. PDF uses the hidden print window.
    exportDocumentFile: async (input, { event }) => {
      const inactiveMessage = "Export stopped because this window changed workspaces.";
      // workspaceId authorizes the caller (a real, currently-open workspace) —
      // the save target itself is intentionally outside any workspace, same as
      // exportWorkspaceZip above.
      const workspaceReference = await exactRendererWorkspaceReferences.capture(
        event.sender,
        input.workspaceId,
        inactiveMessage,
      );

      const exportKinds: Record<
        typeof input.kind,
        { extension: string; title: string; filter: { name: string; extensions: string[] } }
      > = {
        markdown: {
          extension: "md",
          title: "Export as Markdown",
          filter: { name: "Markdown document", extensions: ["md"] },
        },
        html: {
          extension: "html",
          title: "Export as HTML",
          filter: { name: "HTML document", extensions: ["html"] },
        },
        pdf: {
          extension: "pdf",
          title: "Export as PDF",
          filter: { name: "PDF document", extensions: ["pdf"] },
        },
      };
      const exportKind = exportKinds[input.kind];
      const testSave = process.env.DOHC_TEST_SAVE_PATH;
      let target: string | null;
      if (process.env.DOHC_DESKTOP_TEST === "1" && !app.isPackaged && testSave) {
        target = testSave;
      } else {
        const result = await dialog.showSaveDialog({
          title: exportKind.title,
          defaultPath: `${input.suggestedName}.${exportKind.extension}`,
          filters: [exportKind.filter],
        });
        target = result.canceled ? null : (result.filePath ?? null);
      }
      return exactRendererWorkspaceReferences.withReference(
        event.sender,
        workspaceReference,
        inactiveMessage,
        async (operation) => {
          if (target === null) {
            return { path: null };
          }
          const { writeFile } = await import("node:fs/promises");
          operation.assertCurrent();
          const { playable } = input;
          if (playable) {
            const { workspace } = operation;
            const { exportRoom, roomHome } = dependencies;
            if (
              input.kind !== "html" ||
              !writableLocalHome(workspace) ||
              !withVersionLock ||
              !exportRoom ||
              !roomHome
            )
              throw new Error("Open a private local canvas on Main to export a playable copy.");
            // Read only the current permissions. The approved contents may
            // differ from a newer edit. Finish the version check before writing.
            const room = await withVersionLock(workspace, async (versionId) => {
              if (versionId !== "main") throw new Error("Open Main to export a playable copy.");
              const room = await exportRoom(workspace, playable.channelId);
              operation.assertCurrent();
              assertExportPaths(await readWorkspaceListingVisibility(workspace), playable.paths);
              return room;
            });
            operation.assertCurrent();
            if (!room || room.folder !== playable.folder || !privateRoom(workspace, room))
              throw new Error(
                "Couldn’t confirm this canvas is still private. Review the copy again.",
              );
          }
          if (input.kind === "pdf") {
            const pdf = await renderHtmlToPdf(input.content);
            operation.assertCurrent();
            await writeFile(target, pdf);
          } else {
            // Markdown and HTML both arrive as the exact text to persist —
            // markdown is the raw document source, HTML the self-contained render.
            await writeFile(target, input.content, "utf8");
          }
          operation.assertCurrent();
          return { path: target };
        },
      );
    },
    dragCanvasFile: async (input, { event, operation }) => {
      const drag = dependencies.beginFileDrag(event);
      const { workspace } = operation;
      const { exportRoom, resolveReference, readOwnedWorkspaceAssetFor } = dependencies;
      const unavailable = "Drag a file from a private local canvas on Main.";
      if (
        !writableLocalHome(workspace) ||
        workspace.mode !== "local-first" ||
        workspace.joinedCopy ||
        workspace.joinBootstrapPending ||
        ("readOnly" in workspace && workspace.readOnly) ||
        !exportRoom ||
        !withVersionLock ||
        !isCanvasDragFile(input.path)
      )
        throw new Error(unavailable);
      const pending: { copy?: Awaited<ReturnType<typeof stageDragCopy>> } = {};
      try {
        const room = await withVersionLock(workspace, async (versionId) => {
          if (versionId !== "main") throw new Error(unavailable);
          if (!drag.pressed()) return;
          const room = await exportRoom(workspace, input.channelId);
          if (!room || !privateRoom(workspace, room)) throw new Error(unavailable);
          const checkPlacement = async () => {
            const saved = await readRoomLayout(workspace.rootPath, room.folder, room.wireId);
            if (
              !saved ||
              saved.notUtf8 ||
              saved.layout.deleted ||
              !saved.layout.cards.some(
                (c) => c.id === input.cardId && c.reference === input.reference,
              )
            )
              throw new Error("This widget changed. Check the canvas and drag again.");
          };
          await checkPlacement();
          const found = await resolveReference(workspace, input.reference);
          if (
            found?.status !== "found" ||
            found.state !== "live" ||
            found.reference !== input.reference ||
            found.target.kind !== "file" ||
            found.target.versionId !== "main" ||
            (input.expectedObjectId !== undefined &&
              input.expectedObjectId !== found.target.objectId) ||
            found.path !== input.path
          )
            throw new Error("This file moved or changed. Check the canvas and drag again.");
          const path = found.path;
          await checkDragExport(workspace, path);
          const source = await externalOpen(workspace, path);
          if (source.readOnlyCopy) throw new Error(unavailable);
          operation.assertCurrent();
          if (!drag.pressed()) return;
          const { bytes } = await readOwnedWorkspaceAssetFor(
            workspace,
            path,
            found.target.objectId,
            "exact-local",
          );
          operation.assertCurrent();
          if (!drag.pressed()) return;
          pending.copy = await stageDragCopy(markedCopies.folder, path, bytes);
          if (!drag.pressed()) return;
          // A received workspace can appear under this home during the read.
          // Check the same real path again without reopening the original.
          const [origin] = await Promise.all([
            fileOrigin(workspace, listWorkspaces(), source.realTarget),
            checkPlacement(),
            checkDragExport(workspace, path),
          ]);
          if (origin !== "own") throw new Error(unavailable);
          return room;
        });
        operation.assertCurrent();
        if (!room) return;
        if (!pending.copy || !privateRoom(workspace, room)) throw new Error(unavailable);
        if (drag.start(pending.copy.file)) delete pending.copy;
      } finally {
        await pending.copy?.discard();
      }
    },
    importWorkspaceFiles: async (input, { event }) => {
      const importInto = async (
        operation: Operation,
        absolutePaths: string[],
        screenAgainstRoots: string[] | null,
      ) => {
        const workspace = operation.workspace;
        // Asked before the import takes the workspace, so nothing waits on the answer.
        let allowLarge = false;
        if (input.canvas && largeFiles && !shareViewIsPresent(workspace.shareView)) {
          // A drop the import refuses is refused below, with its own words.
          const sources =
            screenAgainstRoots === null
              ? absolutePaths
              : await screenDroppedPaths(
                  absolutePaths,
                  screenAgainstRoots,
                  input.targetDir ?? "",
                ).then(
                  ({ usable }) => usable,
                  () => [],
                );
          if (await importHolds(sources, isLargeFile)) {
            allowLarge = await largeFiles.allow(workspace, event.sender);
            operation.assertCurrent();
          }
        }
        const sizeSkip = input.canvas
          ? (path: string, bytes: number) => canvasSizeSkip(path, bytes, allowLarge)
          : undefined;
        return withStaleSensitiveWorkspaceOperation(workspace.rootPath, async (lease) => {
          try {
            const currentWorkspace = operation.workspace;
            const isShareView = shareViewIsPresent(currentWorkspace.shareView);
            if (!isShareView) {
              assertWritableWorkspace(currentWorkspace);
              await refuseImportIntoShareProjection(
                workspace.rootPath,
                input.targetDir,
                storedShareMounts(currentWorkspace),
                shareMountRegistryIsPresent(currentWorkspace),
              );
              const outcome = await importAsPerson(
                currentWorkspace,
                async () => {
                  if (screenAgainstRoots === null) {
                    const picked = await screenPickedPaths(absolutePaths);
                    return await copyIntoWorkspace(
                      workspace.rootPath,
                      picked.usable,
                      input.targetDir,
                      picked.skips,
                      sizeSkip,
                    );
                  }
                  return await importDroppedPaths(
                    workspace.rootPath,
                    absolutePaths,
                    screenAgainstRoots,
                    input.targetDir,
                    sizeSkip,
                  );
                },
                (outcome) => outcome.imported,
              );
              if (allowLarge) largeFiles?.copied(workspace, outcome.imported);
              return outcome;
            }
            return shareViewImportResult(
              workspace.workspaceId,
              await shareViewFiles.change(
                lease,
                { kind: "standalone", workspaceId: workspace.workspaceId },
                {
                  kind: "import",
                  absolutePaths,
                  screenAgainstRoots,
                  targetDir: input.targetDir,
                },
              ),
            );
          } finally {
            workspaceFileListings.invalidate?.({
              workspaceId: workspace.workspaceId,
              pathSetChanged: true,
            });
          }
        });
      };
      // OS drag-in path: renderer-supplied absolute paths (see the trust-delta
      // note on the payload) re-validated by the drag-in screen — regular
      // files and folders, never a link or any registered workspace's .dohc
      // metadata. The
      // renderer-supplied targetDir is re-validated inside the import path
      // (resolveImportDestination) before any copy.
      const droppedPaths = input.droppedPaths;
      if (droppedPaths !== undefined) {
        return withRendererWorkspaceOperation(
          event.sender,
          input.workspaceId,
          "File import stopped because this window changed workspaces.",
          (operation) =>
            importInto(
              operation,
              droppedPaths,
              listWorkspaces().map((ws) => ws.rootPath),
            ),
        );
      }
      const inactiveMessage = "File import stopped because this window changed workspaces.";
      const workspaceReference = await exactRendererWorkspaceReferences.capture(
        event.sender,
        input.workspaceId,
        inactiveMessage,
      );
      const picked = testAbsolutePaths("DOHC_TEST_IMPORT_PATHS", 100);
      const result =
        picked === null
          ? await dialog.showOpenDialog({
              properties: ["openFile", "multiSelections"],
              title: "Import files into workspace",
            })
          : { canceled: false, filePaths: picked };
      return exactRendererWorkspaceReferences.withReference(
        event.sender,
        workspaceReference,
        inactiveMessage,
        async (operation) =>
          result.canceled
            ? { imported: [], skipped: 0 }
            : await importInto(operation, result.filePaths, null),
      );
    },

    readWorkspaceText: async (input, { operation }) => {
      const read = () => readOwnedWorkspaceTextFor(operation.workspace, input.relativePath);
      if (input.expectedVersionId !== undefined && withVersionLock) {
        return withVersionLock(operation.workspace, async (activeVersionId) => {
          if (activeVersionId !== input.expectedVersionId) {
            throw peekVersionMismatchError();
          }
          return await read();
        });
      }
      return read();
    },

    fileTokens: async (input, { operation }) => {
      const { workspace } = operation;
      const shared = (path: string) =>
        shareViewIsPresent(workspace.shareView) || isSharedWithMePath(path)
          ? dependencies.readOwnedWorkspaceAssetFor(workspace, path).then(({ bytes }) => bytes)
          : null;
      const tokens = await fileTokens(workspace.rootPath, input.paths, shared);
      if (input.imageObjectIds) {
        if (input.paths.length !== 2) throw new Error("A comparison needs two images.");
        // Only narrow an existing read. Untracked and oversized files never provide content tokens.
        for (const [index, objectId] of input.imageObjectIds.entries()) {
          operation.assertCurrent();
          const path = input.paths[index]!;
          if (
            !mediaTypeForExtension(path).startsWith("image/") ||
            !/^[a-f0-9]{32}$/.test(tokens[index] ?? "")
          ) {
            tokens[index] = null;
            continue;
          }
          const asset = await dependencies.readOwnedWorkspaceAssetFor(workspace, path, objectId);
          if (contentToken(asset.bytes) !== tokens[index]) tokens[index] = null;
        }
      }
      operation.assertCurrent();
      return { tokens };
    },

    readDocumentPreview: (input, { event, operation }) =>
      previews(event.sender, input, operation.signal, async (path) => {
        operation.assertCurrent();
        if ("picture" in input && input.picture) {
          const { workspace } = operation;
          const { expectedObjectId } = input.picture;
          if (!writableLocalHome(workspace) || !withVersionLock)
            throw new Error("Open a private local home on Main to export pictures.");
          return withVersionLock(workspace, async (versionId) => {
            if (versionId !== "main") throw new Error("Open Main to export pictures.");
            assertExportPaths(await readWorkspaceListingVisibility(workspace), [path], true);
            operation.assertCurrent();
            const read = await dependencies.readOwnedWorkspaceAssetFor(
              workspace,
              path,
              expectedObjectId,
              "exact-local",
            );
            operation.assertCurrent();
            return read.bytes;
          });
        }
        const read = await dependencies.readOwnedWorkspaceAssetFor(operation.workspace, path);
        operation.assertCurrent();
        return read.bytes;
      }),

    readOfficeFile: async ({ relativePath }, { operation }) => {
      const { workspace } = operation;
      assertWritableWorkspace(workspace);
      if ("readOnly" in workspace && workspace.readOnly) throw new Error("This home is read-only.");
      if (!withVersionLock) throw new Error("History is unavailable.");
      return withVersionLock(workspace, async (versionId) => {
        if (!versionId) throw new Error("Wait for History to open before editing.");
        await officeDestination(workspace.rootPath, relativePath);
        await ensureOwnedProjectionCurrent(workspace, relativePath);
        const source = await externalOpen(workspace, relativePath);
        if (source.readOnlyCopy) throw new Error("This file is read-only.");
        checkOfficeSize((await stat(source.realTarget)).size);
        const { bytes } = await dependencies.readOwnedWorkspaceAssetFor(workspace, relativePath);
        await checkOfficePackage(relativePath, bytes);
        operation.assertCurrent();
        return { bytes: new Uint8Array(bytes), versionId };
      });
    },
    saveOfficeCopy: (input, { event }) => workspaceFileMutations.saveOfficeCopy(event, input),
    writeWorkspaceText: (input, { event }) => workspaceFileMutations.writeText(event, input),
    writeWorkspaceAsset: (input, { event }) => workspaceFileMutations.writeAsset(event, input),

    // `/image`: a native open dialog that starts AT THE WORKSPACE ROOT (a
    // renderer <input type="file"> cannot set a starting directory), then reads
    // the picks here and hands the renderer their bytes — one round trip into
    // the same write+insert path paste and drop already use. The picked files
    // are deliberately allowed to live anywhere on disk: this is a user-directed
    // pick, and the bytes are copied INTO the workspace by writeWorkspaceAsset,
    // which re-validates containment. The renderer never sees an absolute path.
    pickImageFiles: async (input, { event }) => {
      const inactiveMessage = "Image selection stopped because this window changed workspaces.";
      const workspaceReference = await exactRendererWorkspaceReferences.capture(
        event.sender,
        input.workspaceId,
        inactiveMessage,
      );
      await exactRendererWorkspaceReferences.withReference(
        event.sender,
        workspaceReference,
        inactiveMessage,
        (operation) => assertWritableWorkspace(operation.workspace),
      );

      const seam = testAbsolutePaths("DOHC_TEST_PICK_IMAGE_PATHS", MAX_PICKED_IMAGES);
      let picked: string[];
      if (seam) {
        picked = seam;
      } else {
        const result = await dialog.showOpenDialog({
          title: "Insert image",
          // The workspace directory — where a user's own images live — instead
          // of wherever the OS last happened to leave the dialog.
          defaultPath: workspaceReference.canonicalRootPath,
          properties: ["openFile", "multiSelections"],
          filters: [
            {
              name: "Images",
              extensions: ["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp"],
            },
          ],
        });
        picked = result.canceled ? [] : result.filePaths;
      }

      return exactRendererWorkspaceReferences.withReference(
        event.sender,
        workspaceReference,
        inactiveMessage,
        async (operation) => {
          assertWritableWorkspace(operation.workspace);
          const { readFile, stat } = await import("node:fs/promises");
          const files: PickImageFilesResult["files"] = [];
          const warnings: string[] = [];
          if (picked.length > MAX_PICKED_IMAGES)
            warnings.push(
              "You chose " +
                picked.length +
                " images. Only the first " +
                MAX_PICKED_IMAGES +
                " can be added at once.",
            );
          for (const path of picked.slice(0, MAX_PICKED_IMAGES)) {
            try {
              const info = await stat(path);
              if (!info.isFile() || info.size === 0) {
                warnings.push("Could not read " + basename(path) + " as an image.");
                continue;
              }
              if (info.size > WRITE_ASSET_MAX_BYTES) {
                warnings.push(
                  basename(path) +
                    " is " +
                    info.size +
                    " bytes. The limit is " +
                    WRITE_ASSET_MAX_BYTES +
                    " bytes per image.",
                );
                continue;
              }
              files.push({
                name: basename(path),
                mediaType: mediaTypeForExtension(path),
                bytes: new Uint8Array(await readFile(path)),
              });
            } catch {
              warnings.push("Could not read " + basename(path) + " as an image.");
            }
          }
          return { files, ...(warnings.length ? { warning: warnings.join(" ") } : {}) };
        },
      );
    },

    openFileExternally: async (input, { operation }) => {
      // Resolve+contain first: only a real file inside the workspace can be
      // handed to the OS opener — never an arbitrary path or URL. window.open
      // remains fully denied; this is the only sanctioned external-open path.
      // A file from another person reaches the opener as a marked, read-only
      // copy.
      await ensureOwnedProjectionCurrent(operation.workspace, input.relativePath);
      const { realTarget, readOnlyCopy } = await externalOpen(
        operation.workspace,
        input.relativePath,
      );
      const opened = readOnlyCopy ? await markedCopyOf(markedCopies, realTarget) : realTarget;
      operation.assertCurrent();
      const error = await shell.openPath(opened);
      if (error) throw new Error(error);
    },

    // The file view's "Read-only copy", by the same rule as the open. It
    // writes nothing: a file not yet on disk refuses, and the view shows no words.
    readExternalOpen: async (input, { operation }) => {
      const { readOnlyCopy } = await externalOpen(operation.workspace, input.relativePath);
      return { readOnlyCopy };
    },
  } satisfies OperationHandlers<typeof workspaceFileOperations, Event, Operation>;

  // Every file that isn't the person's own opens as a copy.
  async function externalOpen(workspace: Workspace, relativePath: string) {
    const { realTarget } = await resolveWorkspaceFile(workspace.rootPath, relativePath, "read");
    return {
      realTarget,
      readOnlyCopy: (await fileOrigin(workspace, listWorkspaces(), realTarget)) !== "own",
    };
  }
}

export function registerWorkspaceHeadingsIpcHandlers<
  Sender,
  Event extends { sender: Sender },
  Workspace extends RegistryEntry,
  Operation extends { workspace: Workspace },
>(dependencies: {
  registerHandler(channel: string, handler: (event: Event, payload: unknown) => unknown): void;
  assertTrustedSender(event: Event): void;
  withRendererWorkspaceOperation<Result>(
    sender: Sender,
    workspaceId: string,
    inactiveMessage: string,
    work: (operation: Operation) => Result | Promise<Result>,
  ): Promise<Result>;
  readOwnedWorkspaceTextFor(workspace: Workspace, path: string): Promise<ReadWorkspaceTextResult>;
}): void {
  dependencies.registerHandler(CHANNELS.listWorkspaceHeadings, async (event, payload) => {
    dependencies.assertTrustedSender(event);
    const input = ListWorkspaceHeadingsPayload.parse(payload);
    return dependencies.withRendererWorkspaceOperation(
      event.sender,
      input.workspaceId,
      "Heading read stopped because this window changed workspaces.",
      async (operation) => {
        const source = await dependencies.readOwnedWorkspaceTextFor(
          operation.workspace,
          input.path,
        );
        return ListWorkspaceHeadingsResult.parse({
          headings: workspaceHeadingRecords(extractWorkspaceHeadings(source.text)),
        });
      },
    );
  });
}
