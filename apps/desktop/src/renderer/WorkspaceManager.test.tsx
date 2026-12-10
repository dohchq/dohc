// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopUserSettingsResult,
  KeptTyping,
  MenuCommand,
  ReadCrashReportResult,
  ReadDiagnosticsResult,
  ReportKinds,
  UpdateCheckResult,
} from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import type { Workspace } from "./DesktopWorkspaceShell";
import { deferred } from "../testing/deferred";
import { reportsNoticeText } from "./shell/useReportsNotice";
import { useInstallationNotices } from "./shell/installationNotices";
import type { ConnectionErrorReport } from "./shell/connectionNotices";
import { WorkspaceManager } from "./WorkspaceManager";

let menuListener: ((command: MenuCommand) => void) | null = null;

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
  workshopIslandOffered: vi.fn(async () => false),
  playWorkshopIsland: vi.fn(async () => ({
    workspaceId: "ws-island",
    rootPath: "/home/sam/dohc/Workshop Island",
    kind: "personal" as const,
    mode: "local-first" as const,
  })),
  listWorkspaceFiles: vi.fn(async () => ({ files: [] })),
  createWorkspaceFile: vi.fn(async () => ({ path: "notes/welcome.md" })),
  importWorkspaceFiles: vi.fn(async () => ({ imported: [], skipped: 0 })),
  cloudStatus: vi.fn(async () => ({ connected: false })),
  cloudLoginStart: vi.fn(),
  cloudJoinWorkspace: vi.fn(),
  listRelayShares: vi.fn(),
  retryShareHandoff: vi.fn(async () => undefined),
  dismissShareHandoff: vi.fn(async () => undefined),
  forgetWorkspace: vi.fn(async () => undefined),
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

  it("offers Workshop Island as a switch on the create card only where local apps run", async () => {
    const manager = (workspaces: typeof KNOWN) => (
      <WorkspaceManager
        workspaces={workspaces}
        current={null}
        onForgot={async () => []}
        onOpenWorkspace={() => {}}
      />
    );
    const { unmount } = render(manager([]));
    await locationReads("/home/sam/dohc/Personal");
    await waitFor(() => expect(bridge.workshopIslandOffered).toHaveBeenCalled());
    expect(screen.queryByTestId("workshop-island")).toBeNull();
    expect(screen.getByRole("button", { name: "Create workspace" })).toBeTruthy();
    unmount();

    // Create waits for the answer, so an early Enter can't make a different workspace than shown.
    const offered = deferred<boolean>();
    bridge.workshopIslandOffered.mockReturnValueOnce(offered.promise);
    const first = render(manager([]));
    await locationReads("/home/sam/dohc/Personal");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Create workspace" }).disabled,
    ).toBe(true);
    await act(async () => offered.resolve(true));
    // On at first for someone with no workspace yet.
    expect(
      screen.getByRole("switch", { name: "Workshop Island" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Create and play" }).disabled,
    ).toBe(false);
    first.unmount();

    bridge.workshopIslandOffered.mockResolvedValueOnce(true);
    render(manager(KNOWN));
    const toggle = await screen.findByRole("switch", { name: "Workshop Island" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("button", { name: "Create workspace" })).toBeTruthy();
  });

  it("creates the named workspace with the island while the switch is on", async () => {
    const user = userEvent.setup();
    const onOpenWorkspace = vi.fn();
    bridge.workshopIslandOffered.mockResolvedValueOnce(true);
    bridge.playWorkshopIsland.mockRejectedValueOnce(
      new Error("A folder named Trip is already there. Choose another name."),
    );
    render(
      <WorkspaceManager
        workspaces={[]}
        current={null}
        onForgot={async () => []}
        onOpenWorkspace={onOpenWorkspace}
      />,
    );
    await screen.findByRole("button", { name: "Create and play" });
    await user.keyboard("Trip{Enter}");
    expect(bridge.playWorkshopIsland).toHaveBeenCalledWith({ rootPath: "/home/sam/dohc/Trip" });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "A folder named Trip is already there. Choose another name.",
    );
    expect(onOpenWorkspace).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Create and play" }));
    await waitFor(() =>
      expect(onOpenWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: "ws-island" }),
        true,
      ),
    );
    expect(bridge.createLocalWorkspace).not.toHaveBeenCalled();
  });

  it("turns the island off from the switch without creating anything", async () => {
    const user = userEvent.setup();
    const onOpenWorkspace = vi.fn();
    bridge.workshopIslandOffered.mockResolvedValueOnce(true);
    render(
      <WorkspaceManager
        workspaces={[]}
        current={null}
        onForgot={async () => []}
        onOpenWorkspace={onOpenWorkspace}
      />,
    );
    const toggle = await screen.findByRole("switch", { name: "Workshop Island" });
    toggle.focus();
    // The switch is inside the form; Enter on it flips it and never submits.
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(bridge.playWorkshopIsland).not.toHaveBeenCalled();
    expect(bridge.createLocalWorkspace).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Create workspace" }));
    await waitFor(() =>
      expect(onOpenWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: "ws-1" }),
        undefined,
      ),
    );
    expect(bridge.createLocalWorkspace).toHaveBeenCalledWith({
      rootPath: "/home/sam/dohc/Personal",
      kind: "personal",
    });
    expect(bridge.playWorkshopIsland).not.toHaveBeenCalled();
  });

  it("shows a refused create beside the location and keeps the typed name", async () => {
    const user = userEvent.setup();
    bridge.createLocalWorkspace.mockRejectedValueOnce(
      new Error("That folder name is not allowed."),
    );
    render(
      <WorkspaceManager
        workspaces={[]}
        current={null}
        onForgot={async () => []}
        onOpenWorkspace={() => {}}
      />,
    );
    await locationReads("/home/sam/dohc/Personal");
    await user.keyboard("Trip? Lisbon{Enter}");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("That folder name is not allowed.");
    expect(
      alert.previousElementSibling?.contains(screen.getByTestId("new-workspace-location")),
    ).toBe(true);
    expect(nameField().value).toBe("Trip? Lisbon");
    expect(screen.getByRole("button", { name: /create workspace/i })).toHaveProperty(
      "disabled",
      false,
    );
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

  it.each([
    [
      "reserved id link",
      "ReservedWorkspaceIdError",
      "This folder's workspace ID, link, is reserved. Change workspaceId in .dohc/manifest.json, then open the folder again.",
    ],
  ])(
    "shows the attach refusal for %s in a toast and Notices, with Choose another folder",
    async (_case, name, body) => {
      bridge.attachWorkspaceFolder.mockRejectedValueOnce(
        new Error(`Error invoking remote method 'attachWorkspaceFolder': ${name}: ${body}`),
      );
      const user = userEvent.setup();
      const onReady = vi.fn();
      render(
        <WorkspaceManager
          workspaces={[]}
          current={null}
          onForgot={async () => []}
          onOpenWorkspace={onReady}
        />,
      );
      await user.click(await screen.findByRole("button", { name: "Open folder" }));
      const toast = await screen.findByTestId("workspace-shell-error");
      expect(toast.textContent?.startsWith(body)).toBe(true);
      expect(toast.textContent).not.toContain("/home/sam/projects/research");
      expect(within(toast).queryByRole("button", { name: "Try again" })).toBeNull();
      expect(within(toast).queryByTestId("workspace-shell-error-copy")).toBeNull();
      await user.click(within(toast).getByRole("button", { name: "Details" }));
      await user.click(within(toast).getByRole("button", { name: "Copy details" }));
      expect((await navigator.clipboard.readText()).split("\n")).toContain(
        "Chosen folder: /home/sam/projects/research",
      );
      expect(onReady).not.toHaveBeenCalled();
      await user.click(screen.getByTestId("notice-center-toggle"));
      const notices = screen.getByTestId("notice-center");
      const row = within(notices).getByText(body).closest("li")!;
      expect(within(row).queryByRole("button", { name: "Try again" })).toBeNull();

      await user.click(within(row).getByRole("button", { name: "Choose another folder" }));
      await waitFor(() =>
        expect(onReady).toHaveBeenCalledWith(
          expect.objectContaining({ workspaceId: "ws-attached" }),
          undefined,
        ),
      );
      expect(bridge.pickWorkspaceRoot).toHaveBeenCalledTimes(2);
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

  it("shows a failed removal in its dialog, then removes on the next try", async () => {
    const user = userEvent.setup();
    const synced = [KNOWN[0], { ...KNOWN[1], sync: "paused" as const }];
    const onForgot = vi.fn(async () => [KNOWN[0]]);
    const removal = deferred<undefined>();
    bridge.forgetWorkspace
      .mockRejectedValueOnce(new Error("disk full"))
      .mockReturnValueOnce(removal.promise);
    render(
      <WorkspaceManager
        workspaces={synced}
        current={null}
        onForgot={onForgot}
        onOpenWorkspace={() => {}}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "More for team" }));
    await user.click(screen.getByRole("menuitem", { name: "Remove from list" }));
    await user.click(screen.getByTestId("workspace-remove-confirm-button"));

    expect((await screen.findByTestId("workspace-remove-error")).textContent).toBe("disk full");
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
    expect(onForgot).not.toHaveBeenCalled();

    const confirm = screen.getByTestId("workspace-remove-confirm-button") as HTMLButtonElement;
    await user.click(confirm);
    expect(confirm.textContent).toBe("Removing…");
    expect(confirm.disabled).toBe(true);
    await act(async () => removal.resolve(undefined));
    await waitFor(() => expect(screen.queryByTestId("workspace-remove-confirm")).toBeNull());
    expect(bridge.forgetWorkspace).toHaveBeenLastCalledWith({ workspaceId: "ws-b" });
    expect(onForgot).toHaveBeenCalledOnce();
  });

  it("raises a failed open as a toast, then Try again opens it", async () => {
    const user = userEvent.setup();
    const onOpen = vi
      .fn<(workspace: Workspace) => Promise<void>>()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:open-workspace-window': Error: That folder is gone.",
        ),
      )
      .mockResolvedValueOnce(undefined);
    render(
      <WorkspaceManager
        workspaces={KNOWN}
        current={null}
        onForgot={async () => KNOWN}
        onOpenWorkspace={onOpen}
      />,
    );
    await user.click(await screen.findByTitle("/home/sam/dohc/team"));
    const toast = await screen.findByTestId("workspace-shell-error");
    expect(toast.textContent).toContain("That folder is gone.");
    expect(toast.textContent).not.toContain("remote method");
    expect(screen.getAllByTestId("workspace-manager-row")).toHaveLength(2);

    await user.click(screen.getByTestId("workspace-shell-error-retry"));
    await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(2));
  });

  it("serializes rapid toggle reversals, scopes Try again to the failed switch, and asks for notices only after commit", async () => {
    const user = userEvent.setup();
    let committed: DesktopUserSettingsResult = {
      settings: {
        ...structuredClone(DEFAULT_USER_SETTINGS),
        privacy: { usageReports: false, errorReports: true },
      },
      source: "stored",
    };
    const save1 = deferred<DesktopUserSettingsResult>();
    const save2 = deferred<DesktopUserSettingsResult>();
    const saves: Array<{
      settings: DesktopUserSettingsResult["settings"];
      base?: DesktopUserSettingsResult["settings"];
    }> = [];
    bridge.setUserSettings
      .mockImplementationOnce(async (payload) => {
        saves.push(payload);
        return save1.promise;
      })
      .mockImplementationOnce(async (payload) => {
        saves.push(payload);
        return save2.promise;
      });
    bridge.readReportsNotice.mockResolvedValueOnce({ usage: false, errors: true });

    const renderWith = (settings: DesktopUserSettingsResult) => (
      <WorkspaceManager
        workspaces={[]}
        current={null}
        userSettings={settings}
        onUserSettingsChange={(next) => {
          committed = next;
          view.rerender(renderWith(committed));
        }}
        onForgot={async () => []}
        onOpenWorkspace={() => {}}
      />
    );
    const view = render(renderWith(committed));
    expect(await screen.findByText(reportsNoticeText({ usage: false, errors: true }))).toBeTruthy();
    expect(bridge.readReportsNotice).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Privacy settings" }));
    const dialog = await screen.findByTestId("first-run-privacy-dialog");
    const usageSwitch = within(dialog).getByRole("switch", { name: "Send usage reports" });
    const errorSwitch = within(dialog).getByRole("switch", { name: "Send error reports" });

    await user.click(usageSwitch);
    expect(usageSwitch.getAttribute("aria-checked")).toBe("true");
    expect(bridge.readReportsNotice).toHaveBeenCalledTimes(1);

    await user.click(usageSwitch);
    expect(usageSwitch.getAttribute("aria-checked")).toBe("false");
    expect(saves).toHaveLength(1);
    expect(saves[0]!.base?.privacy.usageReports).toBe(false);
    expect(saves[0]!.settings.privacy.usageReports).toBe(true);

    const savedOn: DesktopUserSettingsResult = {
      settings: saves[0]!.settings,
      source: "stored",
    };
    await act(async () => {
      save1.resolve(savedOn);
    });
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(saves[1]!.base?.privacy.usageReports).toBe(true);
    expect(saves[1]!.settings.privacy.usageReports).toBe(false);
    expect(bridge.readReportsNotice).toHaveBeenCalledTimes(2);
    expect(usageSwitch.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      save2.resolve({ settings: saves[1]!.settings, source: "stored" });
    });
    await waitFor(() => expect(committed.settings.privacy.usageReports).toBe(false));

    bridge.setUserSettings
      .mockRejectedValueOnce(new Error("busy"))
      .mockImplementationOnce(async ({ settings }) => ({ settings, source: "stored" as const }))
      .mockImplementationOnce(async ({ settings }) => ({ settings, source: "stored" as const }));

    await user.click(usageSwitch);
    expect(await screen.findByText(/dohc could not save your settings\./i)).toBeTruthy();
    await waitFor(() => expect(usageSwitch.getAttribute("aria-checked")).toBe("false"));

    await user.click(errorSwitch);
    await waitFor(() => expect(committed.settings.privacy.errorReports).toBe(false));

    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(committed.settings.privacy).toEqual({
        usageReports: true,
        errorReports: false,
      }),
    );
  });

  it("reports cut-off privacy save failures to installation notices after unmount and reconciles broadcasts on rejection", async () => {
    const user = userEvent.setup();
    const initial: DesktopUserSettingsResult = {
      settings: {
        ...structuredClone(DEFAULT_USER_SETTINGS),
        privacy: { usageReports: false, errorReports: true },
      },
      source: "stored",
    };
    const broadcastOn: DesktopUserSettingsResult = {
      settings: {
        ...structuredClone(DEFAULT_USER_SETTINGS),
        privacy: { usageReports: true, errorReports: true },
      },
      source: "stored",
    };

    const firstSave = deferred<DesktopUserSettingsResult>();
    const saves: Array<{
      settings: DesktopUserSettingsResult["settings"];
      base?: DesktopUserSettingsResult["settings"];
    }> = [];
    bridge.readReportsNotice.mockResolvedValueOnce({ usage: false, errors: true });
    bridge.setUserSettings
      .mockImplementationOnce(async (payload) => {
        saves.push(payload);
        return firstSave.promise;
      })
      .mockImplementationOnce(async (payload) => {
        saves.push(payload);
        return { settings: payload.settings, source: "stored" };
      });

    let pushExternalSettings!: (next: DesktopUserSettingsResult) => void;
    function BroadcastHarness() {
      const [settings, setSettings] = useState<DesktopUserSettingsResult>(initial);
      pushExternalSettings = setSettings;
      return (
        <WorkspaceManager
          workspaces={[]}
          current={null}
          userSettings={settings}
          onUserSettingsChange={setSettings}
          onForgot={async () => []}
          onOpenWorkspace={() => {}}
        />
      );
    }

    const view = render(<BroadcastHarness />);
    expect(await screen.findByText(reportsNoticeText({ usage: false, errors: true }))).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Privacy settings" }));
    const dialog = await screen.findByTestId("first-run-privacy-dialog");
    const usageSwitch = within(dialog).getByRole("switch", { name: "Send usage reports" });

    await user.click(usageSwitch);
    await act(async () => {
      pushExternalSettings(broadcastOn);
    });
    await act(async () => {
      firstSave.reject(new Error("tray failed after write"));
    });
    expect(await screen.findByText(/tray failed after write/i)).toBeTruthy();
    expect(usageSwitch.getAttribute("aria-checked")).toBe("true");

    await user.click(usageSwitch);
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(saves[1]!.base?.privacy.usageReports).toBe(true);
    expect(saves[1]!.settings.privacy.usageReports).toBe(false);
    view.unmount();

    const cutOffSave = deferred<DesktopUserSettingsResult>();
    const installationErrors: ConnectionErrorReport[] = [];
    bridge.readReportsNotice.mockResolvedValueOnce({ usage: true, errors: true });
    bridge.setUserSettings
      .mockImplementationOnce(async () => cutOffSave.promise)
      .mockImplementationOnce(async ({ settings }) => ({ settings, source: "stored" }));

    function CutOffHarness() {
      const [showManager, setShowManager] = useState(true);
      useInstallationNotices((error) => installationErrors.push(error));
      return showManager ? (
        <>
          <WorkspaceManager
            workspaces={[]}
            current={null}
            userSettings={broadcastOn}
            onForgot={async () => []}
            onOpenWorkspace={() => {}}
          />
          <button type="button" onClick={() => setShowManager(false)}>
            Leave first run
          </button>
        </>
      ) : null;
    }

    render(<CutOffHarness />);
    expect(await screen.findByText(reportsNoticeText({ usage: true, errors: true }))).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Privacy settings" }));
    const cutOffDialog = await screen.findByTestId("first-run-privacy-dialog");
    await user.click(within(cutOffDialog).getByRole("switch", { name: "Send usage reports" }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Leave first run" }));

    await act(async () => {
      cutOffSave.reject(new Error("disk busy"));
    });
    await waitFor(() => expect(installationErrors).toHaveLength(1));
    expect(installationErrors[0]!.message).toContain("disk busy");
    installationErrors[0]!.retry?.();
    await waitFor(() => expect(bridge.setUserSettings).toHaveBeenCalledTimes(4));
  });
});
