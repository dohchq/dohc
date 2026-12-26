// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopUserSettingsResult,
  KeptTyping,
  ReadCrashReportResult,
  ReadDiagnosticsResult,
  ReportKinds,
  UpdateCheckResult,
  WorkspaceSummary,
} from "../ipc/bridgeContract";
import type {
  EndedCopyActionResult,
  EndedCopyPreviewResult,
} from "@dohc/workspace-contracts/ended-copy";
import { WorkspaceManager } from "./WorkspaceManager";

const ENDED_PREVIEW: EndedCopyPreviewResult = {
  ok: true,
  copyId: "ws-ended",
  name: "Trip",
  folder: "/home/sam/dohc/trip",
  membership: false,
  unsent: ["notes/mine.md"],
  unsentTotal: 1,
  unsentComplete: true,
  recoveryCopies: 1,
  recoveryFolders: [".dohc/local/recovery"],
  typing: false,
  secrets: true,
  previewToken: "token-1",
};
const ENDED_DONE: EndedCopyActionResult = {
  ok: true,
  name: "Trip",
  folder: "/home/sam/dohc/trip",
};

const bridge = {
  getDefaultWorkspaceRoot: vi.fn(async () => "/home/sam/dohc"),
  pickWorkspaceRoot: vi.fn(async (): Promise<string | null> => "/home/sam/projects/research"),
  suggestWorkspaceFolderName: vi.fn(
    async (payload: { rootPath: string; name: string }) => payload.name,
  ),
  createLocalWorkspace: vi.fn(async () => ({
    workspaceId: "ws-1",
    rootPath: "/home/sam/dohc/personal",
    kind: "personal" as const,
    mode: "local-first" as const,
  })),
  attachWorkspaceFolder: vi.fn(async () => ({
    workspaceId: "ws-attached",
    rootPath: "/home/sam/projects/research",
    kind: "personal" as const,
    mode: "local-first" as const,
  })),
  getWorkspaceRegistry: vi.fn(async () => ({ workspaces: [] })),
  listWorkspaceFiles: vi.fn(async () => ({ files: [] })),
  createWorkspaceFile: vi.fn(async () => ({ path: "notes/welcome.md" })),
  importWorkspaceFiles: vi.fn(async () => ({ imported: [], skipped: 0 })),
  cloudStatus: vi.fn(async () => ({ connected: false })),
  readUsageRecord: vi.fn(async () => ({
    status: "readable" as const,
    enabled: false,
    since: null,
    rows: [],
    file: "/state/usage-record.json",
    setAside: null,
  })),
  cloudLoginStart: vi.fn(),
  cloudJoinWorkspace: vi.fn(),
  listRelayShares: vi.fn(),
  retryShareHandoff: vi.fn(async () => undefined),
  dismissShareHandoff: vi.fn(async () => undefined),
  forgetWorkspace: vi.fn(async () => undefined),
  previewEndedCopy: vi.fn(async (): Promise<EndedCopyPreviewResult> => ENDED_PREVIEW),
  trashEndedCopy: vi.fn(async (): Promise<EndedCopyActionResult> => ENDED_DONE),
  keepEndedCopy: vi.fn(async (): Promise<EndedCopyActionResult> => ENDED_DONE),
  revealWorkspaceFolder: vi.fn(async () => undefined),
  openWorkspaceWindow: vi.fn(async () => undefined),
  openWorkspaceManager: vi.fn(async () => undefined),
  closeThisWindow: vi.fn(async () => undefined),
  onMenuCommand: vi.fn(() => () => undefined),
  checkForUpdates: vi.fn(async (): Promise<UpdateCheckResult> => ({
    checked: true,
    state: { status: "checking", message: "Checking for updates" },
  })),
  getUpdateState: vi.fn(async () => ({ status: "idle" as const, message: "Up to date" })),
  onUpdateState: vi.fn(() => () => undefined),
  readCrashReport: vi.fn(async (): Promise<ReadCrashReportResult> => ({
    report: null,
    sendTo: null,
  })),
  sendCrashReport: vi.fn(async () => ({ sent: true })),
  dismissCrashReport: vi.fn(async () => undefined),
  markCrashReportRead: vi.fn(async () => undefined),
  onCrashReportChanged: vi.fn(() => () => undefined),
  onNoticesChanged: vi.fn(() => () => undefined),
  onSignInNotEnded: vi.fn(() => () => undefined),
  listKeptTyping: vi.fn(async (): Promise<KeptTyping[]> => []),
  dismissKeptTyping: vi.fn(async () => undefined),
  readReportsNotice: vi.fn(async (): Promise<ReportKinds> => ({ usage: false, errors: false })),
  acknowledgeReportsNotice: vi.fn(async () => undefined),
  setUserSettings: vi.fn(
    async ({
      settings,
    }: {
      settings: DesktopUserSettingsResult["settings"];
      base?: DesktopUserSettingsResult["settings"];
    }): Promise<DesktopUserSettingsResult> => ({
      settings,
      source: "stored",
    }),
  ),
  readDiagnostics: vi.fn(async (): Promise<ReadDiagnosticsResult> => ({
    text: "dohc diagnostics",
    available: { usage: true, errors: true },
  })),
  saveDiagnostics: vi.fn(async () => ({ saved: true })),
  windowRole: "workspace",
  platform: "linux" as NodeJS.Platform,
};

const KNOWN = [
  {
    workspaceId: "ws-a",
    rootPath: "/home/sam/dohc/personal",
    kind: "personal" as const,
    mode: "local-first" as const,
  },
  {
    workspaceId: "ws-b",
    rootPath: "/home/sam/dohc/team",
    kind: "personal" as const,
    mode: "local-first" as const,
  },
];

beforeEach(() => {
  vi.stubGlobal("dohcDesktop", bridge);
  // jsdom has no pointer capture; the resize handle only calls these.
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.hasPointerCapture = vi.fn(() => true);
  HTMLElement.prototype.releasePointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe("workspace manager", () => {
  it("offers typing kept from a workspace no longer listed, with no workspace open", async () => {
    const kept = {
      workspaceId: "joined-then-failed",
      recordId: "b".repeat(64),
      path: "plan.md",
      text: "typed while joining",
    };
    bridge.listKeptTyping.mockResolvedValueOnce([kept]);
    render(
      <WorkspaceManager
        workspaces={[]}
        current={null}
        onForgot={async () => []}
        onOpenWorkspace={() => {}}
      />,
    );
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    const row = screen.getByTestId("notice-kept-typing");
    expect(row.textContent).toContain("plan.md");
    fireEvent.click(within(row).getByTestId("recovery-dismiss"));
    fireEvent.click(within(row).getByTestId("recovery-dismiss-confirm"));
    await waitFor(() =>
      expect(bridge.dismissKeptTyping).toHaveBeenCalledWith({
        workspaceId: kept.workspaceId,
        recordId: kept.recordId,
      }),
    );
    await waitFor(() => expect(screen.queryByTestId("notice-kept-typing")).toBeNull());
  });
});

describe("workspace manager with registered workspaces", () => {
  it("asks first when the row holds more than its place, and Cancel keeps it", async () => {
    const user = userEvent.setup();
    const synced = [KNOWN[0], { ...KNOWN[1], sync: "on" as const, joinedChatCount: 2 }];
    render(
      <WorkspaceManager
        workspaces={synced}
        current={null}
        onForgot={async () => synced}
        onOpenWorkspace={() => {}}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "More for team" }));
    await user.click(screen.getByRole("menuitem", { name: "Remove from list" }));

    const dialog = screen.getByTestId("workspace-remove-confirm");
    expect(within(dialog).getByRole("heading").textContent).toBe("Remove team from this list?");
    expect(dialog.textContent).toContain(
      "Sync turns off. Turn it on again in Settings › Sync and sharing.",
    );
    expect(dialog.textContent).toContain("2 shared chats leave this workspace.");
    expect(dialog.textContent).toContain("open the invitations in your browser or on your phone");
    const confirm = screen.getByTestId("workspace-remove-confirm-button");
    expect(confirm.textContent).toBe("Remove from list");
    expect(confirm.className).not.toContain("danger");
    expect(bridge.forgetWorkspace).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(confirm);
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(screen.getByTestId("workspace-remove-cancel"));
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("workspace-remove-confirm")).toBeNull();
    expect(bridge.forgetWorkspace).not.toHaveBeenCalled();
  });
});

describe("a copy whose share ended", () => {
  const shareView = {
    shareId: "share-1",
    granterEmail: "alex@example.com",
    subjectName: "Trip",
    genericChatWritable: false,
    grantedSelector: { paths: ["itinerary.md"], versionId: null, access: "view" as const },
  };
  const copy = {
    ...KNOWN[1],
    workspaceId: "ws-ended",
    rootPath: "/home/sam/dohc/trip",
    shareView: { ...shareView, ended: true },
  } as WorkspaceSummary;

  async function openMenu() {
    const user = userEvent.setup();
    const onForgot = vi.fn(async () => []);
    render(
      <WorkspaceManager
        workspaces={[copy]}
        current={null}
        onForgot={onForgot}
        onOpenWorkspace={() => {}}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /^More for/ }));
    return { user, onForgot };
  }

  it("shows what exists only here before moving it to the trash", async () => {
    const { user, onForgot } = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Move to trash…" }));
    expect((await screen.findByTestId("ended-copy-unsent")).textContent).toBe("mine.md in notes");
    const dialog = screen.getByTestId("ended-copy-dialog");
    expect(dialog.textContent).toContain("1 file may exist only on this computer:");
    expect(dialog.textContent).toContain("1 recovery copy inside it may hold edits");
    expect(dialog.textContent).toContain("Look in .dohc/local/recovery first.");
    expect(dialog.textContent).toContain("restore trip from the trash");
    expect(dialog.textContent).toContain("secrets saved for it on this computer are deleted");
    expect(bridge.trashEndedCopy).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("ended-copy-confirm"));
    await waitFor(() => expect(screen.queryByTestId("ended-copy-dialog")).toBeNull());
    expect(bridge.trashEndedCopy).toHaveBeenCalledExactlyOnceWith({
      copyId: "ws-ended",
      previewToken: "token-1",
    });
    expect(bridge.keepEndedCopy).not.toHaveBeenCalled();
    expect(onForgot).toHaveBeenCalled();
  });

  it("offers nothing to confirm when it can't tell that the share ended", async () => {
    bridge.previewEndedCopy.mockResolvedValueOnce({
      ok: false,
      code: "unverified",
      reason: "dohc can't confirm that this share ended.",
    });
    const { user } = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Keep as my own files…" }));
    expect((await screen.findByTestId("ended-copy-problem")).textContent).toContain(
      "can't confirm",
    );
    expect(screen.getByTestId<HTMLButtonElement>("ended-copy-confirm").disabled).toBe(true);
    await user.click(screen.getByTestId("ended-copy-cancel"));
    expect(bridge.keepEndedCopy).not.toHaveBeenCalled();
  });
});
