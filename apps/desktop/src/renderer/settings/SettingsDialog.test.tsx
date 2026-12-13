// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render as renderUi,
  screen,
  waitFor,
  within,
  type RenderOptions,
} from "@testing-library/react";
import { useState, type ReactElement } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettingsResult } from "../../settings/userSettings";
import {
  DEFAULT_WORKSPACE_SETTINGS,
  mergeWorkspaceSettings,
  type WorkspaceSettingsPatch,
  type WorkspaceSettingsResult,
} from "../../workspaces/workspaceSettings";
import { Overlay } from "../Overlay";
import type {
  DohcDesktopBridge,
  ScheduleHostResult,
  UpdateStateEvent,
} from "../../ipc/bridgeContract";
import type { AccessAnswer, AccessShareRow } from "@dohc/workspace-contracts/access";
import { SettingsDialog } from "./SettingsDialog";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";

import { applyLookSettings } from "../theme";
import { deferred } from "../../testing/deferred";
import { useInstallationNotices } from "../shell/installationNotices";
import type { ConnectionErrorReport } from "../shell/connectionNotices";

// The workspace shell provides the session in production.
const render = (ui: ReactElement, options?: RenderOptions) =>
  renderUi(ui, {
    wrapper: ({ children }) => (
      <WorkspaceSessionProvider workspaceId="fixture">{children}</WorkspaceSessionProvider>
    ),
    ...options,
  });

const config = {
  command: "dohc-mcp",
  args: ["--workspace", "/home/sam/dohc/personal", "--home", "/state/home"],
  workspacePath: "/home/sam/dohc/personal",
  home: "/state/home",
};

let runActive = false;
let updateReady = false;
const idleUpdateState = {
  status: "idle" as const,
  message: "Updates have not been checked yet.",
  currentVersion: "1.2.3",
  channel: "latest" as const,
  canCheck: true,
  canInstall: false,
};
const availableUpdateState = {
  status: "available" as const,
  message: "dohc 1.2.4 is available.",
  currentVersion: "1.2.3",
  channel: "latest" as const,
  canCheck: false,
  canInstall: false,
  version: "1.2.4",
};
const readyUpdateState = {
  status: "ready" as const,
  message: "Update 1.2.4 is ready. Restart dohc to install it.",
  currentVersion: "1.2.3",
  channel: "latest" as const,
  canCheck: false,
  canInstall: true,
  version: "1.2.4",
};
type SettingsUpdateState = UpdateStateEvent;
const getDefaultMcpConfig = async (_payload: { workspaceId: string }) => config;

// The fake settings file. main merges each patch onto what is ON DISK, so the
// double keeps that state: merging onto the defaults every time would model
// less than the real save, and a second edit landing on a stale base would
// look correct here.
let workspaceSettingsOnDisk = DEFAULT_WORKSPACE_SETTINGS;

async function readWorkspaceSettings(): Promise<WorkspaceSettingsResult> {
  return {
    settings: workspaceSettingsOnDisk,
    source: workspaceSettingsOnDisk === DEFAULT_WORKSPACE_SETTINGS ? "default" : "stored",
  };
}

async function writeWorkspaceSettings(payload: {
  patch: WorkspaceSettingsPatch;
}): Promise<WorkspaceSettingsResult> {
  workspaceSettingsOnDisk = mergeWorkspaceSettings(workspaceSettingsOnDisk, payload.patch);
  return { settings: workspaceSettingsOnDisk, source: "stored" };
}

async function resetWorkspaceSettings(): Promise<WorkspaceSettingsResult> {
  workspaceSettingsOnDisk = DEFAULT_WORKSPACE_SETTINGS;
  return { settings: workspaceSettingsOnDisk, source: "stored" };
}

function sharingAnswer(lane: "granted" | "received"): AccessAnswer {
  const row: AccessShareRow =
    lane === "granted"
      ? {
          kind: "share",
          shareId: "share-plan",
          grantId: "grant-1",
          via: "named",
          granterUserId: "me",
          granterEmail: null,
          recipientUserId: "sam",
          recipientEmail: "sam@example.com",
          subjectName: null,
          sharerName: null,
          selector: { paths: ["notes/product-plan.md"], versionId: null },
          access: "edit",
          status: "active",
          generation: 1,
        }
      : {
          kind: "share",
          shareId: "share-funnel",
          grantId: "grant-2",
          via: "received",
          granterUserId: "sam",
          granterEmail: "sam@example.com",
          recipientUserId: "me",
          recipientEmail: null,
          subjectName: "funnel.csv",
          sharerName: "Sam",
          selector: { paths: ["data/funnel.csv"], versionId: null },
          access: "view",
          status: "active",
          generation: 1,
        };
  return {
    ref: null,
    rows: [row],
    visibility: "visible",
    unknownReason: null,
    coverage: {
      kind: lane === "granted" ? "granted" : "received-account",
      complete: true,
      observation: "interval",
    },
    checkedAtMs: 1,
    freshness: "fresh",
    nextCursor: null,
  };
}

type CloudSessionListener = Parameters<DohcDesktopBridge["onCloudSessionChanged"]>[0];

const bridge = {
  onWorkspaceActivity: vi.fn(() => () => {}),
  listChatChannels: vi.fn(async () => ({ channels: [], fileThreads: [] })),
  readDiagnostics: vi.fn(async () => ({
    text: "dohc diagnostics",
    available: { usage: false, errors: false },
  })),
  readUsageRecord: vi.fn(async () => ({
    status: "readable",
    enabled: true,
    file: "/state/dohc-usage.json",
    since: null,
    incompleteDays: 0,
    rows: [],
  })),
  requestAccessRefresh: vi.fn(async () => undefined),
  listSharingAccess: vi.fn(
    async ({ lane }: { workspaceId: string; lane: "granted" | "received" }) => sharingAnswer(lane),
  ),
  getWorkspaceRegistry: vi.fn(async () => ({ workspaces: [] })),
  listSites: vi.fn(async (_payload: { workspaceId: string }) => ({ sites: [] as unknown[] })),
  detectAgentTools: vi.fn(async () => ({ workingDirectory: "/workspace", tools: [] })),
  listAgentToolThreads: vi.fn(async () => ({ threads: [], limit: null })),
  readAgentToolThread: vi.fn(async () => ({ threadId: null })),
  chooseAgentToolThread: vi.fn(async () => undefined),
  getMcpConfig: vi.fn(getDefaultMcpConfig),
  getAgentRunStatus: vi.fn(async () => ({
    activeRun: runActive
      ? {
          id: "run-1",
          startedAt: 1,
          agentId: "terminal",
          onBehalfOf: "local",
          status: "running" as const,
        }
      : null,
    lastRun: null,
  })),
  startAgentRun: vi.fn(async () => {
    runActive = true;
    return {
      id: "run-1",
      startedAt: 1,
      agentId: "terminal",
      onBehalfOf: "local",
      status: "running" as const,
    };
  }),
  endAgentRun: vi.fn(async () => {
    runActive = false;
  }),
  runnerSelfTest: vi.fn(async () => ({ ok: true, detail: "self-test ok" })),
  readChatDispatchPaused: vi.fn(async () => ({ paused: false })),
  setChatDispatchPaused: vi.fn(async () => undefined),
  onChatDispatchPaused: vi.fn(() => () => undefined),
  readAgentsListening: vi.fn(async () => ({ agentIds: [] })),
  onAgentsListening: vi.fn(() => () => undefined),
  readPersonalAgents: vi.fn(async () => ({ accounts: [] })),
  onPersonalAgents: vi.fn(() => () => undefined),
  changePersonalAgent: vi.fn(async () => ({ ok: true, personalAgents: { accounts: [] } })),
  getUpdateState: vi.fn(async (): Promise<SettingsUpdateState> =>
    updateReady ? readyUpdateState : idleUpdateState,
  ),
  checkForUpdates: vi.fn(
    async (): Promise<{
      checked: boolean;
      state: SettingsUpdateState;
    }> => ({ checked: true, state: availableUpdateState }),
  ),
  downloadUpdate: vi.fn(async (): Promise<{ accepted: boolean; state: SettingsUpdateState }> => {
    updateReady = true;
    return { accepted: true, state: readyUpdateState };
  }),
  installUpdate: vi.fn(
    async (): Promise<{
      accepted: boolean;
      reason?: string;
      state: SettingsUpdateState;
    }> => ({
      accepted: updateReady,
      state: updateReady ? readyUpdateState : idleUpdateState,
    }),
  ),
  onUpdateState: vi.fn(() => () => {}),
  getUserSettings: vi.fn(async (): Promise<DesktopUserSettingsResult> => ({
    settings: DEFAULT_USER_SETTINGS,
    source: "default",
  })),
  setUserSettings: vi.fn(async (payload: { settings: typeof DEFAULT_USER_SETTINGS }) => ({
    settings: payload.settings,
    source: "stored" as const,
  })),
  resetUserSettings: vi.fn(async () => ({
    settings: DEFAULT_USER_SETTINGS,
    source: "stored" as const,
  })),
  getUserSettingsFilePath: vi.fn(async () => "/state/dohc-settings.json"),
  readScheduleHost: vi.fn(async (): Promise<ScheduleHostResult> => ({ kind: "this-computer" })),
  onScheduleHostChanged: vi.fn(() => () => undefined),
  onCloudSessionChanged: vi.fn((_listener: CloudSessionListener) => () => undefined),
  chooseScheduleHost: vi.fn(async (): Promise<ScheduleHostResult> => ({ kind: "this-computer" })),
  takeOverScheduleHost: vi.fn(async (): Promise<ScheduleHostResult> => ({ kind: "this-computer" })),
  listWorkspaceSecrets: vi.fn(async () => ({
    kind: "ready" as const,
    storage: "local" as const,
    secrets: [],
    limit: 50,
  })),
  setWorkspaceSecret: vi.fn(async () => ({
    kind: "ready" as const,
    storage: "local" as const,
    secrets: [],
    limit: 50,
  })),
  deleteWorkspaceSecret: vi.fn(async () => ({
    kind: "ready" as const,
    storage: "local" as const,
    secrets: [],
    limit: 50,
  })),
  listIncomingWebhooks: vi.fn(async () => ({
    kind: "unavailable" as const,
    message: "Incoming webhooks require a synced workspace.",
  })),
  createIncomingWebhook: vi.fn(),
  updateIncomingWebhook: vi.fn(),
  rotateIncomingWebhook: vi.fn(),
  deleteIncomingWebhook: vi.fn(),
  openUserSettingsFile: vi.fn(async () => undefined),
  getWorkspaceSettings: vi.fn(readWorkspaceSettings),
  setWorkspaceSettings: vi.fn(writeWorkspaceSettings),
  readWorkspaceTrust: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
    workspaceId,
    trusted: workspaceTrusted,
  })),
  requestWorkspaceTrust: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
    workspaceId,
    trusted: workspaceTrusted,
  })),
  restrictWorkspace: vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
    workspaceTrusted = false;
    return { workspaceId, trusted: false };
  }),
  onWorkspaceTrustChanged: vi.fn(() => () => undefined),
  resetWorkspaceSettings: vi.fn(resetWorkspaceSettings),
  setTitlebarTheme: vi.fn(async () => undefined),
  onUserSettingsChanged: vi.fn(
    (_listener: (result: DesktopUserSettingsResult) => void) => () => undefined,
  ),
  stepWindowZoom: vi.fn(async (payload: { step: "in" | "out" | "reset" }) => ({
    settings: {
      ...DEFAULT_USER_SETTINGS,
      appearance: {
        ...DEFAULT_USER_SETTINGS.appearance,
        zoomLevel: payload.step === "in" ? 1 : payload.step === "out" ? -1 : 0,
      },
    },
    source: "stored" as const,
  })),
};

// Copy MCP config and the run sit on the page of an agent you run, so a test of either lists one.
const listAgentYouRun = () =>
  bridge.getUserSettings.mockImplementation(async () => ({
    settings: {
      ...DEFAULT_USER_SETTINGS,
      agents: {
        terminal: {
          name: "Terminal",
          hue: "rose",
          changesFiles: true,
          enabled: false,
          timeoutMinutes: 30,
        },
      },
    },
    source: "stored",
  }));
const openAgent = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name }));

let workspaceTrusted = false;

beforeEach(() => {
  workspaceTrusted = false;
  runActive = false;
  updateReady = false;
  // vi.clearAllMocks() clears calls, not implementations: restore the fake
  // file and the default reads so one test cannot leak into the next.
  workspaceSettingsOnDisk = DEFAULT_WORKSPACE_SETTINGS;
  bridge.getWorkspaceSettings.mockImplementation(readWorkspaceSettings);
  bridge.setWorkspaceSettings.mockImplementation(writeWorkspaceSettings);
  bridge.resetWorkspaceSettings.mockImplementation(resetWorkspaceSettings);
  bridge.getUserSettings.mockImplementation(async () => ({
    settings: DEFAULT_USER_SETTINGS,
    source: "default",
  }));
  document.documentElement.dataset.theme = "";
  vi.stubGlobal("dohcDesktop", bridge);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("SettingsDialog", () => {
  it("skips the Members connection check when the window has no cloud controls", async () => {
    render(
      <SettingsDialog
        workspaceIsReady
        workspaceId="ws-1"
        workspacePath="/x"
        initialSection="members"
        onClose={() => {}}
      />,
    );
    await screen.findByTestId("settings-section-members");
    expect(screen.queryByTestId("settings-members-checking")).toBeNull();
    expect(screen.queryByTestId("settings-members-unreadable")).toBeNull();
  });

  it("shows this workspace's trust in Privacy, asks main to trust it, and restricts it again", async () => {
    render(
      <SettingsDialog
        workspaceIsReady
        workspaceId="ws-1"
        workspacePath="/x"
        initialSection="privacy"
        onClose={() => {}}
      />,
    );
    const control = await screen.findByTestId("workspace-trust-control");
    const restricted = within(control).getByRole("radio", { name: "Restricted Mode" });
    await waitFor(() => expect(restricted.getAttribute("aria-checked")).toBe("true"));

    await userEvent.click(within(control).getByRole("radio", { name: "Trusted" }));
    expect(bridge.requestWorkspaceTrust).toHaveBeenCalledWith({ workspaceId: "ws-1" });
    await waitFor(() => expect(restricted.getAttribute("aria-checked")).toBe("true"));

    workspaceTrusted = true;
    await userEvent.click(within(control).getByRole("radio", { name: "Trusted" }));
    await waitFor(() =>
      expect(
        within(control).getByRole("radio", { name: "Trusted" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );

    await userEvent.click(restricted);
    expect(bridge.restrictWorkspace).toHaveBeenCalledWith({ workspaceId: "ws-1" });
    await waitFor(() => expect(restricted.getAttribute("aria-checked")).toBe("true"));
  });

  it("says Reset user clears the name, and Undo puts the settings back", async () => {
    const named = {
      ...DEFAULT_USER_SETTINGS,
      profile: { preferredName: "Sam" },
      appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "dark" as const },
    };
    bridge.getUserSettings.mockImplementation(async () => ({ settings: named, source: "stored" }));
    const onNotice = vi.fn<(message: string, undo?: () => void) => void>();
    render(
      <SettingsDialog
        workspaceIsReady
        workspaceId="ws-1"
        workspacePath="/x"
        initialSection="advanced"
        onNotice={onNotice}
        onClose={() => {}}
      />,
    );
    const reset = await screen.findByRole("button", { name: "Reset user" });
    expect(screen.getByTestId("settings-row-reset-user").textContent).toContain("Clears your name");
    await userEvent.click(reset);
    const confirm = await screen.findByTestId("settings-confirm-reset-user");
    expect(confirm.textContent).toContain("clears your name");
    await userEvent.click(within(confirm).getByRole("button", { name: "Reset user" }));

    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith("Reset user settings", expect.any(Function)),
    );
    onNotice.mock.calls[0]![1]!();
    await waitFor(() =>
      expect(bridge.setUserSettings).toHaveBeenCalledWith({
        settings: named,
        base: DEFAULT_USER_SETTINGS,
      }),
    );
  });

  describe("a press outside Settings", () => {
    const backdrop = () => document.querySelector<HTMLElement>('[data-dohc-modal="true"]')!;

    const look = (accentColor: string) => {
      applyLookSettings({
        ...DEFAULT_USER_SETTINGS,
        appearance: { ...DEFAULT_USER_SETTINGS.appearance, accentColor },
      });
      return document.documentElement.style.getPropertyValue("--dohc-accent");
    };
    // Settings that unmounts once it closes, as the shell's does, beside the
    // installation notices a write it cut off reports to.
    const renderClosable = (initialSection: "general" | "appearance" | "advanced" | "agents") => {
      const onError = vi.fn();
      const report = vi.fn<(error: ConnectionErrorReport) => void>();
      function Notices() {
        useInstallationNotices(report);
        return null;
      }
      function Closable() {
        const [open, setOpen] = useState(true);
        const close = () => setOpen(false);
        return open ? (
          <Overlay onClose={close}>
            <SettingsDialog
              workspaceIsReady
              workspaceId="ws-1"
              workspacePath="/x"
              initialSection={initialSection}
              onError={onError}
              onClose={close}
            />
          </Overlay>
        ) : null;
      }
      render(
        <>
          <Notices />
          <Closable />
        </>,
      );
      return { onError, report };
    };

    it("reports a save that fails after Settings closed, and Try again sends it again", async () => {
      const user = userEvent.setup();
      const { onError, report } = renderClosable("general");
      const save = deferred<Awaited<ReturnType<typeof bridge.setUserSettings>>>();
      bridge.setUserSettings.mockImplementationOnce(() => save.promise);
      await user.type(await screen.findByTestId("general-preferred-name-input"), "Sam");
      await user.click(backdrop());
      expect(screen.queryByTestId("settings-dialog")).toBeNull();
      const change = bridge.setUserSettings.mock.lastCall![0];
      expect(change.settings.profile).toEqual({ preferredName: "Sam" });

      const cause = new Error("The settings file is read-only.");
      await act(async () => save.reject(cause));

      await waitFor(() => expect(report).toHaveBeenCalledOnce());
      expect(onError).not.toHaveBeenCalled();
      const [{ cause: reported, retry }] = report.mock.lastCall!;
      expect(reported).toBe(cause);
      bridge.setUserSettings.mockClear();
      const resent = deferred<Awaited<ReturnType<typeof bridge.setUserSettings>>>();
      bridge.setUserSettings.mockImplementationOnce(() => resent.promise);
      await act(async () => expect(retry?.()).toBe(true));
      expect(bridge.setUserSettings).toHaveBeenCalledExactlyOnceWith(change);
      // A look applied while Try again waits stays. Main's broadcast brings the file's.
      const newer = look("#884422");
      await act(async () => resent.resolve({ settings: DEFAULT_USER_SETTINGS, source: "stored" }));
      expect(document.documentElement.style.getPropertyValue("--dohc-accent")).toBe(newer);
      applyLookSettings(DEFAULT_USER_SETTINGS);
    });
  });

  it("does not let an old workspace's late Retry re-enable a new workspace's pending toggle", async () => {
    const user = userEvent.setup();
    const props = { workspacePath: "/x", initialSection: "agents" as const, onClose: () => {} };
    bridge.getMcpConfig.mockRejectedValueOnce(new Error("MCP unavailable"));
    listAgentYouRun();
    const view = render(<SettingsDialog workspaceIsReady workspaceId="ws-1" {...props} />);
    await openAgent("Terminal");
    await screen.findByTestId("mcp-load-error");
    const oldRetryRead = deferred<Awaited<ReturnType<typeof bridge.getAgentRunStatus>>>();
    bridge.getAgentRunStatus.mockImplementationOnce(() => oldRetryRead.promise);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    view.rerender(<SettingsDialog workspaceIsReady workspaceId="ws-2" {...props} />);
    await waitFor(() =>
      expect(screen.getByTestId("mcp-enable-toggle").hasAttribute("disabled")).toBe(false),
    );
    const starting = deferred<Awaited<ReturnType<typeof bridge.startAgentRun>>>();
    bridge.startAgentRun.mockImplementationOnce(() => starting.promise);
    await user.click(screen.getByTestId("mcp-enable-toggle"));
    await waitFor(() =>
      expect(bridge.startAgentRun).toHaveBeenCalledWith({
        workspaceId: "ws-2",
        agentId: "terminal",
      }),
    );
    await act(async () => {
      oldRetryRead.resolve({ activeRun: null, lastRun: null });
      await oldRetryRead.promise;
    });
    expect(screen.getByTestId("mcp-enable-toggle").hasAttribute("disabled")).toBe(true);
    await act(async () => {
      runActive = true;
      starting.resolve({
        id: "run-1",
        startedAt: 1,
        agentId: "terminal",
        onBehalfOf: "local",
        status: "running",
      });
      await starting.promise;
    });
    await waitFor(() =>
      expect(screen.getByTestId("mcp-enable-toggle").hasAttribute("disabled")).toBe(false),
    );
    expect(screen.getByTestId("mcp-status").getAttribute("data-state")).toBe("running");
  });
});
