// @vitest-environment jsdom
import "../testing/legendListMock";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  ShareHandoffStatus,
  SyncStatusResult,
  WorkspaceSummary as Workspace,
} from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { collectionChangesAdmitted } from "./collectionChangeShells";
import {
  abandonPendingCollectionFieldWrites,
  collectionWriteFailures,
  discardCollectionFieldWrite,
  enqueueCollectionFieldWrite,
  resetCollectionFieldWritesForTests,
  CollectionFieldWriteHost,
} from "./collections/recordFieldWrites";
import { DesktopRoot } from "./DesktopRoot";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import { resetSharedLocalDocumentsForTests } from "./sharedLocalDocument";
import { forgetSyncFailureNoticesForTests } from "./shell/useSyncFailureNotice";

vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, { ResizeObserver: ObserverStub, IntersectionObserver: ObserverStub });
});

const WORKSPACE: Workspace = {
  workspaceId: "ws-shell-test",
  rootPath: "/home/sam/dohc/personal",
  kind: "personal",
  mode: "local-first",
};

const OTHER_WORKSPACE: Workspace = {
  ...WORKSPACE,
  workspaceId: "ws-shell-other",
  rootPath: "/home/sam/dohc/other",
};

const SYNCED: SyncStatusResult = {
  state: "not-connected",
  pendingChangeCount: 0,
  lastSyncedAtMs: null,
  historyRecordingUnavailable: false,
  historyShareView: false,
  liveSessionsGeneration: 0,
};

const INSIDE_SETTINGS =
  "This folder is inside the folder that holds dohc's own settings, so it cannot be a workspace.";
const refused = (channel: string, message: string) =>
  new Error(`Error invoking remote method '${channel}': WorkspaceFolderRefusalError: ${message}`);

// The screens under test sit inside the canvas home, which DesktopRoot loads
// lazily. Its first import transforms the whole canvas module graph, which took
// 41 to 70 s on a busy Windows machine, far past one test's 10 s wait.
// Loading it once here keeps that cold transform out of the tests' waits.
beforeAll(async () => {
  await import("./canvas/CanvasShell");
}, 120_000);

afterEach(() => {
  cleanup();
  resetOrphanedDrafts();
  resetSharedLocalDocumentsForTests();
  forgetSyncFailureNoticesForTests();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// The real DesktopRoot over a registry that Remove from list changes, as
// main's forget does.
function renderRoot(registry: Workspace[], openFailure: Error) {
  let listed = registry;
  const openWorkspace = vi.fn(async () => ({ workspace: OTHER_WORKSPACE }));
  openWorkspace.mockRejectedValueOnce(openFailure);
  const forgetWorkspace = vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
    listed = listed.filter((workspace) => workspace.workspaceId !== workspaceId);
  });
  const named: Record<string, unknown> = {
    platform: "linux",
    getWorkspaceRegistry: vi.fn(async () => ({ workspaces: listed })),
    openWorkspace,
    forgetWorkspace,
    getUserSettings: vi.fn(async () => ({
      settings: DEFAULT_USER_SETTINGS,
      source: "default" as const,
    })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
    getSyncStatus: vi.fn(async () => SYNCED),
    cloudStatus: vi.fn(async () => ({
      connected: false,
      settled: true,
      email: "",
      serverUrl: "",
      workspaceSynced: false,
    })),
    listWorkspaceFiles: vi.fn(async () => ({ files: [], folders: [] })),
    listChatChannels: vi.fn(async () => ({ channels: [], fileThreads: [] })),
    listCollections: vi.fn(async () => ({ collections: [] })),
    listShareProposals: vi.fn(async () => ({ proposals: [] })),
    listOwnerLiveDocuments: vi.fn(async () => ({ documents: [] })),
    listOwnerLiveRefusals: vi.fn(async () => ({ refusals: [] })),
    listOwnerLiveRecoveryPackages: vi.fn(async () => ({ packages: [] })),
    listLiveDraftRecovery: vi.fn(async () => []),
    readCrashReport: vi.fn(async () => ({ report: null, sendTo: null })),
    listKeptTyping: vi.fn(async () => []),
    getCaptureRecoveryStatus: vi.fn(async () => ({ captureRecoveries: [], mergeRemovals: [] })),
    readCollectionCopiesLeft: vi.fn(async () => ({
      workspaces: [],
      recordUnreadable: false,
      sweepPending: false,
    })),
    readUsageRecord: vi.fn(async () => ({
      status: "readable" as const,
      enabled: false,
      since: null,
      incompleteDays: 0,
      rows: [],
      file: "/state/usage-record.json",
      setAside: null,
    })),
    listKeptCopies: vi.fn(async () => ({ keptCopies: [], more: false })),
    listAutomationHolds: vi.fn(async () => ({ holds: [], stops: [], unreadable: false })),
    registerChatDispatchNotices: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
      workspaceId,
      revision: 0,
      notices: [],
    })),
    listNotices: vi.fn(async () => ({ account: null, notices: [] })),
    takeWorkspacePathOpenFailures: vi.fn(async () => []),
    readOldWindowState: vi.fn(async () => null),
    takeConnectServerRequest: vi.fn(async () => null),
    getShareHandoffStatus: vi.fn(async (): Promise<ShareHandoffStatus> => ({ status: "idle" })),
    getDefaultWorkspaceRoot: vi.fn(async () => "/home/sam/dohc"),
  };
  const bridge = new Proxy(named, {
    get(target, key) {
      if (typeof key !== "string" || key === "then") return undefined;
      if (key in target) return target[key];
      if (/^on[A-Z]/u.test(key)) return () => () => undefined;
      return () => new Promise(() => undefined);
    },
  });
  vi.stubGlobal("dohcDesktop", bridge);
  render(
    <>
      <CollectionFieldWriteHost />
      <DesktopRoot />
    </>,
  );
  return { openWorkspace, forgetWorkspace };
}

async function openedNext(bridge: ReturnType<typeof renderRoot>) {
  await screen.findByRole("button", { name: "Settings" });
  expect(screen.queryByRole("button", { name: "Workspace menu" })).toBeNull();
  expect(screen.queryByText("Canvases")).toBeNull();
  expect(collectionChangesAdmitted(OTHER_WORKSPACE.workspaceId)).toBe(true);
  expect(bridge.openWorkspace).toHaveBeenLastCalledWith({
    workspaceId: OTHER_WORKSPACE.workspaceId,
  });
  expect(screen.queryByTestId("workspace-open-failed")).toBeNull();
}

describe("workspace open failure", () => {
  it("offers Remove from list when the folder can never be a workspace, then opens the next workspace", async () => {
    const bridge = renderRoot(
      [WORKSPACE, OTHER_WORKSPACE],
      refused("desktop:open-workspace", INSIDE_SETTINGS),
    );

    const recovery = await screen.findByTestId("workspace-open-failed");
    expect(recovery.textContent).toContain("dohc could not open this workspace");
    expect(recovery.textContent).toContain(INSIDE_SETTINGS);
    const remove = within(recovery).getByRole("button", { name: "Remove from list" });
    expect(document.activeElement).toBe(remove);
    expect(within(recovery).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(recovery).getByTestId("workspace-open-failed-folder").textContent).toBe(
      WORKSPACE.rootPath,
    );
    expect(recovery.textContent).not.toContain("Choose another workspace from the title bar");
    expect(within(recovery).getByRole("button", { name: "Copy details" })).toBeTruthy();

    fireEvent.click(remove);
    await waitFor(() =>
      expect(bridge.forgetWorkspace).toHaveBeenCalledWith({ workspaceId: WORKSPACE.workspaceId }),
    );
    expect(screen.queryByTestId("workspace-remove-confirm")).toBeNull();
    await openedNext(bridge);
  });

  it("keeps Try again when the folder may come back, such as on a drive that is not connected", async () => {
    const bridge = renderRoot(
      [WORKSPACE, OTHER_WORKSPACE],
      new Error(
        "Error invoking remote method 'desktop:open-workspace': Error [ENOENT]: ENOENT: no such file or directory, stat '/home/sam/dohc/personal'",
      ),
    );

    const recovery = await screen.findByTestId("workspace-open-failed");
    expect(recovery.textContent).toContain("The file or folder is not there anymore.");
    expect(within(recovery).getByTestId("workspace-open-failed-folder").textContent).toBe(
      WORKSPACE.rootPath,
    );
    expect(within(recovery).getByRole("button", { name: "Open another workspace" })).toBeTruthy();
    expect(within(recovery).queryByRole("button", { name: "Remove from list" })).toBeNull();
    expect(within(recovery).getByRole("button", { name: "Copy details" })).toBeTruthy();

    fireEvent.click(within(recovery).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(bridge.openWorkspace).toHaveBeenCalledTimes(2));
    await screen.findByRole("button", { name: "Settings" });
    expect(bridge.forgetWorkspace).not.toHaveBeenCalled();
  });

  it("waits for an unsaved change from the previous workspace before opening a canvas home", async () => {
    enqueueCollectionFieldWrite(OTHER_WORKSPACE.workspaceId, "tasks", {
      recordId: "rec-1",
      recordPath: "tasks/one.md",
      field: "done",
      value: true,
    });
    abandonPendingCollectionFieldWrites("Could not save.");
    try {
      const bridge = renderRoot([WORKSPACE], new Error("Open failed"));
      const recovery = await screen.findByTestId("workspace-open-failed");
      expect(recovery.textContent).toContain("change in another workspace has not saved");
      expect(bridge.openWorkspace).not.toHaveBeenCalled();
      act(() => discardCollectionFieldWrite(collectionWriteFailures()[0]!.id));
      await waitFor(() =>
        expect(bridge.openWorkspace).toHaveBeenCalledWith({ workspaceId: WORKSPACE.workspaceId }),
      );
      expect(collectionChangesAdmitted(WORKSPACE.workspaceId)).toBe(false);
    } finally {
      resetCollectionFieldWritesForTests();
    }
  });
});
