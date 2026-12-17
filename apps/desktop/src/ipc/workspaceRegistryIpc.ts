import {
  defaultWorkspaceRoot,
  normalizeRootPath,
  validateWorkspaceRootChoice,
  WorkspaceFolderRefusalError,
} from "@dohc/workspace-core";
import type {
  CreatedWorkspace,
  createWorkspaceFolderWithFreshness,
  FreshWorkspaceFolder,
} from "../workspaces/createWorkspaceFolder";
import type { ForgottenShareViews } from "../workspaces/forgottenShareViews";
import type { Computer } from "../workspaces/syncHistory";
import { cloudSyncFolderCancelledError } from "../workspaces/cloudSyncFolder";
import { workspaceSummaryFor } from "../workspaces/workspaceSummaryProjection";
import {
  AttachWorkspaceFolderPayload,
  CreateLocalWorkspacePayload,
  DefaultShareRootPayload,
  DefaultShareRootResult,
  DefaultWorkspaceRootResult,
  OpenWorkspaceRequestPayload,
  PickWorkspaceRootResult,
  SyncStatusResult,
  WorkspaceIdPayload,
  WorkspaceRegistryResult,
  WorkspaceSummary,
  RevealWorkspaceFolderPayload,
} from "./bridgeContract";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { CHANNELS } from "./channels";

export function createWorkspaceRootApproval(effectiveHome: () => string) {
  // Workspace roots the main process itself produced — the default suggestion
  // and any folder the user chose through the real OS dialog. A renderer cannot
  // invent a path (e.g. ~/.ssh) it was never handed; create/attach roots must
  // be one of these or a descendant. Populated by getDefaultWorkspaceRoot and
  // pickWorkspaceRoot before the renderer can create/attach.
  const approvedRoots = new Set<string>();

  function approveRoot(rootPath: string): void {
    approvedRoots.add(normalizeRootPath(rootPath, process.platform));
  }

  function isApprovedRoot(normalized: string): boolean {
    for (const approved of approvedRoots) {
      // This is an exact capability-spelling check, not filesystem containment:
      // the approved root or requested workspace may not exist yet. The create
      // path separately resolves and validates its metadata directory.
      const prefix = approved.endsWith("/") ? approved : `${approved}/`;
      if (normalized === approved || normalized.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  }

  // Validates, canonicalizes, and confirms the root traces to a main-process
  // suggestion or dialog pick — a renderer cannot scope fs ops to a path it
  // invented. All downstream ops use the normalized root.
  function usableRoot(rootPath: string): string {
    const check = validateWorkspaceRootChoice(rootPath, effectiveHome(), process.platform);
    if (!check.ok) throw new WorkspaceFolderRefusalError(check.reason);
    if (!isApprovedRoot(check.normalized)) {
      throw new Error(
        "Workspace root must be chosen through dohc (the default location or the folder picker).",
      );
    }
    return check.normalized;
  }

  return { approveRoot, usableRoot };
}

export function registerWorkspaceRegistryIpcHandlers<Event>(dependencies: {
  registerHandler(channel: string, handler: (event: Event, payload: unknown) => unknown): void;
  assertTrustedSender(event: Event): void;
  app: { readonly isPackaged: boolean };
  dialog: {
    showOpenDialog(options: {
      properties: ("openDirectory" | "createDirectory")[];
    }): Promise<{ canceled: boolean; filePaths: string[] }>;
  };
  confirmPickedFolder?(picked: string, event: Event): Promise<boolean>;
  confirmNewWorkspaceFolder?(rootPath: string, event: Event): Promise<boolean>;
  roots: ReturnType<typeof createWorkspaceRootApproval>;
  effectiveHome(): string;
  // dohc's own state folder, which no workspace may be or contain.
  stateDir(): string;
  workspaceSummaries(): WorkspaceSummary[];
  prioritizePreferredWorkspace(workspaces: WorkspaceSummary[], event: Event): WorkspaceSummary[];
  createWorkspaceFolder: typeof createWorkspaceFolderWithFreshness;
  // This installation, which runs a new workspace's schedules.
  thisComputer(): Computer;
  // Retires every open binding for the workspace, then removes its registry
  // row. The folder on disk is left alone.
  forgetWorkspace(workspaceId: string): Promise<void>;
  showItemInFolder(path: string): void;
  /** Stop filing the notice for the folder an update of access saved into. */
  forgetAccessSaved(workspaceId: string): Promise<void>;
  openWorkspaceWindow(workspace: WorkspaceSummary): Promise<unknown>;
  openWorkspaceManager(): unknown;
  closeWindowOf(event: Event): void;
  registerPhysicalWorkspace(workspace: CreatedWorkspace): unknown;
  // Registers a folder Open folder chose, as the share the person forgot in
  // it when this computer saved one.
  forgottenShareViews: Pick<ForgottenShareViews, "reopen">;
  // New workspace's one default: a workspace made from nothing starts
  // trusted, in the folder that creation made. Every other way in starts in
  // Restricted Mode.
  trustNewWorkspace(workspace: CreatedWorkspace, fresh: FreshWorkspaceFolder): Promise<unknown>;
  refreshNativeWorkspaceSurfaces(): void;
  desktopMarks: {
    mark(name: string): void;
    measureSince(name: string, start: string): unknown;
  };
}): void {
  const {
    registerHandler,
    assertTrustedSender,
    app,
    dialog,
    confirmPickedFolder,
    confirmNewWorkspaceFolder,
    roots: { approveRoot, usableRoot },
    effectiveHome,
    stateDir,
    workspaceSummaries,
    prioritizePreferredWorkspace,
    createWorkspaceFolder,
    thisComputer,
    forgetWorkspace,
    showItemInFolder,
    openWorkspaceWindow,
    openWorkspaceManager,
    closeWindowOf,
    registerPhysicalWorkspace,
    forgottenShareViews,
    trustNewWorkspace,
    refreshNativeWorkspaceSurfaces,
    desktopMarks,
  } = dependencies;
  registerHandler(CHANNELS.pickWorkspaceRoot, async (event) => {
    assertTrustedSender(event);
    // Test seam: native dialogs cannot be driven by Playwright.
    const testPick = process.env.DOHC_TEST_PICK_PATH;
    if (process.env.DOHC_DESKTOP_TEST === "1" && !app.isPackaged && testPick) {
      if (confirmPickedFolder && !(await confirmPickedFolder(testPick, event))) {
        return PickWorkspaceRootResult.parse(null);
      }
      approveRoot(testPick);
      return PickWorkspaceRootResult.parse(testPick);
    }
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
    });
    const picked = result.canceled ? null : (result.filePaths[0] ?? null);
    if (picked && confirmPickedFolder && !(await confirmPickedFolder(picked, event))) {
      return PickWorkspaceRootResult.parse(null);
    }
    if (picked) approveRoot(picked);
    return PickWorkspaceRootResult.parse(picked);
  });

  registerHandler(CHANNELS.getWorkspaceRegistry, (event) => {
    assertTrustedSender(event);
    return WorkspaceRegistryResult.parse({
      workspaces: prioritizePreferredWorkspace(workspaceSummaries(), event),
    });
  });

  registerHandler(CHANNELS.getDefaultWorkspaceRoot, (event) => {
    assertTrustedSender(event);
    const root = defaultWorkspaceRoot(effectiveHome());
    approveRoot(root);
    return DefaultWorkspaceRootResult.parse(root);
  });

  // A share opened as its own view defaults to <default root>/shared/<id>.
  // The id is already restricted to [a-z0-9-] by the share code parser, so
  // it is a safe single segment. A membership names its workspace, and opens
  // in <default root>/<name>, or the first free `<name> 2`. Approving the
  // path here is what lets the renderer open the share without a folder
  // dialog.
  registerHandler(CHANNELS.getDefaultShareRoot, async (event, payload) => {
    assertTrustedSender(event);
    const input = DefaultShareRootPayload.parse(payload);
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(input.shareId)) {
      throw new Error("Invalid share id.");
    }
    const base = defaultWorkspaceRoot(effectiveHome());
    const segment = input.name === undefined ? null : folderSegment(input.name);
    const root =
      (segment === null ? null : await freeFolder(base, segment)) ??
      `${base}/shared/${input.shareId}`;
    approveRoot(root);
    return DefaultShareRootResult.parse(root);
  });

  registerHandler(CHANNELS.createLocalWorkspace, async (event, payload) => {
    assertTrustedSender(event);
    const input = CreateLocalWorkspacePayload.parse(payload);
    const rootPath = usableRoot(input.rootPath);
    if (confirmNewWorkspaceFolder && !(await confirmNewWorkspaceFolder(rootPath, event))) {
      throw cloudSyncFolderCancelledError();
    }
    desktopMarks.mark("workspace-create-start");
    // Create refuses a folder that already holds files, or a workspace:
    // Open an existing folder adopts one. Creation says whether it made this one.
    const { workspace: created, fresh } = await createWorkspaceFolder({
      rootPath,
      homeDir: effectiveHome(),
      stateDir: stateDir(),
      computer: thisComputer(),
      kind: input.kind,
      newFolderOnly: true,
    });
    desktopMarks.measureSince("workspace-create", "workspace-create-start");
    // Parse before register: a summary that fails the contract must never be
    // persisted into the registry, or every later registry read would throw
    // and the app would launch to a permanent blank window.
    const summary = WorkspaceSummary.parse(created);
    // Before registering, so no window shows the workspace before its trust.
    // Restricted Mode is what a failed write leaves, and one click undoes it.
    if (fresh) {
      await trustNewWorkspace(created, fresh).catch((error: unknown) => {
        console.warn("[desktop] could not trust a new workspace", error);
      });
    }
    registerPhysicalWorkspace(created);
    refreshNativeWorkspaceSurfaces();
    return summary;
  });

  registerHandler(CHANNELS.attachWorkspaceFolder, async (event, payload) => {
    assertTrustedSender(event);
    const input = AttachWorkspaceFolderPayload.parse(payload);
    const rootPath = usableRoot(input.rootPath);
    if (confirmNewWorkspaceFolder && !(await confirmNewWorkspaceFolder(rootPath, event))) {
      throw cloudSyncFolderCancelledError();
    }
    // Adopts an existing dohc workspace (manifest identity preserved) or
    // turns the folder into a fresh personal workspace in place.
    const { workspace: attached } = await createWorkspaceFolder({
      rootPath,
      homeDir: effectiveHome(),
      stateDir: stateDir(),
      computer: thisComputer(),
      kind: "personal",
    });
    // Parse-then-register (see createLocalWorkspace): a foreign manifest's
    // workspaceId is untrusted input — an oversized or non-hostname-safe id
    // must fail the attach with a visible error, not brick the registry.
    WorkspaceSummary.parse(attached);
    const entry = await forgottenShareViews.reopen(attached, registerPhysicalWorkspace);
    refreshNativeWorkspaceSurfaces();
    return workspaceSummaryFor(entry);
  });

  registerHandler(CHANNELS.forgetWorkspace, async (event, payload) => {
    assertTrustedSender(event);
    const input = WorkspaceIdPayload.parse(payload);
    await forgetWorkspace(input.workspaceId);
    refreshNativeWorkspaceSurfaces();
  });

  registerHandler(CHANNELS.openWorkspaceWindow, async (event, payload) => {
    assertTrustedSender(event);
    const input = WorkspaceIdPayload.parse(payload);
    const workspace = workspaceSummaries().find((entry) => entry.workspaceId === input.workspaceId);
    if (!workspace) throw new Error("That workspace is not in the registry.");
    await openWorkspaceWindow(workspace);
  });

  registerHandler(CHANNELS.openWorkspaceManager, (event) => {
    assertTrustedSender(event);
    openWorkspaceManager();
  });

  registerHandler(CHANNELS.closeThisWindow, (event) => {
    assertTrustedSender(event);
    closeWindowOf(event);
  });

  registerHandler(CHANNELS.revealWorkspaceFolder, (event, payload) => {
    assertTrustedSender(event);
    const input = RevealWorkspaceFolderPayload.parse(payload);
    const workspace = workspaceSummaries().find((entry) => entry.workspaceId === input.workspaceId);
    if (!workspace) throw new Error("That workspace is not in the registry.");
    if (input.accessSaved) {
      const saved = workspace.shareView?.accessSaved;
      if (!saved)
        throw new Error("This workspace has no recovery folder from an update of access.");
      showItemInFolder(join(workspace.rootPath, saved.folder));
      return dependencies.forgetAccessSaved(workspace.workspaceId);
    }
    showItemInFolder(
      input.recoveryCopies
        ? join(workspace.rootPath, ".dohc", "engine", "displaced")
        : workspace.rootPath,
    );
  });
}

export function registerOpenWorkspaceIpcHandler<
  Sender,
  Event extends { sender: Sender },
  Workspace extends CreatedWorkspace & { attachmentId: symbol },
  Operation extends {
    workspace: Workspace;
    assertCurrent(): void;
  },
>(dependencies: {
  registerHandler(channel: string, handler: (event: Event, payload: unknown) => unknown): void;
  assertTrustedSender(event: Event): void;
  withPhysicalWorkspaceOperation<Result>(
    workspaceId: string,
    work: (operation: Operation) => Result | Promise<Result>,
  ): Promise<Result>;
  rendererWorkspaceSessions: {
    open(
      sender: Sender,
      workspace: Workspace,
      documentId: string,
    ): Promise<{ isCurrent(): boolean }>;
  };
  setPreferredWorkspaceId(workspaceId: string, sender: Sender): void;
  markWorkspaceOpened(workspaceId: string): void;
  // The renderer finished opening this workspace, so it hears what main sends it.
  workspaceShown(workspaceId: string, sender: Sender): void;
  syncStatusWithOwnedProjection(
    workspace: Workspace,
    status: SyncStatusResult,
  ): Promise<SyncStatusResult>;
  openWorkspaceActivity(operation: Operation): Promise<SyncStatusResult>;
}): void {
  const {
    registerHandler,
    assertTrustedSender,
    withPhysicalWorkspaceOperation,
    rendererWorkspaceSessions,
    setPreferredWorkspaceId,
    markWorkspaceOpened,
    workspaceShown,
    syncStatusWithOwnedProjection,
    openWorkspaceActivity,
  } = dependencies;
  registerHandler(CHANNELS.openWorkspace, async (event, payload) => {
    assertTrustedSender(event);
    const input = OpenWorkspaceRequestPayload.parse(payload);
    return withPhysicalWorkspaceOperation(input.workspaceId, async (operation) => {
      const workspace = operation.workspace;
      const rendererSession = await rendererWorkspaceSessions.open(
        event.sender,
        workspace,
        input.rendererDocumentId,
      );
      setPreferredWorkspaceId(workspace.workspaceId, event.sender);
      const status = SyncStatusResult.parse(
        await syncStatusWithOwnedProjection(workspace, await openWorkspaceActivity(operation)),
      );
      operation.assertCurrent();
      if (!rendererSession.isCurrent()) {
        throw new Error("Workspace open stopped because this window changed workspaces.");
      }
      // The recency stamp is a manager convenience: only a finished open
      // earns it, and a registry write refusal must not fail the open.
      try {
        markWorkspaceOpened(workspace.workspaceId);
      } catch (error) {
        console.error(
          `[desktop] could not stamp the last open of ${workspace.workspaceId}:`,
          error,
        );
      }
      workspaceShown(workspace.workspaceId, event.sender);
      return status;
    });
  });
}

// A name as one folder every desktop can hold, or null when nothing usable
// is left. Separators and characters Windows refuses become spaces.
export function folderSegment(name: string): string | null {
  const segment = [...name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, " ").replace(/\s+/gu, " ")]
    .slice(0, 80)
    .join("")
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  if (segment.length === 0 || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/iu.test(segment)) return null;
  return segment;
}

// A folder directly inside `base`, or null. The name comes from the relay.
export async function freeFolder(base: string, segment: string): Promise<string | null> {
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const root = `${base}/${attempt === 1 ? segment : `${segment} ${attempt}`}`;
    if (dirname(resolve(root)) !== resolve(base)) return null;
    const entries = await readdir(root).catch((error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" ? [] : null,
    );
    if (entries !== null && entries.length === 0) return root;
  }
  return null;
}
