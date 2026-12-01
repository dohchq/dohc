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

    bridge.listChatChannels.mockResolvedValue({
      channels: [generalChannel],
      fileThreads: [],
    });
    Object.assign(bridge, {
      listChatChannelShares,
      directConversations,
      linksEdges,
      requestAccessRefresh,
      listSharingAccess,
    });

    renderShell(bridge);
    const shell = await screen.findByTestId("workspace-shell");
    await waitFor(() => expect(shell.dataset.ready).toBe("true"));

    // Moving onto the Activity Bar starts preloading lazy sidebar views before click.
    fireEvent.pointerEnter(screen.getByTestId("activity-bar"));
    await act(async () => {
      await Promise.all([
        import("../workbench/ChatsView"),
        import("../workbench/GraphView"),
        import("../workbench/SharingView"),
      ]);
    });

    const panel = screen.getByTestId("side-panel");
    const expectNoSkeleton = () => {
      expect(panel.querySelector(".bg-skeleton")).toBeNull();
    };

    // 1. Chats: shows local Groups immediately without waiting for slow relay shares or DMs, and never shows a skeleton.
    await user.click(screen.getByTestId("activity-chats"));
    expectNoSkeleton();
    expect((await within(panel).findByTestId("chats-channel-name")).textContent).toBe("General");
    expectNoSkeleton();
    expect(within(panel).queryByTestId("chats-dms-loading")).toBeNull();

    // Settle shares and DMs so the workspace cache records the full overview.
    await act(async () => {
      sharesDeferred.resolve({
        joined: [],
        sessionKey: "session-a",
        relay: { state: "answered", granted: [], received: [], removed: [] },
      });
      dmDeferred.resolve({ available: false });
      await Promise.resolve();
    });

    // 2. Graph: no skeleton, loads ready.
    await user.click(screen.getByTestId("activity-graph"));
    expectNoSkeleton();
    await waitFor(() =>
      expect(within(panel).getByTestId("graph-view").getAttribute("data-state")).toBe("ready"),
    );
    expectNoSkeleton();
    const graphCallsAfterFirst = linksEdges.mock.calls.length;

    // 3. History: no skeleton.
    await user.click(screen.getByTestId("activity-history"));
    expectNoSkeleton();

    // 4. Sharing: renders stored observation immediately without waiting for slow requestAccessRefresh, no skeleton.
    await user.click(screen.getByTestId("activity-sharing"));
    expectNoSkeleton();
    expect(await within(panel).findByText("project-plan")).toBeTruthy();
    expectNoSkeleton();
    await act(async () => {
      refreshDeferred.resolve({ status: "requested" });
      await Promise.resolve();
    });

    // 5. Switch away to Explorer, stall all IPCs, then switch back to Chats, Graph, Sharing:
    // every view renders its cached data on Frame 1 with zero skeletons and no redundant Graph walk.
    await user.click(screen.getByTestId("activity-explorer"));
    bridge.listChatChannels.mockReturnValue(deferred<never>().promise);
    listChatChannelShares.mockReturnValue(deferred<never>().promise);
    linksEdges.mockReturnValue(deferred<never>().promise);
    requestAccessRefresh.mockReturnValue(deferred<never>().promise);
    listSharingAccess.mockReturnValue(deferred<never>().promise);

    await user.click(screen.getByTestId("activity-chats"));
    expectNoSkeleton();
    expect(within(panel).getByTestId("chats-channel-name").textContent).toBe("General");

    await user.click(screen.getByTestId("activity-graph"));
    expectNoSkeleton();
    expect(within(panel).getByTestId("graph-view").getAttribute("data-state")).toBe("ready");
    expect(linksEdges.mock.calls.length).toBe(graphCallsAfterFirst);

    await user.click(screen.getByTestId("activity-sharing"));
    expectNoSkeleton();
    expect(within(panel).getByText("project-plan")).toBeTruthy();
  });

  it("drops cached account-scoped shares when the cloud session changes while another tab is active", async () => {
    const user = userEvent.setup();
    const sessionListeners: Array<
      (event: { sessionKey: string | null; phase: "changing" | "ready" }) => void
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
    fireEvent.pointerEnter(screen.getByTestId("activity-bar"));
    const panel = screen.getByTestId("side-panel");

    // Populate Chats & Sharing caches under account A.
    await user.click(screen.getByTestId("activity-chats"));
    expect(await within(panel).findByText("Secret Group")).toBeTruthy();
    await user.click(screen.getByTestId("activity-sharing"));
    expect(await within(panel).findByText("account-a-doc")).toBeTruthy();

    // Switch away to Explorer and change cloud session to account B while responses stall.
    await user.click(screen.getByTestId("activity-explorer"));
    listChatChannelShares.mockReturnValue(deferred<never>().promise);
    requestAccessRefresh.mockReturnValue(deferred<never>().promise);
    listSharingAccess.mockReturnValue(deferred<never>().promise);
    act(() => {
      for (const listener of [...sessionListeners]) {
        listener({ sessionKey: "account-b", phase: "changing" });
      }
    });

    // Chats keeps local workspace Groups, but MUST NOT show account A's invitation.
    await user.click(screen.getByTestId("activity-chats"));
    expect(within(panel).getByTestId("chats-channel-name").textContent).toBe("General");
    expect(within(panel).queryByText("Secret Group")).toBeNull();

    // Sharing MUST NOT show account A's granted share.
    await user.click(screen.getByTestId("activity-sharing"));
    expect(within(panel).queryByText("account-a-doc")).toBeNull();
  });
});
