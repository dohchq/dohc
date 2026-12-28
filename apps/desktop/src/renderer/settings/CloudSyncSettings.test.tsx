// @vitest-environment jsdom
import { SYNCED as SYNC_STATUS } from "../../testing/syncStatus";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CloudStatusResult,
  CloudStopSyncResult,
  SyncStatusResult,
} from "../../ipc/bridgeContract";
import { ipcWireError, readError } from "../../ipc/errorWords";
import {
  driveConnectionError,
  DRIVE_SERVER_ORIGIN,
  SIGN_IN_UNFINISHED,
} from "../../workspaces/cloudConfiguration";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CloudSyncSettings as Settings, type CloudSettings } from "./CloudSyncSettings";

const bridgeMock = {
  openExternalUrl: vi.fn(async () => {}),
  readServerAccountUsage: vi.fn(),
  previewWorkspaceCopy: vi.fn(),
  copyWorkspace: vi.fn(),
  cloudEnableSync: vi.fn(),
  cloudStopSync: vi.fn(),
  cloudLoginStart: vi.fn(),
  cloudLoginPoll: vi.fn(),
};

vi.mock("../bridge", () => ({
  bridge: () => bridgeMock,
}));
const opened = vi.hoisted(() => vi.fn());
// Its own test covers it.
vi.mock("./AccountDevicesRow", () => ({ AccountDevicesRow: () => null }));
vi.mock("../linkActivation", () => ({ openLinkExternally: opened }));
const lease = vi.hoisted(() => ({ keepAgain: vi.fn(), stop: vi.fn() }));
vi.mock("../collab/engineDocLease", () => ({ stopKeepingEngineDocs: lease.stop }));

const SIGNED_IN: CloudStatusResult = {
  connected: true,
  settled: true,
  email: "sam@hollis.studio",
  serverUrl: "https://dohc.hollis.studio",
  relayUrl: "https://relay.hollis.studio",
  workspaceSynced: false,
  workspaceSyncConnected: false,
  workspaceSecretState: "none",
};
const SYNCED: CloudStatusResult = {
  ...SIGNED_IN,
  workspaceSynced: true,
  workspaceSyncConnected: true,
};
const PAUSED_AT = Date.UTC(2026, 9, 14, 13, 5);
const PAUSE_BY_YOU: NonNullable<CloudStatusResult["syncPause"]> = {
  atMs: PAUSED_AT,
  author: { kind: "person", personId: "local-you", self: true },
};
const stopped = (workspaceId: string, syncPause = PAUSE_BY_YOU): CloudStopSyncResult => ({
  workspaceId,
  workspaceSynced: false,
  syncPause,
  status: {
    ...SYNC_STATUS,
    state: "local-changes",
    syncPause,
  },
});

function cloud(
  status: CloudStatusResult | null,
  overrides: Partial<CloudSettings> = {},
): CloudSettings {
  const onError = overrides.onError ?? vi.fn();
  return {
    status,
    unreadable: false,
    onChanged: vi.fn(),
    onConnect: vi.fn(),
    onError,
    beginEnableSync: () => onError,
    onAccountError: vi.fn(),
    onDeleteAccount: vi.fn(),
    ...overrides,
  };
}

const syncSwitch = () => screen.getByRole("switch", { name: "Sync this workspace" });

function CloudSyncSettings(props: ComponentProps<typeof Settings>) {
  return (
    <WorkspaceSessionProvider workspaceId={props.workspaceId}>
      <Settings {...props} />
    </WorkspaceSessionProvider>
  );
}

function usage(storageBytes: number, storageLimitBytes: number, billingUrl: string | null = null) {
  return {
    status: "available",
    usage: {
      planName: null,
      billingUrl,
      storageBytes,
      storageLimitBytes,
      workspaces: 1,
      workspaceLimit: 2,
      publications: 0,
      publicationLimit: 0,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  bridgeMock.readServerAccountUsage.mockReset().mockReturnValue(deferred<never>().promise);
  bridgeMock.cloudEnableSync.mockReset().mockResolvedValue(undefined);
  bridgeMock.cloudStopSync.mockReset().mockResolvedValue(stopped("ws-1"));
  lease.stop.mockReset().mockReturnValue(lease.keepAgain);
});

afterEach(cleanup);

describe("CloudSyncSettings", () => {
  it("uses the workspace's usual link opener for Manage plan", async () => {
    const billingUrl = "https://example.test/plan";
    bridgeMock.readServerAccountUsage.mockResolvedValueOnce(usage(1, 20, billingUrl));
    render(<CloudSyncSettings workspaceId="ws-1" cloud={cloud(SIGNED_IN)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Manage plan" }));
    expect(opened).toHaveBeenCalledWith(billingUrl);
    expect(bridgeMock.openExternalUrl).not.toHaveBeenCalled();
  });
  const liveStatus = { ...stopped("ws-1").status, syncPause: undefined, state: "synced" as const };
  const missing: SyncStatusResult = {
    ...liveStatus,
    state: "sync-failed",
    syncFailure: { cause: "workspace-unavailable", detail: "", sinceMs: 1, attempts: 1 },
  };
  it.each([
    { ...liveStatus, state: "conflict" as const, conflictCount: 1, signInExpired: true },
    { ...liveStatus, state: "sign-in-expired" as const },
  ])("keeps Sign in again available when sync reports $state", (syncStatus) => {
    const onSignInAgain = vi.fn();
    render(
      <CloudSyncSettings workspaceId="ws-1" cloud={cloud(SYNCED, { syncStatus, onSignInAgain })} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(onSignInAgain).toHaveBeenCalledOnce();
  });

  it("says how far this home's files are, and that nothing is lost while offline", () => {
    const status = {
      pendingChangeCount: 0,
      lastSyncedAtMs: null,
      historyRecordingUnavailable: false,
      historyShareView: false,
      liveSessionsGeneration: 0,
    };
    const line = (syncStatus: CloudSettings["syncStatus"]) => {
      cleanup();
      render(<CloudSyncSettings workspaceId="ws-1" cloud={cloud(SYNCED, { syncStatus })} />);
      return screen.queryByTestId("cloud-sync-progress")?.textContent ?? null;
    };
    expect(line({ ...status, state: "syncing", uploadedChangeCount: 1500 })).toBe(
      "Uploading… 1,500 changes sent so far.",
    );
    expect(line({ ...status, state: "synced", lastSyncedAtMs: PAUSED_AT })).toMatch(
      /^Files synced as of /,
    );
    // A conflict hides a failed upload, which leaves its count behind.
    expect(line({ ...status, state: "conflict", uploadedChangeCount: 500 })).toBeNull();
    // Sync can stop for an update right after it turns on, with only a Notices row.
    const update = { ...status, state: "update-required" as const, uploadedChangeCount: 500 };
    expect(line({ ...update, updateRequired: "app" })).toBe("Update dohc to sync");
    expect(line({ ...update, updateRequired: "server" })).toBe("Server needs an update");
    // An edit on its way, or one held back, isn't synced, whenever the last sync was.
    const synced = { ...status, state: "synced" as const, lastSyncedAtMs: PAUSED_AT };
    expect(line({ ...synced, state: "syncing" })).toBe("Syncing…");
    expect(line({ ...synced, state: "local-changes" })).toBeNull();
    expect(line({ ...synced, historyCaptureFailed: true, engineStoreRefused: null })).toBeNull();
    expect(line({ ...synced, syncNotRunning: true })).toBeNull();
    const failed = { ...status, state: "sync-failed" as const };
    const failure = { detail: "", sinceMs: 1, attempts: 1 };
    expect(line({ ...failed, syncFailure: { ...failure, cause: "server-unreachable" } })).toContain(
      "You can keep working",
    );
    // Any other failure has its own Notice, so this line claims nothing.
    expect(line({ ...failed, syncFailure: { ...failure, cause: "unknown" } })).toBeNull();
  });

  it("reads the usage again when a limit stops sync and when there is room", () => {
    const base = { ...stopped("ws-1").status, syncPause: undefined, lastSyncedAtMs: PAUSED_AT };
    const syncFailure = { cause: "limit-reached" as const, detail: "", sinceMs: 1, attempts: 1 };
    const page = (syncStatus: CloudSettings["syncStatus"]) => (
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={cloud({ ...SYNCED, sessionKey: "a" }, { syncStatus })}
      />
    );
    const { rerender } = render(page({ ...base, state: "synced" } as SyncStatusResult));
    expect(bridgeMock.readServerAccountUsage).toHaveBeenCalledOnce();
    rerender(page({ ...base, state: "sync-failed", syncFailure } as SyncStatusResult));
    expect(bridgeMock.readServerAccountUsage).toHaveBeenCalledTimes(2);
    rerender(page({ ...base, state: "synced" } as SyncStatusResult));
    expect(bridgeMock.readServerAccountUsage).toHaveBeenCalledTimes(3);
  });

  // Main refuses to enroll a shared view, so the page offers no switch that
  // could only fail. The session is the installation's, so the account stays.
  it("shows the account but no sync switch in a shared view", () => {
    render(<CloudSyncSettings workspaceId="ws-1" sharedView cloud={cloud(SIGNED_IN)} />);

    expect(screen.getByTestId("settings-row-account")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("offers a copy when turning sync on finds the server doesn't have the workspace", async () => {
    bridgeMock.cloudEnableSync.mockRejectedValueOnce(
      new Error("This server doesn't have this workspace for your account. Nothing was uploaded."),
    );
    const settings = cloud(SIGNED_IN);
    render(<CloudSyncSettings workspaceId="ws-1" cloud={settings} />);
    expect(screen.queryByTestId("settings-row-copy-workspace")).toBeNull();
    fireEvent.click(syncSwitch());
    expect(await screen.findByTestId("settings-row-copy-workspace")).toBeTruthy();
    expect(settings.onError).not.toHaveBeenCalled();
  });

  it("offers a copy when a synced workspace's server no longer has it", () => {
    const { rerender } = render(
      <CloudSyncSettings workspaceId="ws-1" cloud={cloud(SYNCED, { syncStatus: missing })} />,
    );
    expect(screen.getByTestId("settings-row-copy-workspace")).toBeTruthy();
    rerender(<CloudSyncSettings workspaceId="ws-1" cloud={cloud(SYNCED)} />);
    expect(screen.queryByTestId("settings-row-copy-workspace")).toBeNull();
  });

  it("closes a copy that is still running when another workspace opens", async () => {
    const none = { count: 0, names: [] };
    bridgeMock.previewWorkspaceCopy.mockResolvedValue({
      destination: "C:/work/Studio copy",
      files: 1,
      canvases: 0,
      canvasesLeft: none,
      automations: 0,
      automationsLeft: none,
      collections: [],
      collectionsLeft: [],
      leftOut: {
        secrets: none,
        untracked: none,
        ignoredFolders: none,
        links: none,
        folderRules: none,
        other: none,
      },
    });
    bridgeMock.copyWorkspace.mockReturnValue(deferred<never>().promise);
    const settings = (workspaceId: string) => (
      <CloudSyncSettings workspaceId={workspaceId} cloud={cloud(SYNCED, { syncStatus: missing })} />
    );
    const { rerender } = render(settings("ws-1"));
    fireEvent.click(screen.getByTestId("copy-workspace-open"));
    await screen.findByTestId("copy-workspace-destination");
    fireEvent.click(screen.getByTestId("copy-workspace-confirm"));
    expect(bridgeMock.copyWorkspace).toHaveBeenCalledOnce();
    rerender(settings("ws-2"));
    expect(screen.queryByTestId("copy-workspace-dialog")).toBeNull();
    expect(screen.getByTestId("copy-workspace-open")).toBeTruthy();
  });

  it("ignores a stop that answers after another workspace opened", async () => {
    const stop = deferred<CloudStopSyncResult>();
    bridgeMock.cloudStopSync.mockReturnValueOnce(stop.promise);
    const first = cloud(SYNCED);
    const { rerender } = render(<CloudSyncSettings workspaceId="ws-1" cloud={first} />);
    fireEvent.click(syncSwitch());

    const next = cloud(SYNCED);
    rerender(<CloudSyncSettings workspaceId="ws-2" cloud={next} />);
    expect(syncSwitch().getAttribute("aria-checked")).toBe("true");
    expect((syncSwitch() as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      stop.resolve(stopped("ws-1"));
    });

    expect(syncSwitch().getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByTestId("cloud-sync-paused")).toBeNull();
    expect(first.onChanged).toHaveBeenCalledOnce();
    expect(next.onChanged).not.toHaveBeenCalled();
  });

  // A hidden page shown again while main enables sync must not bring back its history.
  it.each([
    ["ends", false],
    ["fails", true],
  ])(
    "stops hidden pages keeping history at the switch, and again when the enable %s",
    async (_how, fails) => {
      const enable = deferred<void>();
      bridgeMock.cloudEnableSync.mockReturnValueOnce(enable.promise);
      render(
        <CloudSyncSettings workspaceId="ws-1" cloud={cloud(SIGNED_IN, { onError: vi.fn() })} />,
      );

      fireEvent.click(syncSwitch());
      expect(lease.stop).toHaveBeenCalledWith("ws-1");
      await act(async () => {
        if (fails) enable.reject(new Error("Relay unreachable."));
        else enable.resolve();
      });
      expect(lease.keepAgain).toHaveBeenCalledTimes(fails ? 1 : 0);
    },
  );

  it("opens the passphrase form without a premature length error and lets the user cancel", async () => {
    bridgeMock.cloudEnableSync
      .mockRejectedValueOnce(new Error("Passphrase required to protect synced secrets."))
      .mockRejectedValueOnce(new Error("Passphrase required to protect synced secrets."))
      .mockResolvedValueOnce(undefined);
    render(
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={cloud({ ...SIGNED_IN, workspaceSecretState: "protected-key-present" })}
      />,
    );

    fireEvent.click(syncSwitch());
    const input = await screen.findByTestId("cloud-sync-passphrase");
    expect(screen.queryByTestId("cloud-sync-error")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(document.activeElement).toBe(input);
    expect((syncSwitch() as HTMLButtonElement).disabled).toBe(true);

    // Cancel exits the passphrase form and re-enables the sync switch.
    fireEvent.click(screen.getByTestId("cloud-sync-passphrase-cancel"));
    expect(screen.queryByTestId("cloud-sync-passphrase")).toBeNull();
    expect((syncSwitch() as HTMLButtonElement).disabled).toBe(false);

    // Turning sync on again opens the form and validates short passphrases on submit.
    fireEvent.click(syncSwitch());
    const inputAgain = await screen.findByTestId("cloud-sync-passphrase");
    const submit = screen.getByTestId("cloud-sync-passphrase-submit") as HTMLButtonElement;
    fireEvent.change(inputAgain, { target: { value: "12345678901" } });
    submit.focus();
    fireEvent.click(submit);
    expect(bridgeMock.cloudEnableSync).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("cloud-sync-error").textContent).toBe(
      "Enter at least 12 characters to protect synced secrets.",
    );
    expect(document.activeElement).toBe(inputAgain);

    fireEvent.change(inputAgain, { target: { value: "123456789012" } });
    fireEvent.click(submit);

    await waitFor(() =>
      expect(bridgeMock.cloudEnableSync).toHaveBeenLastCalledWith({
        workspaceId: "ws-1",
        passphrase: "123456789012",
      }),
    );
    await waitFor(() => expect(syncSwitch().getAttribute("aria-checked")).toBe("true"));
    expect(screen.queryByTestId("cloud-sync-passphrase")).toBeNull();
  });

  it("distinguishes missing passphrase from confirmed protection on a synced workspace", () => {
    const { rerender } = render(
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={cloud(
          { ...SYNCED, workspaceSecretState: "protected-key-present" },
          { syncStatus: { ...liveStatus, protectedFiles: "need-passphrase" } },
        )}
      />,
    );
    const setButton = screen.getByTestId("cloud-protect-secrets");
    expect(setButton.textContent).toBe("Set passphrase");
    fireEvent.click(setButton);
    expect(screen.queryByTestId("cloud-sync-replace-warning")).toBeNull();

    rerender(
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={cloud(
          { ...SYNCED, workspaceSecretState: "protected-key-present" },
          { syncStatus: { ...liveStatus, protectedFilesConfirmed: true } },
        )}
      />,
    );
    fireEvent.click(screen.getByTestId("cloud-sync-passphrase-cancel"));
    const changeButton = screen.getByTestId("cloud-protect-secrets");
    expect(changeButton.textContent).toBe("Change passphrase");
    fireEvent.click(changeButton);
    expect(screen.getByTestId("cloud-sync-replace-warning")).toBeTruthy();
  });

  it("shows Set passphrase or Unlock even when cached cloudStatus still reports none", () => {
    const { rerender } = render(
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={cloud(
          { ...SYNCED, workspaceSecretState: "none" },
          { syncStatus: { ...liveStatus, protectedFiles: "need-passphrase" } },
        )}
      />,
    );
    expect(screen.getByTestId("cloud-protect-secrets").textContent).toBe("Set passphrase");

    rerender(
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={cloud(
          { ...SYNCED, workspaceSecretState: "none" },
          { syncStatus: { ...liveStatus, protectedFiles: "locked" } },
        )}
      />,
    );
    expect(screen.getByTestId("cloud-unlock-secrets").textContent).toBe("Unlock protected files");
  });

  it("invalidates a failed passphrase retry when the user clicks Cancel", async () => {
    const onError = vi.fn();
    bridgeMock.cloudEnableSync.mockRejectedValueOnce(new Error("Relay unreachable."));
    render(
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={cloud(
          { ...SYNCED, workspaceSecretState: "protected-key-present" },
          { syncStatus: { ...liveStatus, protectedFilesConfirmed: true }, onError },
        )}
      />,
    );

    fireEvent.click(screen.getByTestId("cloud-protect-secrets"));
    fireEvent.change(screen.getByTestId("cloud-sync-passphrase"), {
      target: { value: "replacement passphrase" },
    });
    fireEvent.click(screen.getByTestId("cloud-sync-passphrase-submit"));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByTestId("cloud-sync-passphrase-cancel"));
    const retry = onError.mock.calls[0]![0].retry as () => boolean;
    expect(retry()).toBe(false);
    expect(bridgeMock.cloudEnableSync).toHaveBeenCalledOnce();
  });

  it("refreshes usage after a partial upload and keeps the reason until sync is tried again", async () => {
    const reason =
      'dohc could not start syncing this workspace because it could not move Collection "List 22" to dohc Drive. The server is full.';
    const retry = deferred<void>();
    const mb = 1024 * 1024;
    let figures = usage(mb, 20 * mb);
    bridgeMock.readServerAccountUsage.mockImplementation(async () => figures);
    bridgeMock.cloudEnableSync
      .mockImplementationOnce(async () => {
        figures = usage(19 * mb, 20 * mb);
        throw new Error(reason);
      })
      .mockReturnValueOnce(retry.promise);
    const settings = cloud(SIGNED_IN);
    const page = (status: CloudStatusResult) => (
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={{ ...settings, status: { ...status, sessionKey: "owner" } }}
      />
    );
    const { rerender } = render(page(SIGNED_IN));
    await screen.findByText(/1 MB of 20 MB/);

    await act(async () => fireEvent.click(syncSwitch()));
    // The notice can be replaced by the next failure's, so the row says it too.
    expect(screen.getByTestId("cloud-sync-stopped").textContent).toBe(reason);
    expect(settings.onError).toHaveBeenCalledOnce();
    expect(syncSwitch().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("cloud-usage-summary").textContent).toContain("19 MB of 20 MB");

    fireEvent.click(syncSwitch());
    expect(bridgeMock.readServerAccountUsage).toHaveBeenCalledTimes(2);
    figures = usage(24 * mb, 40 * mb);
    await act(async () => retry.resolve());
    expect(syncSwitch().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("cloud-usage-summary").textContent).toContain("24 MB of 40 MB");
    expect(bridgeMock.readServerAccountUsage).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId("cloud-sync-stopped")).toBeNull();

    // An old reason doesn't come back when sync is paused later.
    rerender(page(SYNCED));
    await act(async () => rerender(page({ ...SIGNED_IN, syncPause: PAUSE_BY_YOU })));
    expect(screen.getByTestId("cloud-sync-paused")).toBeTruthy();
    expect(screen.queryByTestId("cloud-sync-stopped")).toBeNull();
  });

  it.each([
    "dohc couldn't turn on sync because dohc Drive is busy. Wait a minute, then turn on sync again. “Passphrases” is read-only until then.",
    'dohc could not start syncing this workspace because it could not move Collection "My passphrase list" to dohc Drive. The server is full.',
  ])("asks for no passphrase because a Collection's name has the word (%s)", async (reason) => {
    bridgeMock.cloudEnableSync.mockRejectedValueOnce(new Error(reason));
    render(<CloudSyncSettings workspaceId="ws-1" cloud={cloud(SIGNED_IN)} />);
    fireEvent.click(syncSwitch());
    expect((await screen.findByTestId("cloud-sync-stopped")).textContent).toBe(reason);
    expect(screen.queryByTestId("cloud-sync-passphrase")).toBeNull();
  });

  it.each(["another account", "another workspace"])(
    "drops the reason when the page shows %s",
    async (next) => {
      bridgeMock.cloudEnableSync.mockRejectedValueOnce(new Error("dohc Drive had a problem."));
      const settings = cloud({ ...SIGNED_IN, sessionKey: "owner" });
      const { rerender } = render(<CloudSyncSettings workspaceId="ws-1" cloud={settings} />);
      fireEvent.click(syncSwitch());
      await screen.findByTestId("cloud-sync-stopped");
      rerender(
        next === "another account" ? (
          <CloudSyncSettings
            workspaceId="ws-1"
            cloud={{ ...settings, status: { ...SIGNED_IN, sessionKey: "other" } }}
          />
        ) : (
          <CloudSyncSettings workspaceId="ws-2" cloud={settings} />
        ),
      );
      expect(screen.queryByTestId("cloud-sync-stopped")).toBeNull();
    },
  );
});

describe("Turn on dohc Drive", () => {
  const SIGNED_OUT: CloudStatusResult = {
    ...SIGNED_IN,
    connected: false,
    email: undefined,
    serverUrl: undefined,
    relayUrl: undefined,
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("signs in to dohc Drive in the browser, then syncs this workspace", async () => {
    vi.useFakeTimers();
    const settings = cloud(SIGNED_OUT);
    await startDrive(settings);
    bridgeMock.cloudLoginPoll
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "complete", email: "sam@hollis.studio" });
    expect(bridgeMock.cloudLoginStart).toHaveBeenCalledWith({
      serverUrl: "https://drive.dohc.computer",
    });
    expect(opened).toHaveBeenCalledWith("https://drive.dohc.computer/device?user_code=ABCD-EFGH");
    expect(screen.getByTestId("settings-drive-waiting").textContent).toContain("ABCD-EFGH");
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(bridgeMock.cloudLoginPoll).toHaveBeenCalledTimes(2);
    expect(bridgeMock.cloudLoginPoll).toHaveBeenCalledWith({ attempt: 7 });
    expect(bridgeMock.cloudEnableSync).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      loginAttempt: 7,
    });
    expect(settings.onChanged).toHaveBeenCalled();
    expect(screen.queryByTestId("settings-drive-waiting")).toBeNull();
  });

  it("keeps Drive retry and self-host available after Drive fails to connect", async () => {
    const settings = cloud(SIGNED_OUT);
    const wire = String(ipcWireError(driveConnectionError("code", 403)));
    bridgeMock.cloudLoginStart.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'desktop:cloud-login-start': ${wire}`),
    );
    render(<CloudSyncSettings workspaceId="ws-1" cloud={settings} />);
    expect(bridgeMock.cloudLoginStart).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByTestId("settings-cloud-drive")));
    expect(screen.getByText(/paused or unavailable right now/)).toBeTruthy();
    const report = vi.mocked(settings.onError).mock.calls[0]![0];
    expect(report.message).toBe("Could not connect to dohc Drive.");
    expect(readError(report.cause).cause).toContain("drive-code-http-403");
    fireEvent.click(screen.getByRole("button", { name: "About dohc Drive" }));
    expect(opened).toHaveBeenCalledWith("https://dohc.computer/#drive");
    expect(screen.getByTestId("settings-cloud-drive").hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByTestId("settings-cloud-connect"));
    expect(settings.onConnect).toHaveBeenCalledOnce();
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
  });

  it("says so when the browser denies the sign-in, and syncs nothing", async () => {
    vi.useFakeTimers();
    await startDrive(cloud(SIGNED_OUT));
    bridgeMock.cloudLoginPoll.mockResolvedValueOnce({ status: "denied" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByTestId("settings-drive-refused").textContent).toBe(
      "The request was denied in the browser.",
    );
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
  });

  // Signed out of a workspace that syncs, so Pause sync shows beside the Drive row.
  const SIGNED_OUT_SYNCED: CloudStatusResult = {
    ...SIGNED_OUT,
    workspaceSyncOwned: true,
    workspaceSynced: true,
    workspaceSyncConnected: false,
  };

  async function startDrive(settings: CloudSettings) {
    bridgeMock.cloudLoginStart.mockResolvedValue({
      userCode: "ABCD-EFGH",
      verificationUri: "https://drive.dohc.computer/device?user_code=ABCD-EFGH",
      attempt: 7,
    });
    bridgeMock.cloudLoginPoll.mockResolvedValue({ status: "pending" });
    const view = render(<CloudSyncSettings workspaceId="ws-1" cloud={settings} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("settings-cloud-drive"));
    });
    expect(screen.getByTestId("settings-drive-waiting")).toBeTruthy();
    return view;
  }

  it("keeps the approved sign-in through the protected-file step", async () => {
    vi.useFakeTimers();
    bridgeMock.cloudEnableSync.mockRejectedValueOnce(
      new Error("Passphrase required to protect synced secrets."),
    );
    const settings = cloud(SIGNED_OUT);
    const { rerender } = await startDrive(settings);
    bridgeMock.cloudLoginPoll.mockResolvedValueOnce({ status: "complete" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    rerender(
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={{
          ...settings,
          status: {
            ...SIGNED_IN,
            sessionKey: "approved",
            serverUrl: "https://drive.dohc.computer",
          },
        }}
      />,
    );
    fireEvent.change(screen.getByTestId("cloud-sync-passphrase"), {
      target: { value: "fixture passphrase" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("cloud-sync-passphrase-submit"));
    });
    expect(bridgeMock.cloudEnableSync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        loginAttempt: 7,
        passphrase: "fixture passphrase",
      }),
    );
  });

  it("clears the passphrase and invalidates its retry when the signed-in account changes", async () => {
    const onError = vi.fn();
    const settings = cloud({ ...SIGNED_IN, sessionKey: "owner" }, { onError });
    bridgeMock.cloudEnableSync
      .mockRejectedValueOnce(new Error("Passphrase required to protect synced secrets."))
      .mockRejectedValueOnce(new Error("Relay unavailable."));
    const { rerender } = render(<CloudSyncSettings workspaceId="ws-1" cloud={settings} />);
    fireEvent.click(syncSwitch());
    fireEvent.change(await screen.findByTestId("cloud-sync-passphrase"), {
      target: { value: "fixture passphrase" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("cloud-sync-passphrase-submit"));
    });
    expect(onError).toHaveBeenCalledOnce();
    rerender(
      <CloudSyncSettings
        workspaceId="ws-1"
        cloud={{
          ...settings,
          status: { ...SIGNED_IN, sessionKey: "other", email: "other@dohc.test" },
        }}
      />,
    );
    expect(screen.queryByTestId("cloud-sync-passphrase")).toBeNull();
    expect(onError.mock.calls[0]![0].retry()).toBe(false);
    expect(bridgeMock.cloudEnableSync).toHaveBeenCalledTimes(2);
  });

  it("signs in but stays paused when sync is paused while the browser waits", async () => {
    vi.useFakeTimers();
    await startDrive(cloud(SIGNED_OUT_SYNCED));
    await act(async () => {
      fireEvent.click(screen.getByTestId("cloud-pause-sync"));
    });
    expect(bridgeMock.cloudStopSync).toHaveBeenCalled();
    expect((screen.getByTestId("settings-drive-cancel") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("settings-drive-open-browser") as HTMLButtonElement).disabled).toBe(
      false,
    );
    bridgeMock.cloudLoginPoll.mockResolvedValueOnce({ status: "complete" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(bridgeMock.cloudLoginPoll).toHaveBeenCalledWith({ attempt: 7 });
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
    expect(screen.queryByTestId("settings-drive-waiting")).toBeNull();
    expect((screen.getByTestId("settings-cloud-drive") as HTMLButtonElement).disabled).toBe(false);
  });

  it("stays paused when sync is paused outside Settings while the browser waits", async () => {
    vi.useFakeTimers();
    const settings = cloud(SIGNED_OUT_SYNCED);
    const { rerender } = await startDrive(settings);
    const status = { ...SIGNED_OUT, syncPause: PAUSE_BY_YOU };
    rerender(<CloudSyncSettings workspaceId="ws-1" cloud={{ ...settings, status }} />);
    bridgeMock.cloudLoginPoll.mockResolvedValueOnce({ status: "complete" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(settings.onChanged).toHaveBeenCalled();
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
  });

  it("opens the browser again, and Cancel stops waiting", async () => {
    vi.useFakeTimers();
    await startDrive(cloud(SIGNED_OUT));
    opened.mockClear();
    fireEvent.click(screen.getByTestId("settings-drive-open-browser"));
    expect(opened).toHaveBeenCalledWith("https://drive.dohc.computer/device?user_code=ABCD-EFGH");
    fireEvent.click(screen.getByTestId("settings-drive-cancel"));
    expect(screen.queryByTestId("settings-drive-waiting")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(bridgeMock.cloudLoginPoll).not.toHaveBeenCalled();
    expect((screen.getByTestId("settings-cloud-drive") as HTMLButtonElement).disabled).toBe(false);
  });

  it("stops waiting when a sign-in finishes elsewhere, and enrolls nothing", async () => {
    vi.useFakeTimers();
    const settings = cloud(SIGNED_OUT);
    const { rerender } = await startDrive(settings);
    rerender(<CloudSyncSettings workspaceId="ws-1" cloud={{ ...settings, status: SIGNED_IN }} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(bridgeMock.cloudLoginPoll).not.toHaveBeenCalled();
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
    expect(settings.onError).not.toHaveBeenCalled();
    rerender(<CloudSyncSettings workspaceId="ws-1" cloud={settings} />);
    expect((screen.getByTestId("settings-cloud-drive") as HTMLButtonElement).disabled).toBe(false);
  });

  it("enrolls nothing when another sign-in replaced Drive's", async () => {
    vi.useFakeTimers();
    const settings = cloud(SIGNED_OUT);
    await startDrive(settings);
    // Main answers a poll only for the sign-in it names.
    bridgeMock.cloudLoginPoll.mockRejectedValueOnce(new Error("Server sign-in was cancelled."));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(bridgeMock.cloudLoginPoll).toHaveBeenCalledWith({ attempt: 7 });
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
    expect(settings.onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "Server sign-in was cancelled." }),
    );
    expect(screen.queryByText(/paused or unavailable right now/)).toBeNull();
    expect(screen.queryByTestId("settings-drive-waiting")).toBeNull();
  });

  describe("when the sign-in finishes but this page can't go on to sync", () => {
    const signedInOnly = "You're signed in to dohc Drive, but this home isn't syncing yet.";
    const onDrive = { ...SIGNED_IN, serverUrl: DRIVE_SERVER_ORIGIN };
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("says so when the page closed during the last check, and never starts sync itself", async () => {
      const settings = cloud(SIGNED_OUT);
      const { unmount } = await startDrive(settings);
      let answer!: (value: unknown) => void;
      bridgeMock.cloudLoginPoll.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      unmount();
      await act(async () => answer({ status: "complete", email: "sam@hollis.studio" }));
      expect(settings.onChanged).toHaveBeenCalled();
      expect(settings.onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: signedInOnly }),
      );
      // Try again opens this page, where the person turns sync on.
      expect(vi.mocked(settings.onError).mock.calls[0]![0].retry?.()).toBe(false);
      expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "says so when main fails after saving the sign-in, and Try again syncs (shell knows first: %s)",
      async (shellKnows) => {
        const settings = cloud(SIGNED_OUT);
        const { rerender } = await startDrive(settings);
        bridgeMock.cloudLoginPoll.mockImplementationOnce(async () => {
          if (shellKnows)
            rerender(
              <CloudSyncSettings workspaceId="ws-1" cloud={{ ...settings, status: onDrive }} />,
            );
          throw new Error(
            `Error invoking remote method 'desktop:cloud-login-poll': Error: ${SIGN_IN_UNFINISHED}`,
          );
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
        });
        expect(settings.onError).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ message: signedInOnly }),
        );
        expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
        await act(async () => {
          expect(vi.mocked(settings.onError).mock.calls[0]![0].retry?.()).toBe(true);
        });
        expect(bridgeMock.cloudEnableSync).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ workspaceId: "ws-1", loginAttempt: 7 }),
        );
      },
    );
  });

  it("offers the workspace's own server, not Drive, when it syncs with another one", () => {
    const settings = cloud({
      ...SIGNED_OUT_SYNCED,
      workspaceServerUrl: "https://dohc.hollis.studio",
    });
    render(<CloudSyncSettings workspaceId="ws-1" cloud={settings} />);
    expect(screen.queryByTestId("settings-cloud-drive")).toBeNull();
    expect(screen.getByTestId("settings-workspace-server").textContent).toContain(
      "dohc.hollis.studio",
    );
    fireEvent.click(screen.getByTestId("settings-cloud-connect"));
    expect(settings.onConnect).toHaveBeenCalledWith("https://dohc.hollis.studio");
  });

  it("names Drive where it would show your own server's address", () => {
    const onDrive = cloud({ ...SIGNED_IN, serverUrl: DRIVE_SERVER_ORIGIN });
    const { rerender } = render(<CloudSyncSettings workspaceId="ws-1" cloud={onDrive} />);
    const phone = screen.getByTestId("settings-row-connect-phone");
    expect(screen.getByTestId("cloud-connected-server").textContent).toBe("dohc Drive");
    expect(phone.textContent).toContain("dohc Drive");
    expect(phone.textContent).not.toContain(new URL(DRIVE_SERVER_ORIGIN).host);

    const onOwn = cloud({ ...SIGNED_IN, serverUrl: "https://dohc.hollis.studio" });
    rerender(<CloudSyncSettings workspaceId="ws-1" cloud={onOwn} />);
    expect(screen.getByTestId("cloud-connected-server").textContent).toBe(
      "https://dohc.hollis.studio",
    );
    expect(screen.getByTestId("settings-row-connect-phone").textContent).toContain(
      "dohc.hollis.studio",
    );
  });

  it("offers only Drive to a signed-out home that syncs with Drive, also while it is paused", async () => {
    const settings = cloud({ ...SIGNED_OUT_SYNCED, workspaceServerUrl: DRIVE_SERVER_ORIGIN });
    const wire = String(ipcWireError(driveConnectionError("discovery", 521)));
    bridgeMock.cloudLoginStart.mockRejectedValueOnce(new Error(wire));
    render(<CloudSyncSettings workspaceId="ws-1" cloud={settings} />);
    await act(async () => fireEvent.click(screen.getByTestId("settings-cloud-drive")));
    expect(screen.getByText(/paused or unavailable right now/).textContent).not.toContain(
      "your own server",
    );
    expect(screen.getByTestId("settings-cloud-drive").textContent).toBe("Try dohc Drive again");
    expect(screen.queryByTestId("settings-cloud-connect")).toBeNull();
  });

  it("syncs this home once a sign-in to your own server finishes", async () => {
    const taken = vi.fn();
    const settings = cloud(SIGNED_OUT, { signedInToSync: 9, onSignedInToSyncTaken: taken });
    const { rerender } = render(<CloudSyncSettings workspaceId="ws-1" cloud={settings} />);
    expect(taken).not.toHaveBeenCalled();
    const signedIn = { ...settings, status: { ...SIGNED_IN, sessionKey: "approved" } };
    await act(async () => rerender(<CloudSyncSettings workspaceId="ws-1" cloud={signedIn} />));
    expect(taken).toHaveBeenCalledOnce();
    expect(bridgeMock.cloudEnableSync).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      expectedSessionKey: "approved",
      loginAttempt: 9,
    });
  });
});
