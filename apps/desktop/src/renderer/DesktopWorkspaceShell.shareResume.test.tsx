// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import "./RelayShareDialog";
import "./settings/SettingsDialog";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type {
  AppViewRequest,
  AppViewResult,
  CloudStatusResult,
  PersonalAgentsEvent,
  SitePackageInfo,
} from "../ipc/bridgeContract";
import { APP_VIEWS_PER_WINDOW } from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { deferred } from "../testing/deferred";
import { initKeyboardNavigation, KEYBOARD_NAV_ATTRIBUTE } from "./keyboardNavigation";
import { siteTabPath } from "./workbench/workbenchState";
import { resetChosenColorsForTests } from "./workbench/chosenColors";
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
  settled: true,
  email: "me@dohc.test",
  serverUrl: "https://sync.dohc.test",
  workspaceSynced: false,
  workspaceSyncConnected: false,
};

const SIGNED_OUT_LOCAL: CloudStatusResult = {
  connected: false,
  settled: true,
  workspaceSynced: false,
  workspaceSyncConnected: false,
};

const SYNCED_READY: CloudStatusResult = {
  connected: true,
  settled: true,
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

  it("reopens Share on its setup band when Settings closes before sync is on, and when the status read fails", async () => {
    const user = userEvent.setup();
    const { bridge } = makeShareSetupBridge(SIGNED_IN_LOCAL);
    renderShell(bridge);

    const dialog = await openShareFromHeader(user);
    await user.click(within(dialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });
    await user.keyboard("{Escape}");

    const reopened = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(within(reopened).getByRole("heading", { name: "Share spec" })).toBeTruthy();
    expect(within(reopened).getByTestId("share-setup").dataset.reason).toBe("not-synced");

    await user.click(within(reopened).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });
    bridge.cloudStatus.mockRejectedValueOnce(new Error("The server did not answer in time."));
    await user.keyboard("{Escape}");

    const again = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(within(again).getByRole("heading", { name: "Share spec" })).toBeTruthy();
    expect(within(again).queryByTestId("share-setup")).toBeNull();
    const toast = await screen.findByTestId("workspace-shell-error");
    await user.click(within(toast).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("share-dialog")).getByTestId("share-setup").dataset.reason,
      ).toBe("not-synced"),
    );
    expect(bridge.createRelayShare).not.toHaveBeenCalled();
    expect(bridge.createRelayShareLink).not.toHaveBeenCalled();
  });

  it("drops pending Share when a Live documents copy closes Settings to open the copy", async () => {
    const user = userEvent.setup();
    const { bridge } = makeShareSetupBridge({
      ...SYNCED_READY,
      workspaceSyncConnected: false,
    });
    bridge.listOwnerLiveDocuments = vi.fn(async () => ({
      nextCursor: null,
      documents: [
        {
          path: "notes/spec.md",
          objectId: "object-spec",
          status: "unavailable" as const,
          reason: "conflict-parent-withheld" as const,
          canResume: false,
        },
      ],
    }));
    renderShell(bridge);

    const dialog = await openShareFromHeader(user);
    expect(within(dialog).getByTestId("share-setup").dataset.reason).toBe("other-account");
    await user.click(within(dialog).getByRole("button", { name: "Sync and sharing" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });
    await user.click(screen.getByRole("button", { name: "Open live documents" }));
    const live = await screen.findByTestId("live-documents-dialog");
    const statusReads = bridge.cloudStatus.mock.calls.length;
    await user.click(
      await within(live).findByRole("button", { name: "Make a copy of notes/spec.md" }),
    );

    await waitFor(() => expect(screen.queryByTestId("settings-section-cloud")).toBeNull());
    await waitFor(() => expect(bridge.cloudStatus.mock.calls.length).toBeGreaterThan(statusReads));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("share-dialog")).toBeNull();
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

  it("re-checks the version list when resuming a version Share and warns if the version disappeared", async () => {
    const user = userEvent.setup();
    const { bridge, setCloud, emitCloudSessionChanged } = makeShareSetupBridge(SIGNED_IN_LOCAL);
    const activeVersion = {
      id: "ver-draft",
      name: "Draft",
      kind: "named" as const,
      canMergeIntoMain: true,
      createdAtMs: 1_700_000_000_000,
    };
    const mainVersion = {
      id: "main",
      name: "Main",
      kind: "main" as const,
      canMergeIntoMain: false,
      createdAtMs: 1_700_000_000_000,
    };
    bridge.listWorkspaceVersions.mockResolvedValue({
      versions: [mainVersion, activeVersion],
      activeVersionId: "ver-draft",
    });
    renderShell(bridge);

    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    await user.click(await screen.findByTestId("version-menu-button"));
    await user.click(await screen.findByTestId("version-share"));

    const dialog = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(within(dialog).getByRole("heading", { name: 'Share version "Draft"' })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });

    const versionCallsBefore = bridge.listWorkspaceVersions.mock.calls.length;
    await user.click(await screen.findByRole("switch", { name: "Sync this workspace" }));

    const resumed = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(within(resumed).getByRole("heading", { name: 'Share version "Draft"' })).toBeTruthy();
    expect(bridge.listWorkspaceVersions.mock.calls.length).toBeGreaterThan(versionCallsBefore);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("share-dialog")).toBeNull());

    setCloud(SIGNED_IN_LOCAL);
    await act(async () => emitCloudSessionChanged());
    await user.click(await screen.findByTestId("version-menu-button"));
    await user.click(await screen.findByTestId("version-share"));
    const secondDialog = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    await user.click(within(secondDialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });

    bridge.listWorkspaceVersions.mockResolvedValue({
      versions: [mainVersion],
      activeVersionId: "main",
    });
    await user.click(await screen.findByRole("switch", { name: "Sync this workspace" }));
    await waitFor(() => expect(screen.queryByTestId("settings-section-cloud")).toBeNull());
    expect(screen.queryByTestId("share-dialog")).toBeNull();
    await user.click(screen.getByTestId("notice-center-toggle"));
    expect(screen.getByTestId("notice-center").textContent).toContain(
      "That version is no longer in this workspace.",
    );
  });
});

describe("Move 3 shell regressions", () => {
  it("shows a running personal agent's name in Notices as soon as readPersonalAgents settles", async () => {
    resetChosenColorsForTests();
    const user = userEvent.setup();
    const personalDeferred = deferred<PersonalAgentsEvent>();
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs(["notes/spec.md"])));
    bridge.readPersonalAgents.mockReturnValue(personalDeferred.promise);
    bridge.readAgentRunState.mockResolvedValue({
      workspaceId: WORKSPACE.workspaceId,
      revision: 1,
      active: true,
      run: {
        agentId: "personal-nova",
        agentRunId: "run-personal-1",
        threadId: "thread-1",
      },
    });
    renderShell(bridge);

    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    await user.click(screen.getByTestId("notice-center-toggle"));
    await waitFor(() =>
      expect(screen.getByTestId("notice-center").textContent).toContain("Agent running"),
    );

    await act(async () => {
      personalDeferred.resolve({
        accounts: [
          {
            accountKey: "acct-1",
            host: "sync.dohc.test",
            agentLinkOrigin: "https://sync.dohc.test",
            failure: null,
            roster: {
              revision: 1,
              workspaces: [],
              agents: [
                {
                  agentId: "personal-nova",
                  name: "Nova",
                  hue: "teal",
                  reportedProduct: null,
                  reportedVersion: null,
                  status: "active",
                  createdAtMs: 1_700_000_000_000,
                  signedInAtMs: 1_700_000_000_000,
                  lastActionAtMs: null,
                  reach: [],
                },
              ],
            },
          },
        ],
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("notice-center").textContent).toContain("Nova is running"),
    );
  });

  it("restores a pinned sidebar app and its paused Review app dialog after switching the sidebar away", async () => {
    const user = userEvent.setup();
    const datasetId = "00000000-0000-4000-8000-000000000001";
    const tableId = "00000000-0000-4000-8000-000000000020";
    const opId = "00000000-0000-4000-8000-000000000002";
    const site: SitePackageInfo = {
      root: "apps/trip",
      title: "Trip planner",
      kind: "static",
      confidence: "high",
      entryPath: "apps/trip/index.html",
      configPath: null,
      packagePath: null,
      packageManager: null,
      scripts: {},
      configuredScripts: {},
      configuredPreviewMode: null,
      configuredBuildOutput: null,
      buildOutputs: [],
      sourceFiles: ["apps/trip/index.html"],
      shareManifest: { ok: true, manifest: { entryPath: "apps/trip/index.html", assets: [] } },
      diagnostics: [],
      authority: { kind: "workspace" },
    };
    const bridge = Object.assign(makeBridge(Promise.resolve(null)), {
      listSites: vi.fn(async () => ({ sites: [site] })),
      getSitePackage: vi.fn(async () => site),
      startSitePreview: vi.fn(async () => ({
        siteRoot: "apps/trip",
        mode: "static" as const,
        url: "http://127.0.0.1:49152/",
        logs: [],
        exited: false,
        generation: 1,
      })),
      stopSitePreview: vi.fn(async () => undefined),
      onSitePreviewReplaced: vi.fn(() => () => undefined),
      getSitePreviewLogs: vi.fn(async () => ({ logs: [], exited: false })),
      dataset: vi.fn(async () => ({
        kind: "list" as const,
        datasets: [
          {
            datasetId,
            datasetPath: "data/orders/dataset.json",
            datasetAddressStatus: "available" as const,
            tables: [{ tableId, name: "Orders" }],
            operations: [{ operationId: opId, tableId, name: "submit" }],
          },
        ],
        nextCursor: null,
      })),
      listRelayShareLinks: vi.fn(async () => ({
        supportedLinkAccess: ["view", "comment"] as const,
        links: [],
        independentGrants: [],
      })),
      publishOwnerApp: vi.fn(async (request: { action: string }) => {
        if (request.action === "list") {
          return {
            kind: "listed" as const,
            publications: [
              {
                publicationId: "c".repeat(64),
                authorityRevision: 1,
                shareId: "share-trip",
                grantId: "grant-trip",
                active: true,
                linkCurrent: true,
                audience: "link" as const,
                datasetCapabilities: [
                  {
                    kind: "dataset" as const,
                    name: "Orders",
                    datasetId,
                    revision: 1,
                    revisionSha256: "a".repeat(64),
                    operationIds: [opId],
                    operations: [
                      {
                        operationId: opId,
                        name: "submit",
                        access: "link" as const,
                        readOnly: false,
                      },
                    ],
                  },
                ],
                collectionCapability: null,
                manifestUnavailable: false as const,
                appRoot: "apps/trip",
                sourceRevision: "b".repeat(64),
              },
            ],
            nextCursor: null,
          };
        }
        return { kind: "localListed" as const, publications: [] };
      }),
    });
    const settings = {
      ...DEFAULT_USER_SETTINGS,
      sidebar: {
        ...DEFAULT_USER_SETTINGS.sidebar,
        pinnedApps: { [WORKSPACE.workspaceId]: ["apps/trip"] },
      },
    };
    vi.stubGlobal("dohcDesktop", bridge);
    render(
      <DesktopWorkspaceShell
        workspace={WORKSPACE}
        workspaces={[WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        userSettings={{ settings, source: "stored" }}
        onSwitchWorkspace={() => {}}
      />,
    );

    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    await user.click(
      await within(screen.getByTestId("sidebar-apps")).findByRole("button", {
        name: "Trip planner",
      }),
    );

    await user.click(await screen.findByTestId("site-preview-review"));
    await user.click(await screen.findByText("Approved Collection access"));
    await user.click(await screen.findByTestId("app-review-open-collection"));

    await screen.findByTestId("app-review-return-bar");
    expect(screen.queryByTestId("app-publication-dialog")).toBeNull();

    await user.click(screen.getByTestId("app-review-return-button"));
    const restoredDialog = await screen.findByTestId("app-publication-dialog");
    expect(within(restoredDialog).getByRole("heading", { name: "Trip planner" })).toBeTruthy();
    expect(await within(restoredDialog).findByTestId("app-review-open-collection")).toBeTruthy();
  });

  it("resumes Share when a concurrent cloudStatus refresh supersedes the close-time refresh", async () => {
    const user = userEvent.setup();
    const { bridge, setCloud, emitCloudSessionChanged } = makeShareSetupBridge(SIGNED_IN_LOCAL);
    renderShell(bridge);

    const dialog = await openShareFromHeader(user);
    await user.click(within(dialog).getByRole("button", { name: "Set up sync" }));
    await screen.findByTestId("settings-section-cloud", undefined, { timeout: 5000 });

    const closeRefresh = deferred<CloudStatusResult>();
    const sessionRefresh = deferred<CloudStatusResult>();
    bridge.cloudStatus
      .mockReturnValueOnce(closeRefresh.promise)
      .mockReturnValueOnce(sessionRefresh.promise)
      .mockResolvedValue(SYNCED_READY);
    setCloud(SYNCED_READY);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("settings-section-cloud")).toBeNull());
    await act(async () => emitCloudSessionChanged());

    await act(async () => {
      closeRefresh.resolve(SIGNED_IN_LOCAL);
      await closeRefresh.promise;
    });
    await act(async () => {
      sessionRefresh.resolve(SYNCED_READY);
      await sessionRefresh.promise;
    });

    const resumed = await screen.findByTestId("share-dialog", undefined, { timeout: 5000 });
    expect(within(resumed).getByRole("heading", { name: "Share spec" })).toBeTruthy();
  });

  it("moves keyboard focus onto Back to Review app when pausing Review app on a Collection tab", async () => {
    const stopKeyboardNav = initKeyboardNavigation();
    const user = userEvent.setup();
    const datasetId = "00000000-0000-4000-8000-000000000001";
    const tableId = "00000000-0000-4000-8000-000000000020";
    const opId = "00000000-0000-4000-8000-000000000002";
    const site: SitePackageInfo = {
      root: "apps/trip",
      title: "Trip planner",
      kind: "static",
      confidence: "high",
      entryPath: "apps/trip/index.html",
      configPath: null,
      packagePath: null,
      packageManager: null,
      scripts: {},
      configuredScripts: {},
      configuredPreviewMode: null,
      configuredBuildOutput: null,
      buildOutputs: [],
      sourceFiles: ["apps/trip/index.html"],
      shareManifest: { ok: true, manifest: { entryPath: "apps/trip/index.html", assets: [] } },
      diagnostics: [],
      authority: { kind: "workspace" },
    };
    const bridge = Object.assign(makeBridge(Promise.resolve(null)), {
      listSites: vi.fn(async () => ({ sites: [site] })),
      getSitePackage: vi.fn(async () => site),
      startSitePreview: vi.fn(async () => ({
        siteRoot: "apps/trip",
        mode: "static" as const,
        url: "http://127.0.0.1:49152/",
        logs: [],
        exited: false,
        generation: 1,
      })),
      stopSitePreview: vi.fn(async () => undefined),
      onSitePreviewReplaced: vi.fn(() => () => undefined),
      getSitePreviewLogs: vi.fn(async () => ({ logs: [], exited: false })),
      dataset: vi.fn(async () => ({
        kind: "list" as const,
        datasets: [
          {
            datasetId,
            datasetPath: "data/orders/dataset.json",
            datasetAddressStatus: "available" as const,
            tables: [{ tableId, name: "Orders" }],
            operations: [{ operationId: opId, tableId, name: "submit" }],
          },
        ],
        nextCursor: null,
      })),
      listRelayShareLinks: vi.fn(async () => ({
        supportedLinkAccess: ["view", "comment"] as const,
        links: [],
        independentGrants: [],
      })),
      publishOwnerApp: vi.fn(async (request: { action: string }) => {
        if (request.action === "list") {
          return {
            kind: "listed" as const,
            publications: [
              {
                publicationId: "c".repeat(64),
                authorityRevision: 1,
                shareId: "share-trip",
                grantId: "grant-trip",
                active: true,
                linkCurrent: true,
                audience: "link" as const,
                datasetCapabilities: [
                  {
                    kind: "dataset" as const,
                    name: "Orders",
                    datasetId,
                    revision: 1,
                    revisionSha256: "a".repeat(64),
                    operationIds: [opId],
                    operations: [
                      {
                        operationId: opId,
                        name: "submit",
                        access: "link" as const,
                        readOnly: false,
                      },
                    ],
                  },
                ],
                collectionCapability: null,
                manifestUnavailable: false as const,
                appRoot: "apps/trip",
                sourceRevision: "b".repeat(64),
              },
            ],
            nextCursor: null,
          };
        }
        return { kind: "localListed" as const, publications: [] };
      }),
    });
    const settings = {
      ...DEFAULT_USER_SETTINGS,
      sidebar: {
        ...DEFAULT_USER_SETTINGS.sidebar,
        pinnedApps: { [WORKSPACE.workspaceId]: ["apps/trip"] },
      },
    };
    vi.stubGlobal("dohcDesktop", bridge);
    try {
      render(
        <DesktopWorkspaceShell
          workspace={WORKSPACE}
          workspaces={[WORKSPACE]}
          {...shellBootstrapProps(bridge)}
          userSettings={{ settings, source: "stored" }}
          onSwitchWorkspace={() => {}}
        />,
      );

      await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
      await user.click(
        await within(screen.getByTestId("sidebar-apps")).findByRole("button", {
          name: "Trip planner",
        }),
      );
      await user.click(await screen.findByTestId("site-preview-review"));
      await user.click(await screen.findByText("Approved Collection access"));

      const door = await screen.findByTestId("app-review-open-collection");
      await user.keyboard("{Tab}");
      door.focus();
      expect(document.documentElement.hasAttribute(KEYBOARD_NAV_ATTRIBUTE)).toBe(true);
      await user.keyboard("{Enter}");

      const returnButton = await screen.findByTestId("app-review-return-button");
      await act(async () => {});
      expect(document.activeElement).toBe(returnButton);
      expect(document.documentElement.hasAttribute(KEYBOARD_NAV_ATTRIBUTE)).toBe(true);

      await user.click(returnButton);
      await screen.findByTestId("app-publication-dialog");
      const doorAgain = await screen.findByTestId("app-review-open-collection");
      await user.click(doorAgain);
      const returnButtonAfterClick = await screen.findByTestId("app-review-return-button");
      await act(async () => {});
      expect(document.activeElement).toBe(returnButtonAfterClick);
      expect(document.documentElement.hasAttribute(KEYBOARD_NAV_ATTRIBUTE)).toBe(false);
    } finally {
      stopKeyboardNav();
      document.documentElement.removeAttribute(KEYBOARD_NAV_ATTRIBUTE);
    }
  });

  it("preserves paused pinned-app review state when evicted under the 7-app-tab native view cap", async () => {
    const user = userEvent.setup();
    const datasetId = "00000000-0000-4000-8000-000000000001";
    const tableId = "00000000-0000-4000-8000-000000000020";
    const opId = "00000000-0000-4000-8000-000000000003";
    const fieldId = "00000000-0000-4000-8000-000000000006";
    const approvalId = "af28e679-fb6e-4b69-b852-c6f643e5d7ac";
    const tabApps = Array.from({ length: APP_VIEWS_PER_WINDOW - 1 }, (_, i) => `apps/tab-${i + 1}`);
    const pinnedApps = ["apps/trip", "apps/budget"];
    const makeAppSite = (root: string, title: string): SitePackageInfo => ({
      root,
      title,
      kind: "static",
      confidence: "high",
      entryPath: `${root}/index.html`,
      configPath: null,
      packagePath: null,
      packageManager: null,
      scripts: {},
      configuredScripts: {},
      configuredPreviewMode: null,
      configuredBuildOutput: null,
      buildOutputs: [],
      sourceFiles: [`${root}/index.html`, `${root}/app.publish.json`],
      shareManifest: { ok: true, manifest: { entryPath: `${root}/index.html`, assets: [] } },
      diagnostics: [],
      authority: { kind: "workspace" },
    });
    const titles: Record<string, string> = {
      "apps/trip": "Trip planner",
      "apps/budget": "Budget tracker",
      ...Object.fromEntries(tabApps.map((root, i) => [root, `Tab app ${i + 1}`])),
    };
    const openViews = new Map<string, string>();
    const closedApps: string[] = [];
    let maxConcurrentViews = 0;

    const bridge = Object.assign(
      makeBridge(Promise.resolve(storedStateWithTabs(tabApps.map((root) => siteTabPath(root))))),
      {
        cloudStatus: vi.fn(async () => SYNCED_READY),
        listSites: vi.fn(async () => ({
          sites: Object.entries(titles).map(([root, title]) => makeAppSite(root, title)),
        })),
        getSitePackage: vi.fn(async ({ path }: { path: string }) =>
          makeAppSite(path, titles[path] ?? path),
        ),
        startSitePreview: vi.fn(async ({ siteRoot }: { siteRoot: string }) => ({
          siteRoot,
          mode: "static" as const,
          url: "http://127.0.0.1:49152/",
          logs: [],
          exited: false,
          generation: 1,
        })),
        stopSitePreview: vi.fn(async () => undefined),
        onSitePreviewReplaced: vi.fn(() => () => undefined),
        getSitePreviewLogs: vi.fn(async () => ({ logs: [], exited: false })),
        appView: vi.fn(async (request: AppViewRequest): Promise<AppViewResult> => {
          if (request.action === "open") {
            openViews.set(request.viewId, request.appRoot);
            maxConcurrentViews = Math.max(maxConcurrentViews, openViews.size);
            return {
              kind: "opened",
              viewId: request.viewId,
              publicationId: "c".repeat(64),
              url: "http://127.0.0.1:49152/",
              partition: "persist:app",
            };
          }
          if (request.action === "close") {
            const appRoot = openViews.get(request.viewId);
            if (appRoot) closedApps.push(appRoot);
            openViews.delete(request.viewId);
            return { kind: "closed", viewId: request.viewId };
          }
          return { kind: "colorScheme" };
        }),
        onAppViewEvent: vi.fn(() => () => undefined),
        dataset: vi.fn(async () => ({
          kind: "list" as const,
          datasets: [
            {
              datasetId,
              datasetPath: "data/orders/dataset.json",
              datasetAddressStatus: "available" as const,
              tables: [{ tableId, name: "Orders" }],
              operations: [{ operationId: opId, tableId, name: "listOrders" }],
            },
          ],
          nextCursor: null,
        })),
        listRelayShareLinks: vi.fn(async () => ({
          supportedLinkAccess: ["view", "comment"] as const,
          links: [
            {
              shareId: "share-trip",
              grantId: "grant-trip",
              generation: 1,
              status: "active" as const,
              createdAtMs: 1,
              revokedAtMs: null,
              lastUsedAtMs: null,
              url: null,
              urlIssuedAtMs: 1,
              dependents: [],
              selector: { paths: ["apps/trip"], versionId: null },
              access: "view" as const,
            },
          ],
          independentGrants: [],
        })),
        publishOwnerApp: vi.fn(
          async (request: { action: string; appRoot?: string; approvalId?: string }) => {
            if (request.action === "list") {
              return { kind: "listed" as const, publications: [], nextCursor: null };
            }
            if (request.action === "listLocal") {
              return { kind: "localListed" as const, publications: [] };
            }
            if (request.action === "listStaged") {
              return { kind: "stagedListed" as const, stages: [] };
            }
            if (request.action === "prepareLocal") {
              const targetRoot = request.appRoot ?? "apps/trip";
              return {
                kind: "prepared" as const,
                local: true,
                approvalId:
                  targetRoot === "apps/budget"
                    ? "cf28e679-fb6e-4b69-b852-c6f643e5d7ac"
                    : "bf28e679-fb6e-4b69-b852-c6f643e5d7ac",
                candidateDigest: "a".repeat(64),
                appRoot: targetRoot,
                versionId: "main",
                sourceRevision: "b".repeat(64),
                sourcePaths: [`${targetRoot}/index.html`, `${targetRoot}/app.publish.json`],
                likelySecrets: [],
                capabilities: [],
                externalNetwork: true as const,
              };
            }
            if (request.action === "prepare") {
              return {
                kind: "prepared" as const,
                approvalId,
                candidateDigest: "a".repeat(64),
                appRoot: "apps/trip",
                versionId: "main",
                sourceRevision: "b".repeat(64),
                sourcePaths: ["apps/trip/index.html", "apps/trip/app.publish.json"],
                likelySecrets: [],
                capabilities: [
                  {
                    kind: "dataset" as const,
                    name: "Orders",
                    datasetId,
                    revision: 1,
                    revisionSha256: "a".repeat(64),
                    operationIds: [opId],
                    operations: [
                      {
                        operationId: opId,
                        name: "listOrders",
                        access: "helper" as const,
                        readOnly: true,
                        fields: [{ fieldId, name: "Title" }],
                        display: { kind: "read" as const, label: "List", fields: ["Title"] },
                      },
                    ],
                  },
                ],
                externalNetwork: true as const,
              };
            }
            return { kind: "cancelled" as const };
          },
        ),
      },
    );
    const settings = {
      ...DEFAULT_USER_SETTINGS,
      sidebar: {
        ...DEFAULT_USER_SETTINGS.sidebar,
        pinnedApps: { [WORKSPACE.workspaceId]: pinnedApps },
      },
    };
    vi.stubGlobal("dohcDesktop", bridge);
    render(
      <DesktopWorkspaceShell
        workspace={WORKSPACE}
        workspaces={[WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        userSettings={{ settings, source: "stored" }}
        onSwitchWorkspace={() => {}}
      />,
    );

    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    await user.click(
      await within(screen.getByTestId("sidebar-apps")).findByRole("button", {
        name: "Trip planner",
      }),
    );
    await waitFor(() => expect([...openViews.values()]).toContain("apps/trip"));

    const visibleReviewButton = async () => {
      let found: HTMLElement | undefined;
      await waitFor(() => {
        found = screen
          .getAllByTestId("app-view-review")
          .find((el) => !el.closest("[hidden]") && !el.closest(".hidden"));
        expect(found).toBeTruthy();
      });
      return found!;
    };
    await user.click(await visibleReviewButton());
    await user.click(await screen.findByRole("button", { name: "Manage publications" }));
    await screen.findByRole("option", { name: /apps\/trip/ });
    await user.selectOptions(screen.getByLabelText("Publication share link"), "grant-trip");
    await user.click(screen.getByRole("button", { name: "Prepare app" }));
    await screen.findByRole("heading", { name: "Publish for anyone with the link" });
    const checkbox = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: "Let anyone with the link use listOrders",
    });
    await user.click(checkbox);
    expect(checkbox.checked).toBe(true);

    await user.click(await screen.findByTestId("app-review-open-collection"));
    await screen.findByTestId("app-review-return-bar");
    expect(screen.queryByTestId("app-publication-dialog")).toBeNull();

    for (let i = 0; i < tabApps.length; i += 1) {
      const tab = await screen.findByRole("tab", {
        name: new RegExp(`Tab app ${i + 1}|tab-${i + 1}`),
      });
      await user.click(tab);
    }
    await user.click(await screen.findByRole("button", { name: "Budget tracker" }));
    await waitFor(() => expect(closedApps).toContain("apps/trip"));
    await waitFor(() => expect([...openViews.values()]).toContain("apps/budget"));
    expect(maxConcurrentViews).toBeLessThanOrEqual(APP_VIEWS_PER_WINDOW);
    expect(bridge.publishOwnerApp.mock.calls.some(([request]) => request.action === "cancel")).toBe(
      false,
    );

    await user.click(await visibleReviewButton());
    const budgetDialog = await screen.findByTestId("app-publication-dialog");
    expect(within(budgetDialog).getByRole("heading", { name: "Budget tracker" })).toBeTruthy();
    await waitFor(() =>
      expect(
        bridge.publishOwnerApp.mock.calls.some(
          ([request]) => request.action === "prepareLocal" && request.appRoot === "apps/budget",
        ),
      ).toBe(true),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("app-publication-dialog")).toBeNull());
    expect(
      bridge.publishOwnerApp.mock.calls.some(
        ([request]) => request.action === "cancel" && request.approvalId === approvalId,
      ),
    ).toBe(false);
    await user.click(screen.getByRole("tab", { name: "Orders" }));
    expect(await screen.findByTestId("app-review-return-bar")).toBeTruthy();

    await user.click(screen.getByTestId("app-review-return-button"));
    const restoredCheckbox = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: "Let anyone with the link use listOrders",
    });
    expect(restoredCheckbox.checked).toBe(true);
    await waitFor(() => expect([...openViews.values()]).toContain("apps/trip"));
    expect(maxConcurrentViews).toBeLessThanOrEqual(APP_VIEWS_PER_WINDOW);
  });
});
