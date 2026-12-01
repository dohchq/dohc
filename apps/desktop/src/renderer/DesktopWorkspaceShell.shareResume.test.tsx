// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import "./RelayShareDialog";
import "./settings/SettingsDialog";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { CloudStatusResult } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import {
  DesktopWorkspaceShell,
  OTHER_WORKSPACE,
  WORKSPACE,
  makeBridge,
  renderShell,
  shellBootstrapProps,
  storedStateWithTabs,
} from "./DesktopWorkspaceShell.testHarness";

const SIGNED_IN_LOCAL: CloudStatusResult = {
  connected: true,
  email: "me@dohc.test",
  serverUrl: "https://sync.dohc.test",
  workspaceSynced: false,
  workspaceSyncConnected: false,
};

const SIGNED_OUT_LOCAL: CloudStatusResult = {
  connected: false,
  workspaceSynced: false,
  workspaceSyncConnected: false,
};

const SYNCED_READY: CloudStatusResult = {
  connected: true,
  email: "me@dohc.test",
  serverUrl: "https://sync.dohc.test",
  workspaceSynced: true,
  workspaceSyncConnected: true,
  workspaceServerUrl: "https://sync.dohc.test",
};

function makeShareSetupBridge(initialCloud: CloudStatusResult) {
  let cloud = initialCloud;
  const cloudListeners = new Set<
    (event: { phase: "changed" | "ready"; sessionId: string | null }) => void
  >();
  const bridge = Object.assign(
    makeBridge(Promise.resolve(storedStateWithTabs(["notes/spec.md"]))),
    {
      cloudStatus: vi.fn(async () => cloud),
      onCloudSessionChanged: vi.fn(
        (callback: (event: { phase: "changed" | "ready"; sessionId: string | null }) => void) => {
          cloudListeners.add(callback);
          return () => cloudListeners.delete(callback);
        },
      ),
      cloudEnableSync: vi.fn(async () => {
        cloud = SYNCED_READY;
        return { enabled: true };
      }),
      cloudStopSync: vi.fn(async () => undefined),
      cloudLogout: vi.fn(async () => undefined),
      cloudLoginStart: vi.fn(async () => ({
        userCode: "WXYZ",
        verificationUri: "https://sync.dohc.test/device",
      })),
      cloudLoginPoll: vi.fn(async () => {
        cloud = SIGNED_IN_LOCAL;
        return { status: "complete" as const, email: "me@dohc.test" };
      }),
      listSharingAccess: vi.fn(async () => ({
        freshness: "fresh" as const,
        checkedAtMs: Date.now(),
        rows: [],
        nextCursor: null,
      })),
      listRelayShareLinks: vi.fn(async () => ({
        supportedLinkAccess: ["view", "comment"] as const,
        links: [],
        independentGrants: [],
      })),
      createRelayShare: vi.fn(),
      createRelayShareLink: vi.fn(),
    },
  );
  const readyFiles = {
    files: [{ path: "notes/spec.md", kind: "file" as const }],
    folders: ["notes"],
    visibility: { status: "ready" as const, rules: [] },
  };
  bridge.listWorkspaceFiles.mockResolvedValue(readyFiles);
  return {
    bridge,
    readyFiles,
    setCloud: (next: CloudStatusResult) => {
      cloud = next;
    },
    emitCloudSessionChanged: () => {
      for (const listener of cloudListeners) listener({ phase: "ready", sessionId: "session-2" });
    },
  };
}

async function openShareFromHeader(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
  await screen.findByTestId("markdown-edit-toggle");
  await waitFor(() => expect(screen.queryByTestId("markdown-open-state")).toBeNull());
  await user.click(await screen.findByTestId("file-share"));
  return screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
}

describe("first Share resume after sync and server setup", () => {
  it("resumes Share on the same target after enabling sync, without auto-inviting or creating links", async () => {
    const user = userEvent.setup();
    const { bridge } = makeShareSetupBridge(SIGNED_IN_LOCAL);
    renderShell(bridge);

    const dialog = await openShareFromHeader(user);
    expect(within(dialog).getByTestId("share-setup").dataset.reason).toBe("not-synced");
    await user.click(within(dialog).getByRole("button", { name: "Set up sync" }));

    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });
    expect(screen.queryByTestId("share-dialog")).toBeNull();

    const listCallsBefore = bridge.listWorkspaceFiles.mock.calls.length;
    await user.click(await screen.findByRole("switch", { name: "Sync this workspace" }));

    const resumed = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(screen.queryByTestId("settings-section-cloud")).toBeNull();
    expect(within(resumed).getByRole("heading", { name: "Share spec" })).toBeTruthy();
    expect(within(resumed).queryByTestId("share-setup")).toBeNull();
    expect(within(resumed).getByTestId("share-email")).toHaveProperty("disabled", false);
    expect(bridge.listWorkspaceFiles.mock.calls.length).toBeGreaterThan(listCallsBefore);
    expect(bridge.createRelayShare).not.toHaveBeenCalled();
    expect(bridge.createRelayShareLink).not.toHaveBeenCalled();
  });

  it("carries pending Share across sign-in to Settings while keeping sync opt-in, then resumes once sync turns on", async () => {
    const user = userEvent.setup();
    const { bridge } = makeShareSetupBridge(SIGNED_OUT_LOCAL);
    renderShell(bridge);

    const dialog = await openShareFromHeader(user);
    await user.click(within(dialog).getByRole("button", { name: "Connect server" }));

    await screen.findByTestId("cloud-sync-panel");
    await user.type(await screen.findByTestId("cloud-server-url"), "https://sync.dohc.test");
    await user.click(screen.getByTestId("cloud-connect-start"));
    await screen.findByTestId("cloud-user-code");

    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 6000 });
    expect(screen.queryByTestId("share-dialog")).toBeNull();
    expect(bridge.cloudEnableSync).not.toHaveBeenCalled();

    await user.click(await screen.findByRole("switch", { name: "Sync this workspace" }));
    const resumed = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(within(resumed).getByRole("heading", { name: "Share spec" })).toBeTruthy();
    expect(bridge.createRelayShare).not.toHaveBeenCalled();
    expect(bridge.createRelayShareLink).not.toHaveBeenCalled();
  });

  it("keeps pending Share intact when a nested Connect server dialog closes back to Settings", async () => {
    const user = userEvent.setup();
    const { bridge, setCloud, emitCloudSessionChanged } = makeShareSetupBridge(SIGNED_IN_LOCAL);
    renderShell(bridge);

    const dialog = await openShareFromHeader(user);
    await user.click(within(dialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });

    setCloud(SIGNED_OUT_LOCAL);
    await act(async () => emitCloudSessionChanged());
    await user.click(await screen.findByTestId("settings-cloud-connect"));
    await screen.findByTestId("cloud-sync-panel");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("cloud-sync-panel")).toBeNull());
    expect(screen.getByTestId("settings-section-cloud")).toBeTruthy();

    setCloud(SIGNED_IN_LOCAL);
    await act(async () => emitCloudSessionChanged());
    await user.click(await screen.findByRole("switch", { name: "Sync this workspace" }));
    const resumed = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(within(resumed).getByRole("heading", { name: "Share spec" })).toBeTruthy();
  });

  it("still resumes Share when Settings closes right after enabling sync before the presence refresh answers", async () => {
    const user = userEvent.setup();
    const { bridge, setCloud } = makeShareSetupBridge(SIGNED_IN_LOCAL);
    renderShell(bridge);

    const dialog = await openShareFromHeader(user);
    await user.click(within(dialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });

    const slowRefresh = deferred<CloudStatusResult>();
    bridge.cloudEnableSync.mockImplementationOnce(async () => {
      setCloud(SYNCED_READY);
      bridge.cloudStatus.mockReturnValueOnce(slowRefresh.promise).mockResolvedValue(SYNCED_READY);
      return { enabled: true };
    });

    await user.click(await screen.findByRole("switch", { name: "Sync this workspace" }));
    await waitFor(() => expect(bridge.cloudEnableSync).toHaveBeenCalledOnce());
    await user.keyboard("{Escape}");

    const resumed = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(within(resumed).getByRole("heading", { name: "Share spec" })).toBeTruthy();
    await act(async () => slowRefresh.resolve(SYNCED_READY));
  });

  it("clears pending Share on cancelled setup or leaving Sync and sharing, and never reopens after a workspace switch", async () => {
    const user = userEvent.setup();
    const { bridge, setCloud, emitCloudSessionChanged } = makeShareSetupBridge(SIGNED_IN_LOCAL);
    vi.stubGlobal("dohcDesktop", bridge);
    const view = render(
      <DesktopWorkspaceShell
        workspace={WORKSPACE}
        workspaces={[WORKSPACE, OTHER_WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
      />,
    );

    const dialog = await openShareFromHeader(user);
    await user.click(within(dialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });

    await user.click(screen.getByRole("button", { name: "Appearance" }));
    setCloud(SYNCED_READY);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("settings-dialog")).toBeNull());
    expect(screen.queryByTestId("share-dialog")).toBeNull();

    setCloud(SIGNED_IN_LOCAL);
    await act(async () => {
      emitCloudSessionChanged();
    });
    const secondDialog = await openShareFromHeader(user);
    await user.click(within(secondDialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });

    setCloud(SYNCED_READY);
    view.rerender(
      <DesktopWorkspaceShell
        workspace={OTHER_WORKSPACE}
        workspaces={[WORKSPACE, OTHER_WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    expect(screen.queryByTestId("share-dialog")).toBeNull();
  });

  it("shows a warning and leaves Share closed when the target was deleted before resume", async () => {
    const user = userEvent.setup();
    const { bridge } = makeShareSetupBridge(SIGNED_IN_LOCAL);
    renderShell(bridge);

    const dialog = await openShareFromHeader(user);
    await user.click(within(dialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });

    bridge.listWorkspaceFiles.mockResolvedValue({
      files: [],
      folders: [],
      visibility: { status: "ready", rules: [] },
    });
    await user.click(await screen.findByRole("switch", { name: "Sync this workspace" }));

    await waitFor(() => expect(screen.queryByTestId("settings-section-cloud")).toBeNull());
    expect(screen.queryByTestId("share-dialog")).toBeNull();
    await user.click(screen.getByTestId("notice-center-toggle"));
    expect(screen.getByTestId("notice-center").textContent).toContain(
      "The item you selected to share is no longer in this workspace.",
    );
  });

  it("reports a fresh target read failure with Retry instead of claiming the target is missing", async () => {
    const user = userEvent.setup();
    const { bridge, readyFiles } = makeShareSetupBridge(SIGNED_IN_LOCAL);
    renderShell(bridge);

    const dialog = await openShareFromHeader(user);
    await user.click(within(dialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });

    bridge.listWorkspaceFiles
      .mockRejectedValueOnce(new Error("listing failed"))
      .mockResolvedValue(readyFiles);
    await user.click(await screen.findByRole("switch", { name: "Sync this workspace" }));

    await waitFor(() => expect(screen.queryByTestId("settings-section-cloud")).toBeNull());
    expect(screen.queryByTestId("share-dialog")).toBeNull();
    await user.click(screen.getByTestId("notice-center-toggle"));
    const center = screen.getByTestId("notice-center");
    expect(center.textContent).toContain("dohc could not check the selection to resume sharing.");
    await user.click(within(center).getByRole("button", { name: "Try again" }));

    const resumed = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(within(resumed).getByRole("heading", { name: "Share spec" })).toBeTruthy();
  });
});
