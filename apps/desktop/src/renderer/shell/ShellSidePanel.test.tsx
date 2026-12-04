// @vitest-environment jsdom
import "../../testing/legendListMock";
// Collection dependencies read these observers during module evaluation.
// Preload them before tests so an unfinished import cannot clean up a later test's globals.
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
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { AccessAnswer } from "@dohc/workspace-contracts/access";
import type { SitePackageInfo } from "../../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { defaultWorkbenchState, serializeUiState, setView } from "../workbench/workbenchState";
import {
  DesktopWorkspaceShell,
  WORKSPACE,
  makeBridge,
  renderShell,
  shellBootstrapProps,
} from "../DesktopWorkspaceShell.testHarness";

describe("apps pinned to the sidebar", () => {
  it("opens a pinned app in the side panel inside the preview's sandbox, and unpins it from its menu", async () => {
    const user = userEvent.setup();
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
      setAppPinned: vi.fn(async () => ({
        settings: DEFAULT_USER_SETTINGS,
        source: "stored" as const,
      })),
    });
    bridge.showWorkbenchMenu.mockResolvedValue("unpin-app");
    const settings = {
      ...DEFAULT_USER_SETTINGS,
      sidebar: {
        ...DEFAULT_USER_SETTINGS.sidebar,
        hidden: ["graph" as const],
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

    const shell = await screen.findByTestId("workspace-shell");
    await waitFor(() => expect(shell.dataset.ready).toBe("true"));
    expect(screen.queryByTestId("activity-graph")).toBeNull();
    const pinned = await screen.findByRole("button", { name: "Trip planner" });
    await user.click(pinned);

    const panel = screen.getByTestId("side-panel");
    const frame = await within(panel).findByTestId("site-preview-frame");
    expect(frame.getAttribute("sandbox")).toBe("allow-forms allow-same-origin allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(bridge.startSitePreview).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      siteRoot: "apps/trip",
      versionId: "main",
      mode: "static",
      holderId: expect.any(String),
      restart: false,
    });

    fireEvent.contextMenu(pinned);
    await waitFor(() =>
      expect(bridge.setAppPinned).toHaveBeenCalledWith({
        workspaceId: WORKSPACE.workspaceId,
        appRoot: "apps/trip",
        pinned: false,
      }),
    );
    expect(bridge.showWorkbenchMenu).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      context: "pinned-app",
      path: "apps/trip",
    });
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sharingAnswer(lane: "granted" | "received", filePath?: string): AccessAnswer {
  return {
    ref: null,
    visibility: "visible",
    unknownReason: null,
    freshness: "fresh",
    checkedAtMs: 1_700_000_000_000,
    coverage: {
      kind: lane === "granted" ? "granted" : "received-account",
      complete: true,
      observation: "interval",
    },
    rows: filePath
      ? [
          {
            kind: "share",
            shareId: `share-${lane}`,
            grantId: `grant-${lane}`,
            generation: 1,
            via: lane === "granted" ? "named" : "received",
            status: "active",
            access: "edit",
            granterUserId: lane === "granted" ? "alice" : "carol",
            granterEmail: lane === "granted" ? "alice@example.com" : "carol@example.com",
            recipientUserId: lane === "granted" ? "bob" : "alice",
            recipientEmail: lane === "granted" ? "bob@example.com" : "alice@example.com",
            sharerName: lane === "granted" ? "Alice" : "Carol",
            subjectName: null,
            selector: { paths: [filePath], versionId: null },
          },
        ]
      : [],
    nextCursor: null,
  };
}

describe("instant sidebar tab switching", () => {
  it("opens Chats, Graph, History, and Sharing without skeleton loaders and switches back instantly from cache", async () => {
    const user = userEvent.setup();
    const bridge = makeBridge(Promise.resolve(null));
    const syncedChannelsDeferred = deferred<{
      channels: (typeof generalChannel)[];
      fileThreads: [];
    }>();
    const sharesDeferred = deferred<{
      joined: [];
      sessionKey: string | null;
      relay: { state: "answered"; granted: []; received: []; removed: [] };
    }>();
    const dmDeferred = deferred<{ available: false }>();
    const refreshDeferred = deferred<{ status: "requested" }>();

    const generalChannel = {
      id: "channel-1",
      name: "General",
      slug: "general",
      kind: "channel" as const,
      wireId: "wire-general",
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
      threadCount: 0,
      unreadCount: 0,
    };
    const joinedChannel = {
      ...generalChannel,
      id: "channel-2",
      name: "Launch",
      slug: "launch",
      wireId: "wire-launch",
    };
    const grantedAccess = sharingAnswer("granted", "project-plan.md");
    const receivedAccess = sharingAnswer("received");

    const listChatChannelShares = vi.fn(() => sharesDeferred.promise);
    const directConversations = vi.fn(() => dmDeferred.promise);
    const linksEdges = vi.fn(async () => ({
      versionId: "v1",
      files: [{ objectId: "obj-1", path: "notes.md", title: "Notes" }],
      entries: [],
      unchecked: [],
      complete: true,
      indexBuilding: false,
      mountsCovered: true,
      nextCursor: null,
    }));
    const requestAccessRefresh = vi.fn(() => refreshDeferred.promise);
    const listSharingAccess = vi.fn(async ({ lane }: { lane: "granted" | "received" }) =>
      lane === "granted" ? grantedAccess : receivedAccess,
    );

    const listChatChannels = vi.fn((input?: { localOnly?: boolean }) =>
      input?.localOnly
        ? Promise.resolve({ channels: [generalChannel], fileThreads: [] })
        : syncedChannelsDeferred.promise,
    );
    Object.assign(bridge, {
      listChatChannels,
      listChatChannelShares,
      directConversations,
      linksEdges,
      requestAccessRefresh,
      listSharingAccess,
    });

    vi.stubGlobal("dohcDesktop", bridge);
    render(
      <DesktopWorkspaceShell
        workspace={WORKSPACE}
        workspaces={[WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        userSettings={{
          settings: {
            ...DEFAULT_USER_SETTINGS,
            sidebar: { ...DEFAULT_USER_SETTINGS.sidebar, hidden: [] },
          },
          source: "stored",
        }}
        onSwitchWorkspace={() => {}}
      />,
    );
    const shell = await screen.findByTestId("workspace-shell");
    await waitFor(() => expect(shell.dataset.ready).toBe("true"));

    fireEvent.pointerEnter(screen.getByTestId("activity-chats"));
    fireEvent.pointerEnter(screen.getByTestId("activity-graph"));
    fireEvent.pointerEnter(screen.getByTestId("activity-sharing"));
    await act(async () => {
      await Promise.all([
        import("../workbench/ChatsView"),
        import("../workbench/GraphView"),
        import("../workbench/SharingView"),
      ]);
    });

    const panel = screen.getByTestId("side-panel");
    const expectNoPendingState = () => {
      expect(panel.querySelector("[data-pending-state]")).toBeNull();
    };

    await user.click(screen.getByTestId("activity-chats"));
    expectNoPendingState();
    expect((await within(panel).findByTestId("chats-channel-name")).textContent).toBe("General");
    expectNoPendingState();
    expect(within(panel).queryByTestId("chats-dms-loading")).toBeNull();

    await act(async () => {
      syncedChannelsDeferred.resolve({
        channels: [generalChannel, joinedChannel],
        fileThreads: [],
      });
      await Promise.resolve();
      sharesDeferred.resolve({
        joined: [],
        sessionKey: "session-a",
        relay: { state: "answered", granted: [], received: [], removed: [] },
      });
      dmDeferred.resolve({ available: false });
      await Promise.resolve();
    });
    expect(await within(panel).findByText("Launch")).toBeTruthy();

    await user.click(screen.getByTestId("activity-graph"));
    expectNoPendingState();
    await waitFor(() =>
      expect(within(panel).getByTestId("graph-view").getAttribute("data-state")).toBe("ready"),
    );
    expectNoPendingState();
    const graphCallsAfterFirst = linksEdges.mock.calls.length;

    await user.click(screen.getByTestId("activity-history"));
    expectNoPendingState();

    await user.click(screen.getByTestId("activity-sharing"));
    expectNoPendingState();
    expect(await within(panel).findByText("project-plan")).toBeTruthy();
    expectNoPendingState();
    await act(async () => {
      refreshDeferred.resolve({ status: "requested" });
      await Promise.resolve();
    });

    await user.click(screen.getByTestId("activity-explorer"));
    listChatChannels.mockReturnValue(deferred<never>().promise);
    listChatChannelShares.mockReturnValue(deferred<never>().promise);
    linksEdges.mockReturnValue(deferred<never>().promise);
    requestAccessRefresh.mockReturnValue(deferred<never>().promise);
    listSharingAccess.mockReturnValue(deferred<never>().promise);

    await user.click(screen.getByTestId("activity-chats"));
    expectNoPendingState();
    expect(within(panel).getByText("General")).toBeTruthy();
    expect(within(panel).getByText("Launch")).toBeTruthy();

    await user.click(screen.getByTestId("activity-graph"));
    expectNoPendingState();
    expect(within(panel).getByTestId("graph-view").getAttribute("data-state")).toBe("ready");
    expect(linksEdges.mock.calls.length).toBe(graphCallsAfterFirst);

    await user.click(screen.getByTestId("activity-sharing"));
    expectNoPendingState();
    expect(within(panel).getByText("project-plan")).toBeTruthy();
  });

  it("drops cached account-scoped shares when the cloud session changes while another tab is active", async () => {
    const user = userEvent.setup();
    const sessionListeners: Array<
      (event: { sessionKey: string | null; phase: "changing" | "ready"; settled: boolean }) => void
    > = [];
    const bridge = makeBridge(Promise.resolve(null));
    bridge.onCloudSessionChanged = vi.fn((listener) => {
      sessionListeners.push(listener);
      return () => {
        const idx = sessionListeners.indexOf(listener);
        if (idx >= 0) sessionListeners.splice(idx, 1);
      };
    });
    const listChatChannelShares = vi.fn(async () => ({
      joined: [],
      sessionKey: "account-a",
      relay: {
        state: "answered" as const,
        granted: [],
        received: [
          {
            shareId: "share-invite-a",
            channelWireId: "wire-invite-a",
            access: "read-write" as const,
            granterEmail: "old@example.com",
            subjectName: "Secret Group",
          },
        ],
        removed: [],
      },
    }));
    const requestAccessRefresh = vi.fn(async () => ({ status: "requested" as const }));
    const listSharingAccess = vi.fn(async ({ lane }: { lane: "granted" | "received" }) =>
      lane === "granted" ? sharingAnswer("granted", "account-a-doc.md") : sharingAnswer("received"),
    );
    bridge.listChatChannels.mockResolvedValue({
      channels: [
        {
          id: "channel-1",
          name: "General",
          slug: "general",
          kind: "channel" as const,
          wireId: "wire-general",
          createdAtMs: 1_700_000_000_000,
          updatedAtMs: 1_700_000_000_000,
          threadCount: 0,
          unreadCount: 0,
        },
      ],
      fileThreads: [],
    });
    Object.assign(bridge, {
      listChatChannelShares,
      requestAccessRefresh,
      listSharingAccess,
    });

    renderShell(bridge);
    const shell = await screen.findByTestId("workspace-shell");
    await waitFor(() => expect(shell.dataset.ready).toBe("true"));
    const panel = screen.getByTestId("side-panel");

    await user.click(screen.getByTestId("activity-chats"));
    expect(await within(panel).findByText("Secret Group")).toBeTruthy();
    await user.click(screen.getByTestId("activity-sharing"));
    expect(await within(panel).findByText("account-a-doc")).toBeTruthy();

    const lateAccountAGranted = deferred<AccessAnswer>();
    let rejectStalePhase = false;
    listSharingAccess.mockImplementation(({ lane }: { lane: "granted" | "received" }) => {
      if (rejectStalePhase) return deferred<AccessAnswer>().promise;
      return lane === "granted" ? lateAccountAGranted.promise : deferred<AccessAnswer>().promise;
    });
    await user.click(screen.getByTestId("activity-explorer"));
    await user.click(screen.getByTestId("activity-sharing"));
    expect(within(panel).getByText("account-a-doc")).toBeTruthy();
    rejectStalePhase = true;
    requestAccessRefresh.mockReturnValue(deferred<never>().promise);
    act(() => {
      for (const listener of [...sessionListeners]) {
        listener({ sessionKey: "account-b", phase: "changing", settled: false });
      }
    });
    expect(within(panel).queryByText("account-a-doc")).toBeNull();

    await act(async () => {
      lateAccountAGranted.resolve(sharingAnswer("granted", "account-a-doc.md"));
      await Promise.resolve();
    });
    expect(within(panel).queryByText("account-a-doc")).toBeNull();

    await user.click(screen.getByTestId("activity-explorer"));
    listChatChannelShares.mockReturnValue(deferred<never>().promise);
    await user.click(screen.getByTestId("activity-chats"));
    expect(within(panel).getByTestId("chats-channel-name").textContent).toBe("General");
    expect(within(panel).queryByText("Secret Group")).toBeNull();

    await user.click(screen.getByTestId("activity-sharing"));
    expect(within(panel).queryByText("account-a-doc")).toBeNull();
  });

  it("preserves Sharing rows and skips reads during same-account reauthentication, then revalidates on ready", async () => {
    const user = userEvent.setup();
    const sessionListeners: Array<
      (event: { sessionKey: string | null; phase: "changing" | "ready"; settled: boolean }) => void
    > = [];
    const bridge = makeBridge(Promise.resolve(null));
    bridge.cloudStatus.mockResolvedValue({
      connected: true,
      settled: true,
      workspaceSynced: true,
      workspaceSyncConnected: true,
      sessionKey: "account-a",
    });
    bridge.onCloudSessionChanged = vi.fn((listener) => {
      sessionListeners.push(listener);
      return () => {
        const idx = sessionListeners.indexOf(listener);
        if (idx >= 0) sessionListeners.splice(idx, 1);
      };
    });
    const pacedRefresh = deferred<{ status: "paced" }>();
    const requestAccessRefresh = vi.fn(
      (input?: { wait?: true }): Promise<{ status: "requested" | "paced" }> =>
        input?.wait ? Promise.resolve({ status: "requested" }) : pacedRefresh.promise,
    );
    const listSharingAccess = vi.fn(async ({ lane }: { lane: "granted" | "received" }) =>
      lane === "granted"
        ? { ...sharingAnswer("granted", "account-a-doc.md"), nextCursor: "page-2" }
        : sharingAnswer("received"),
    );
    const getShareCopyDetails = vi.fn(async () => ({
      status: "active" as const,
      shareCode: "dohc-share:share-granted:https://relay.test",
      browserInvitationUrl: "https://relay.test/invite/1",
    }));
    Object.assign(bridge, { requestAccessRefresh, listSharingAccess, getShareCopyDetails });

    renderShell(bridge);
    const shell = await screen.findByTestId("workspace-shell");
    await waitFor(() => expect(shell.dataset.ready).toBe("true"));
    const panel = screen.getByTestId("side-panel");

    await user.click(screen.getByTestId("activity-sharing"));
    expect(await within(panel).findByText("account-a-doc")).toBeTruthy();
    await waitFor(() => expect(requestAccessRefresh).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getShareCopyDetails).toHaveBeenCalledTimes(1));
    const refreshesBefore = requestAccessRefresh.mock.calls.length;
    const readsBefore = listSharingAccess.mock.calls.length;

    const statusGate = deferred<{
      connected: boolean;
      settled: boolean;
      workspaceSynced: boolean;
      workspaceSyncConnected: boolean;
      sessionKey: string;
    }>();
    bridge.cloudStatus.mockReturnValue(statusGate.promise);

    await user.click(screen.getByTestId("activity-explorer"));
    act(() => {
      for (const listener of [...sessionListeners]) {
        listener({ sessionKey: "account-a", phase: "changing", settled: false });
      }
    });
    await act(async () => {
      pacedRefresh.resolve({ status: "paced" });
      await Promise.resolve();
    });
    expect(requestAccessRefresh.mock.calls.length).toBe(refreshesBefore);

    const probesBeforeReopen = getShareCopyDetails.mock.calls.length;
    await user.click(screen.getByTestId("activity-sharing"));
    expect(within(panel).getByText("account-a-doc")).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "Show more" }));
    expect(requestAccessRefresh.mock.calls.length).toBe(refreshesBefore);
    expect(listSharingAccess.mock.calls.length).toBe(readsBefore);
    expect(getShareCopyDetails.mock.calls.length).toBe(probesBeforeReopen);

    await act(async () => {
      statusGate.resolve({
        connected: true,
        settled: true,
        workspaceSynced: true,
        workspaceSyncConnected: false,
        sessionKey: "account-a",
      });
      await Promise.resolve();
    });
    await user.click(screen.getByTestId("activity-explorer"));
    await user.click(screen.getByTestId("activity-sharing"));
    expect(within(panel).getByText("account-a-doc")).toBeTruthy();
    expect(requestAccessRefresh.mock.calls.length).toBe(refreshesBefore);
    expect(listSharingAccess.mock.calls.length).toBe(readsBefore);
    expect(getShareCopyDetails.mock.calls.length).toBe(probesBeforeReopen);

    requestAccessRefresh.mockResolvedValue({ status: "requested" });
    bridge.cloudStatus.mockResolvedValue({
      connected: true,
      settled: true,
      workspaceSynced: true,
      workspaceSyncConnected: true,
      sessionKey: "account-a",
    });
    act(() => {
      for (const listener of [...sessionListeners]) {
        listener({ sessionKey: "account-a", phase: "ready", settled: true });
      }
    });
    expect(within(panel).getByText("account-a-doc")).toBeTruthy();
    await waitFor(() =>
      expect(requestAccessRefresh.mock.calls.length).toBeGreaterThan(refreshesBefore),
    );
    await waitFor(() => expect(listSharingAccess.mock.calls.length).toBeGreaterThan(readsBefore));
    await waitFor(() =>
      expect(getShareCopyDetails.mock.calls.length).toBeGreaterThan(probesBeforeReopen),
    );
  });
});

describe("default sidebar rail hides Graph", () => {
  it("hides Graph on the default rail, falls back from a persisted graph activeView, and opens Graph via Command Palette", async () => {
    const user = userEvent.setup();
    const persisted = serializeUiState(setView(defaultWorkbenchState(), "graph"));
    const bridge = Object.assign(makeBridge(Promise.resolve(persisted)), {
      linksEdges: vi.fn(async () => ({
        versionId: "v1",
        files: [{ objectId: "obj-1", path: "notes.md", title: "Notes" }],
        entries: [],
        unchecked: [],
        complete: true,
        indexBuilding: false,
        mountsCovered: true,
        nextCursor: null,
      })),
    });

    renderShell(bridge);
    const shell = await screen.findByTestId("workspace-shell");
    await waitFor(() => expect(shell.dataset.ready).toBe("true"));

    expect(screen.queryByTestId("activity-graph")).toBeNull();
    for (const view of ["explorer", "chats", "search", "history", "sharing"]) {
      expect(screen.getByTestId(`activity-${view}`)).toBeTruthy();
    }
    await waitFor(() =>
      expect(screen.getByTestId("activity-explorer").getAttribute("aria-current")).toBe("page"),
    );

    await user.keyboard("{Control>}k{/Control}");
    const palette = await screen.findByTestId("command-palette");
    await user.click(within(palette).getByRole("button", { name: "Show Graph" }));

    const panel = screen.getByTestId("side-panel");
    await waitFor(() =>
      expect(within(panel).getByTestId("graph-view").getAttribute("data-state")).toBe("ready"),
    );
    expect(screen.queryByTestId("activity-graph")).toBeNull();

    await user.click(within(panel).getByTestId("graph-open-tab"));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("editor-group-primary")).getByTestId("graph-view"),
      ).toBeTruthy(),
    );
  });
});
