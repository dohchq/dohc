// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopUserSettingsResult,
  KeptTyping,
  MenuCommand,
  ReadCrashReportResult,
  ReadDiagnosticsResult,
  ReportKinds,
  SignInNotEndedEvent,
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

let menuListener: ((command: MenuCommand) => void) | null = null;
let signInNotEnded: ((session: SignInNotEndedEvent) => void) | null = null;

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
  onMenuCommand: vi.fn((listener: (command: MenuCommand) => void) => {
    menuListener = listener;
    return () => {
      if (menuListener === listener) menuListener = null;
    };
  }),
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
  onSignInNotEnded: vi.fn((listener: (session: SignInNotEndedEvent) => void) => {
    signInNotEnded = listener;
    return () => {
      if (signInNotEnded === listener) signInNotEnded = null;
    };
  }),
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

const location = () => screen.getByTestId("new-workspace-location").textContent;
const locationReads = (path: string) => waitFor(() => expect(location()).toBe(path));
const nameField = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Workspace name" });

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
  vi.useRealTimers();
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

  it("keeps one warning for each sign-in Disconnect could not end, with no workspace open", async () => {
    render(
      <WorkspaceManager
        workspaces={[]}
        current={null}
        onForgot={async () => []}
        onOpenWorkspace={() => {}}
      />,
    );
    act(() => {
      signInNotEnded?.({ serverUrl: "https://files.example.test", email: "sam@example.test" });
      signInNotEnded?.({ serverUrl: "https://files.example.test", email: "lee@example.test" });
    });
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    const center = within(await screen.findByTestId("notice-center"));
    expect(center.getByText(/sign-in for sam@example\.test may still be active/)).toBeTruthy();
    expect(center.getByText(/sign-in for lee@example\.test may still be active/)).toBeTruthy();
  });

  const expectNameError = (message: string) => {
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(alert.id).toBe("new-workspace-name-error");
    expect(alert.querySelector("svg")?.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    expect(alert.nextElementSibling?.contains(screen.getByTestId("new-workspace-location"))).toBe(
      true,
    );
    expect(nameField().getAttribute("aria-invalid")).toBe("true");
    expect(nameField().getAttribute("aria-describedby")).toBe(alert.id);
    expect(nameField().className).toContain("shadow-[inset_0_-1px_0_var(--dohc-danger)]");
  };
  const expectNoNameError = () => {
    expect(screen.queryByRole("alert")).toBeNull();
    expect(nameField().hasAttribute("aria-invalid")).toBe(false);
    expect(nameField().hasAttribute("aria-describedby")).toBe(false);
    expect(nameField().className).not.toContain("danger");
  };

  it.each([["CON", 'Windows keeps "CON" for itself. Choose another name.']])(
    "says on Enter why Windows refuses %s, and creates nothing",
    async (typed, message) => {
      bridge.platform = "win32";
      try {
        const user = userEvent.setup();
        render(
          <WorkspaceManager
            workspaces={[]}
            current={null}
            onForgot={async () => []}
            onOpenWorkspace={() => {}}
          />,
        );
        await locationReads("\\home\\sam\\dohc\\Personal");
        const create = screen.getByRole("button", { name: /create workspace/i });
        await user.keyboard(typed);
        expectNoNameError();
        await user.keyboard("{Enter}");
        expectNameError(message);
        expect(document.activeElement).toBe(nameField());
        expect(create).toHaveProperty("disabled", false);
        expect(bridge.createLocalWorkspace).not.toHaveBeenCalled();

        await user.clear(nameField());
        await user.keyboard("Trip");
        expectNoNameError();
        await user.keyboard("{Enter}");
        expect(bridge.createLocalWorkspace).toHaveBeenCalledWith(
          expect.objectContaining({ rootPath: "/home/sam/dohc/Trip" }),
        );
      } finally {
        bridge.platform = "linux";
      }
    },
  );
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
  const copy = (view: object = {}) =>
    ({
      ...KNOWN[1],
      workspaceId: "ws-ended",
      rootPath: "/home/sam/dohc/trip",
      shareView: { ...shareView, ended: true, ...view },
    }) as WorkspaceSummary;

  async function openMenu(row: WorkspaceSummary) {
    const user = userEvent.setup();
    const onForgot = vi.fn(async () => []);
    render(
      <WorkspaceManager
        workspaces={[row]}
        current={null}
        onForgot={onForgot}
        onOpenWorkspace={() => {}}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /^More for/ }));
    return { user, onForgot };
  }

  it("shows what exists only here before moving it to the trash", async () => {
    const { user, onForgot } = await openMenu(copy());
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
    const { user } = await openMenu(copy());
    await user.click(screen.getByRole("menuitem", { name: "Keep as my own files…" }));
    expect((await screen.findByTestId("ended-copy-problem")).textContent).toContain(
      "can't confirm",
    );
    expect(screen.getByTestId<HTMLButtonElement>("ended-copy-confirm").disabled).toBe(true);
    await user.click(screen.getByTestId("ended-copy-cancel"));
    expect(bridge.keepEndedCopy).not.toHaveBeenCalled();
  });

  it("keeps a warning on screen, and the list updates once it is read", async () => {
    bridge.trashEndedCopy.mockResolvedValueOnce({
      ...ENDED_DONE,
      warning: "It stayed in the list.",
    });
    const { user, onForgot } = await openMenu(copy());
    await user.click(screen.getByRole("menuitem", { name: "Move to trash…" }));
    await screen.findByTestId("ended-copy-unsent");
    await user.click(screen.getByTestId("ended-copy-confirm"));
    expect((await screen.findByTestId("ended-copy-problem")).textContent).toBe(
      "It stayed in the list.",
    );
    expect(onForgot).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("ended-copy-cancel"));
    await waitFor(() => expect(onForgot).toHaveBeenCalled());
  });

  it("isn't offered for a share that hasn't ended", async () => {
    await openMenu(copy({ ended: false }));
    expect(screen.getByRole("menuitem", { name: "Remove from list" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /trash|my own files/ })).toBeNull();
  });
});
