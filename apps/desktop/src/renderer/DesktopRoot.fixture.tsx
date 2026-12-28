import "../testing/legendListMock";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, vi } from "vitest";
import type { ShareHandoffStatus, WorkspaceSummary as Workspace } from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import { stubDesktopBridge } from "./desktopBridge.fixture";
import { DesktopRoot } from "./DesktopRoot";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import { resetSharedLocalDocumentsForTests } from "./sharedLocalDocument";
import { forgetSyncFailureNoticesForTests } from "./shell/useSyncFailureNotice";

await vi.hoisted(async () => {
  const { stubObservers } = await import("./layout.testSupport");
  stubObservers();
});

export const WORKSPACE: Workspace = {
  workspaceId: "ws-shell-test",
  rootPath: "/home/sam/dohc/personal",
  kind: "personal",
  mode: "local-first",
};

export const OTHER_WORKSPACE: Workspace = {
  ...WORKSPACE,
  workspaceId: "ws-shell-other",
  rootPath: "/home/sam/dohc/other",
};

// Load the lazy canvas module before the tests start their 10 s waits.
// Its first transform took 41 to 70 s on a busy Windows machine.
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

export function renderDesktopRoot(overrides: Record<string, unknown>) {
  stubDesktopBridge({
    platform: "linux",
    getUserSettings: vi.fn(async () => ({
      settings: DEFAULT_USER_SETTINGS,
      source: "default" as const,
    })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
    listWorkspaceFiles: vi.fn(async () => ({ files: [], folders: [] })),
    listWorkspaceVersions: vi.fn(async () => ({ versions: [], activeVersionId: "main" })),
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
    listPrivateDrafts: vi.fn(async () => ({ drafts: [] })),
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
    ...overrides,
  });
  render(
    <>
      <CollectionFieldWriteHost />
      <DesktopRoot />
    </>,
  );
}
