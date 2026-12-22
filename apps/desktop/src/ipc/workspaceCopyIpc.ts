import { basename, dirname } from "node:path";
import type {
  EngineWorkspaceSessions,
  WorkReferenceResolution,
} from "@dohc/workspace-engine-client/daemon";
import { cloudSyncFolderCancelledError } from "../workspaces/cloudSyncFolder";
import {
  copyWorkspace,
  readAutomations,
  readCanvases,
  type WorkspaceCopyHost,
} from "../workspaces/copyWorkspace";
import {
  assertSeparateDestination,
  readCopySource,
  WorkspaceCopyStoppedError,
  type CopySource,
} from "../workspaces/copyWorkspaceFiles";
import { planCollections, type CollectionSource } from "../workspaces/copyWorkspaceCollections";
import type { CreatedWorkspace } from "../workspaces/createWorkspaceFolder";
import type { RegistryEntry } from "../workspaces/registryStore";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";
import { withWorkspaceSyncTransition } from "../workspaces/stopWorkspaceSync";
import type { SyncHistory } from "../workspaces/syncHistory";
import { openUnlistedWorkspaceEngine } from "../workspaces/unlistedWorkspaceEngine";
import { registerOperations, type OperationBoundary } from "./operationTable";
import {
  MAX_COPY_NAMES,
  workspaceCopyOperations,
  type CopyNames,
  type WorkspaceCopyLeftOut,
} from "./workspaceCopyOperations";
import { folderSegment, freeFolder } from "./workspaceRegistryIpc";

export interface WorkspaceCopyIpcDependencies<Event> {
  findWorkspace(workspaceId: string): RegistryEntry | null | undefined;
  readSyncHistory(rootPath: string): Promise<SyncHistory>;
  hasAgentRun(workspaceId: string): boolean;
  /** Null when the engine isn't running. */
  activeVersion(workspace: RegistryEntry): Promise<string | null>;
  holdNotes(workspace: RegistryEntry): Promise<() => void>;
  resolveReference(
    workspace: RegistryEntry,
    reference: string,
  ): Promise<WorkReferenceResolution | null>;
  collections(workspace: RegistryEntry, signal: AbortSignal): CollectionSource;
  openCollectionStore: Parameters<typeof openUnlistedWorkspaceEngine>[2];
  workspaceRoots(): readonly string[];
  defaultRoot(): string;
  roots: { approveRoot(rootPath: string): void; usableRoot(rootPath: string): string };
  confirmNewWorkspaceFolder(rootPath: string, event: Event): Promise<boolean>;
  createFolder: WorkspaceCopyHost["createFolder"];
  folderIdentity: WorkspaceCopyHost["folderIdentity"];
  engineSessions(): EngineWorkspaceSessions | null;
  register(workspace: CreatedWorkspace): void;
}

function named(paths: readonly string[]): CopyNames {
  return { count: paths.length, names: paths.slice(0, MAX_COPY_NAMES) };
}

function leftOutNames(leftOut: CopySource["leftOut"]): WorkspaceCopyLeftOut {
  return {
    secrets: named(leftOut.secrets),
    untracked: named(leftOut.untracked),
    ignoredFolders: named(leftOut.ignoredFolders),
    links: named(leftOut.links),
    folderRules: named(leftOut.folderRules),
    other: named(leftOut.other),
  };
}

export function registerWorkspaceCopyIpc<
  Event,
  Operation extends { workspace: RegistryEntry; signal: AbortSignal },
>(
  boundary: OperationBoundary<Event, Operation>,
  dependencies: WorkspaceCopyIpcDependencies<Event>,
): void {
  const { findWorkspace, roots, workspaceRoots } = dependencies;

  async function assertCopyable(workspaceId: string): Promise<void> {
    const entry = findWorkspace(workspaceId);
    if (!entry)
      throw new WorkspaceCopyStoppedError("This workspace is not open. Open it and try again.");
    if (shareViewIsPresent(entry.shareView))
      throw new WorkspaceCopyStoppedError("Only the owner of this workspace can copy it.");
    if (entry.joinBootstrapPending)
      throw new WorkspaceCopyStoppedError(
        "This workspace hasn't finished its first sync, so it isn't all here to copy.",
      );
    if (
      !entry.remote &&
      !entry.pausedRemote &&
      !["synced", "unknown"].includes(await dependencies.readSyncHistory(entry.rootPath))
    )
      throw new WorkspaceCopyStoppedError(
        "This workspace has never synced. Turn sync on for it instead.",
      );
    if (dependencies.hasAgentRun(workspaceId))
      throw new WorkspaceCopyStoppedError(
        "An agent is working in this workspace. Wait for it to finish or stop it, then try again.",
      );
    const version = await dependencies.activeVersion(entry);
    if (version === null)
      throw new WorkspaceCopyStoppedError("dohc could not read this workspace. Restart dohc.");
    if (version !== "main")
      throw new WorkspaceCopyStoppedError("Switch to the Main version, then try again.");
  }

  // Beside the old folder, or in dohc's own place when that is inside another workspace.
  async function suggestedFolder(rootPath: string): Promise<string | null> {
    const name = `${folderSegment(basename(rootPath)) ?? "Workspace"} copy`;
    for (const base of [dirname(rootPath), dependencies.defaultRoot()]) {
      const folder = await freeFolder(base, name);
      if (folder === null) continue;
      try {
        await assertSeparateDestination(folder, workspaceRoots());
        roots.approveRoot(folder);
        return roots.usableRoot(folder);
      } catch {
        continue;
      }
    }
    return null;
  }

  registerOperations(boundary, workspaceCopyOperations, {
    previewWorkspaceCopy: async ({ workspaceId }, { operation }) => {
      await assertCopyable(workspaceId);
      const { rootPath } = operation.workspace;
      const source = await readCopySource(rootPath, {
        leave: new Set(),
        signal: operation.signal,
      });
      const plan = await planCollections(
        rootPath,
        source.files.map((file) => file.path),
        dependencies.collections(operation.workspace, operation.signal),
        operation.signal,
      );
      const canvases = await readCanvases(rootPath, source);
      const automations = await readAutomations(rootPath, source);
      return {
        destination: await suggestedFolder(rootPath),
        files: source.files.filter((file) => !plan.leave.has(file.path)).length,
        canvases: canvases.coming.length,
        canvasesLeft: named(canvases.left),
        automations: automations.coming.length,
        automationsLeft: named(automations.left),
        collections: plan.coming.map(({ name, savedAtMs, unsent }) => ({
          name,
          savedAtMs,
          unsent,
        })),
        collectionsLeft: plan.left,
        leftOut: leftOutNames(source.leftOut),
      };
    },
    copyWorkspace: async ({ workspaceId, destination }, { operation, event }) => {
      const chosen = roots.usableRoot(destination);
      if (!(await dependencies.confirmNewWorkspaceFolder(chosen, event)))
        throw cloudSyncFolderCancelledError();
      const { workspace } = operation;
      // Sync can't turn on or off for the old workspace while it is read.
      const report = await withWorkspaceSyncTransition(workspaceId, () =>
        copyWorkspace(
          {
            assertCopyable: () => assertCopyable(workspaceId),
            holdNotes: () => dependencies.holdNotes(workspace),
            workspaceRoots,
            createFolder: dependencies.createFolder,
            folderIdentity: dependencies.folderIdentity,
            collections: dependencies.collections(workspace, operation.signal),
            resolveReference: async (reference) =>
              (await dependencies.resolveReference(workspace, reference)) ?? { status: "unknown" },
            open: async (created) => {
              const sessions = dependencies.engineSessions();
              if (!sessions) throw new Error("dohc could not open the copy. Restart dohc.");
              return openUnlistedWorkspaceEngine(
                sessions,
                created,
                dependencies.openCollectionStore,
              );
            },
            register: dependencies.register,
          },
          { rootPath: workspace.rootPath, destination: chosen, signal: operation.signal },
        ),
      );
      return {
        workspaceId: report.workspace.workspaceId,
        rootPath: report.workspace.rootPath,
        files: report.files,
        canvases: report.canvases,
        collections: report.collections,
        collectionsLeft: report.collectionsLeft,
        automationsOff: named(report.automationsOff),
        automationsLeft: named(report.automationsLeft),
        canvasesLeft: named(report.canvasesLeft),
        widgetsLeft: report.widgetsLeft,
        leftOut: leftOutNames(report.leftOut),
      };
    },
  });
}
