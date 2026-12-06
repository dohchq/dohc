// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { editorTabTestId } from "../testPins";
import type { ExplorerProps } from "./workbench/Explorer";
import {
  CHATS_TAB_PATH,
  GRAPH_TAB_PATH,
  HISTORY_TAB_PATH,
  SHARING_TAB_PATH,
  VERSIONS_TAB_PATH,
  chatTabPath,
  collectionTabPath,
  momentDiffTabPath,
  siteTabPath,
  transactionalCollectionTabPath,
  versionCompareTabPath,
} from "./workbench/workbenchState";
import {
  SYNC_STATUS,
  makeBridge,
  renderShell,
  storedStateWithTabs,
} from "./DesktopWorkspaceShell.testHarness";

const requested = vi.hoisted(() => ({ path: "", seedInvalidApp: false }));
vi.mock("./workbench/workbenchState", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workbench/workbenchState")>();
  return {
    ...actual,
    parseUiState: (...args: Parameters<typeof actual.parseUiState>) => {
      const state = actual.parseUiState(...args);
      if (!requested.seedInvalidApp) return state;
      // Main rejects this singleton during open and restore. Seed invalid
      // renderer state only to exercise its defensive shell fallback.
      return {
        ...state,
        editorGroups: state.editorGroups.map((group) =>
          group.id === state.activeEditorGroup
            ? { ...group, tabs: [{ path: "tab://app/" }], activeTab: "tab://app/" }
            : group,
        ),
      };
    },
  };
});
vi.mock("./workbench/Explorer", () => ({
  Explorer: (props: Pick<ExplorerProps, "onOpenFile">) => (
    <button onClick={() => props.onOpenFile(requested.path)}>Open test tab</button>
  ),
}));
// Keep the shell, its navigation callbacks and its authority gates real.
// Leaf markers identify which component the switch actually mounts.
vi.mock("./FileInspector", () => ({
  FileInspector: (props: { path: string }) => (
    <div data-testid="file-inspector" data-path={props.path} />
  ),
}));
vi.mock("./workbench/GraphView", () => ({
  GraphView: () => <div data-testid="graph-view" />,
}));
vi.mock("./workbench/SharingView", () => ({
  SharingView: (props: {
    focus?: { lane: string; shareId: string | null } | null;
    onShowSharing?: (target: { lane: "granted"; shareId: string | null }) => void;
  }) => (
    <div
      data-testid="sharing-view"
      data-focus={props.focus ? `${props.focus.lane}:${props.focus.shareId ?? ""}` : ""}
    >
      <button
        type="button"
        onClick={() => props.onShowSharing?.({ lane: "granted", shareId: "s1" })}
      >
        Focus s1
      </button>
    </div>
  ),
}));
vi.mock("./workbench/ChatsView", () => ({
  ChatsView: (props: { editorTabPath?: string }) => (
    <div data-testid="chats-view" data-path={props.editorTabPath} />
  ),
}));
vi.mock("./workbench/WorkspaceVersions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./workbench/WorkspaceVersions")>()),
  VersionComparePage: (props: { versionId: string }) => (
    <div data-testid="version-compare-page" data-version={props.versionId} />
  ),
}));
vi.mock("./workbench/VersionsPage", () => ({
  VersionsPage: () => <div data-testid="versions-page" />,
}));
vi.mock("./workbench/EngineMomentDiffPage", () => ({
  EngineMomentDiffPage: (props: { tabPath: string }) => (
    <div data-testid="engine-moment-diff-page" data-path={props.tabPath} />
  ),
}));
const idleViewPreloads = vi.hoisted(() => vi.fn());
vi.mock("./viewPreloads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./viewPreloads")>()),
  scheduleIdleViewPreloads: idleViewPreloads,
}));
vi.mock("./SitePreviewPage", () => ({
  SitePreviewPage: (props: { siteRoot: string }) => (
    <div data-testid="site-preview-page" data-root={props.siteRoot} />
  ),
}));
vi.mock("./CollectionPage", () => ({
  CollectionPage: (props: { collectionPath: string }) => (
    <div data-testid="collection-page" data-path={props.collectionPath} />
  ),
}));
vi.mock("./ConnectedTransactionalCollection", () => ({
  ConnectedTransactionalCollection: (props: {
    datasetPath: string;
    tableId: string;
    onLifecycleChanged?(): void;
  }) => (
    <div
      data-testid="transactional-collection-page"
      data-path={props.datasetPath}
      data-table={props.tableId}
    >
      <button onClick={() => props.onLifecycleChanged?.()}>Delete the Collection</button>
    </div>
  ),
}));

// The page of the app a group shows. It lies over the group's slot, outside the group's element.
function shownAppPage(groupId: string): HTMLElement | null {
  const page = document.querySelector<HTMLElement>(`[data-app-group-id="${groupId}"]:not(.hidden)`);
  return page?.querySelector<HTMLElement>('[data-testid="site-preview-page"]') ?? null;
}

const tableId = "00000000-0000-4000-8000-000000000002";
const cases = [
  {
    name: "file",
    path: "notes.txt",
    surface: "file-inspector",
    attributes: { "data-path": "notes.txt" },
  },
  { name: "graph", path: GRAPH_TAB_PATH, surface: "graph-view" },
  { name: "history", path: HISTORY_TAB_PATH, surface: "history-page" },
  { name: "sharing", path: SHARING_TAB_PATH, surface: "sharing-view" },
  { name: "versions", path: VERSIONS_TAB_PATH, surface: "versions-page" },
  ...[
    CHATS_TAB_PATH,
    chatTabPath({ kind: "new" }),
    chatTabPath({ kind: "channel", id: "team/one" }),
    chatTabPath({ kind: "dm", id: "person one" }),
  ].map((path) => ({
    name: `chats ${path}`,
    path,
    surface: "chats-view",
    attributes: { "data-path": path },
  })),
  ...["main", "try/one"].map((version) => ({
    name: `versions compare ${version}`,
    path: versionCompareTabPath(version),
    surface: "version-compare-page",
    attributes: { "data-version": version },
  })),
  {
    name: "moment diff",
    path: momentDiffTabPath("moment one"),
    surface: "engine-moment-diff-page",
    attributes: { "data-path": momentDiffTabPath("moment one") },
  },
  ...["apps/trip", "sites/acme"].map((root) => ({
    name: `app/site ${root}`,
    path: siteTabPath(root),
    surface: "site-preview-page",
    attributes: { "data-root": root },
  })),
  {
    name: "document Collection",
    path: collectionTabPath("notes/旅"),
    surface: "collection-page",
    attributes: { "data-path": "notes/旅" },
  },
  {
    name: "data Collection",
    path: transactionalCollectionTabPath("data/dataset.json", tableId),
    surface: "transactional-collection-page",
    attributes: { "data-path": "data/dataset.json", "data-table": tableId },
  },
  ...[
    "tab://chats/dm/",
    transactionalCollectionTabPath("../dataset.json", tableId),
    transactionalCollectionTabPath("data/dataset.json", "bad-table-id"),
    "tab://unknown",
  ].map((path) => ({
    name: `removed ${path}`,
    path,
    surface: "file-inspector",
    attributes: { "data-path": path },
  })),
];

describe("shell tab surfaces", () => {
  it.each(cases)("opens $name on its own surface", async ({ path, surface, attributes }) => {
    renderShell(makeBridge(Promise.resolve(storedStateWithTabs([]))));
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    requested.path = path;
    fireEvent.click(screen.getByRole("button", { name: "Open test tab" }));
    const pane = within(screen.getByTestId("editor-group-primary"));
    const shown = (testId: string) =>
      testId === "site-preview-page" ? shownAppPage("primary") : pane.queryByTestId(testId);
    const view = await waitFor(() => {
      const found = shown(surface);
      expect(found).not.toBeNull();
      return found!;
    });
    for (const [key, value] of Object.entries(attributes ?? {}))
      expect(view.getAttribute(key)).toBe(value);
    for (const other of new Set(cases.map((test) => test.surface))) {
      if (other !== surface) expect(shown(other)).toBeNull();
    }
  });

  // Direct messages live on the account's server, not in the workspace's
  // recording, so only the workspace's own chats close with it.
  it.each([
    { path: chatTabPath({ kind: "dm", id: "person one" }), surface: "chats-view" },
    { path: chatTabPath({ kind: "new" }), surface: "chats-view" },
    { path: chatTabPath({ kind: "channel", id: "team/one" }), surface: "chats-page-off" },
    { path: CHATS_TAB_PATH, surface: "chats-page-off" },
  ])("opens $path on $surface while history recording is off", async ({ path, surface }) => {
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs([])));
    const status = { ...SYNC_STATUS, historyRecordingUnavailable: true };
    bridge.openWorkspace = vi.fn(async () => status);
    bridge.getSyncStatus = vi.fn(async () => status);
    renderShell(bridge);
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    requested.path = path;
    fireEvent.click(screen.getByRole("button", { name: "Open test tab" }));
    const pane = within(screen.getByTestId("editor-group-primary"));
    expect(await pane.findByTestId(surface)).toBeTruthy();
    for (const other of ["chats-view", "chats-page-off"]) {
      if (other !== surface) expect(pane.queryByTestId(other)).toBeNull();
    }
  });

  it.each([
    { path: "tab://app/", fallback: "closed app" },
    { path: "tab://collection/%ZZ", fallback: "collection error" },
    { path: "tab://versions/compare/", fallback: "compare Main" },
  ])("keeps main's $fallback behavior for $path", async ({ path, fallback }) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      requested.seedInvalidApp = fallback === "closed app";
      renderShell(makeBridge(Promise.resolve(storedStateWithTabs([]))));
      await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
      if (!requested.seedInvalidApp) {
        requested.path = path;
        fireEvent.click(screen.getByRole("button", { name: "Open test tab" }));
      }
      const pane = within(screen.getByTestId("editor-group-primary"));
      if (fallback === "closed app") {
        await waitFor(() =>
          expect(error).toHaveBeenCalledWith("[desktop] invalid site tab path", {
            activeTab: path,
            detail: "active tab matched site tab format but groupSiteRoot parsed to null",
          }),
        );
        expect(await pane.findByTestId("start-surface")).toBeTruthy();
        expect(pane.queryByTestId(editorTabTestId(path))).toBeNull();
      } else if (fallback === "collection error") {
        expect(await pane.findByText("dohc could not open this Collection.")).toBeTruthy();
        expect(pane.getByRole("button", { name: "Close tab" })).toBeTruthy();
        expect(pane.getByTestId(editorTabTestId(path))).toBeTruthy();
      } else {
        const view = await pane.findByTestId("version-compare-page");
        expect(view.getAttribute("data-version")).toBe("main");
        expect(pane.getByTestId(editorTabTestId(path))).toBeTruthy();
      }
      expect(screen.queryByTestId("site-preview-page")).toBeNull();
      expect(pane.queryByTestId("collection-page")).toBeNull();
      expect(pane.queryByTestId("file-inspector")).toBeNull();
    } finally {
      requested.seedInvalidApp = false;
      error.mockRestore();
    }
  });

  it("reads Home's Collection folders again after a Collection is deleted or restored", async () => {
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs([])));
    renderShell(bridge);
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    requested.path = transactionalCollectionTabPath("data/dataset.json", tableId);
    fireEvent.click(screen.getByRole("button", { name: "Open test tab" }));
    const deleteButton = await screen.findByRole("button", { name: "Delete the Collection" });
    await waitFor(() => expect(bridge.listCollections).toHaveBeenCalled());
    const reads = bridge.listCollections.mock.calls.length;
    fireEvent.click(deleteButton);
    await waitFor(() => expect(bridge.listCollections.mock.calls.length).toBeGreaterThan(reads));
  });

  it("reads the Collections list again when this computer's saved list changes, and clears its notice once a read works", async () => {
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs([])));
    const copyChanged: Array<(event: { workspaceId: string; datasetId?: string }) => void> = [];
    bridge.onCollectionCopyChanged.mockImplementation((listener) => {
      copyChanged.push(listener);
      return () => undefined;
    });
    const list = bridge.dataset.getMockImplementation()!;
    bridge.dataset.mockImplementationOnce(async () => {
      throw new Error(
        "This workspace's Collections are on sync.example.test, which dohc can't reach.",
      );
    });
    renderShell(bridge);
    await waitFor(() =>
      expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
        "dohc could not read Collections.",
      ),
    );
    bridge.dataset.mockImplementation(list);
    const reads = bridge.dataset.mock.calls.length;
    act(() => {
      for (const listener of copyChanged) listener({ workspaceId: "ws-shell-other" });
      for (const listener of copyChanged)
        listener({ workspaceId: "ws-shell-test", datasetId: crypto.randomUUID() });
    });
    expect(bridge.dataset.mock.calls.length).toBe(reads);
    act(() => {
      for (const listener of copyChanged) listener({ workspaceId: "ws-shell-test" });
    });
    await waitFor(() => expect(screen.queryByTestId("workspace-shell-error")).toBeNull());
    expect(bridge.dataset.mock.calls.length).toBeGreaterThan(reads);
  });

  it("reads Home's Collection folders again once a fresh walk replaces the cached listing", async () => {
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs([])));
    const fresh = Promise.withResolvers<Awaited<ReturnType<typeof bridge.listWorkspaceFiles>>>();
    bridge.listWorkspaceFiles
      .mockResolvedValueOnce({
        visibility: { status: "ready", rules: [] },
        files: [],
        folders: [],
        cached: true,
      })
      .mockImplementationOnce(() => fresh.promise);
    renderShell(bridge);
    await waitFor(() => expect(bridge.listWorkspaceFiles).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(bridge.listCollections).toHaveBeenCalled());
    const reads = bridge.listCollections.mock.calls.length;
    await act(async () =>
      fresh.resolve({
        visibility: { status: "ready", rules: [] },
        files: [{ path: "data/dataset.json", kind: "file" }],
        folders: [],
      }),
    );
    await waitFor(() => expect(bridge.listCollections.mock.calls.length).toBeGreaterThan(reads));
  });

  it("keeps an app mounted while another tab is shown", async () => {
    renderShell(makeBridge(Promise.resolve(storedStateWithTabs([]))));
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const pane = within(screen.getByTestId("editor-group-primary"));
    const open = async (path: string) => {
      requested.path = path;
      fireEvent.click(screen.getByRole("button", { name: "Open test tab" }));
    };
    await open(siteTabPath("apps/trip"));
    const app = await screen.findByTestId("site-preview-page");
    expect(shownAppPage("primary")).toBe(app);
    expect(pane.getByTestId("app-slot")).toBeTruthy();
    await open("notes.txt");
    await pane.findByTestId("file-inspector");
    expect(screen.getByTestId("site-preview-page")).toBe(app);
    expect(app.parentElement?.className).toBe("hidden");
    expect(pane.queryByTestId("app-slot")).toBeNull();
    await open(siteTabPath("apps/trip"));
    await waitFor(() => expect(pane.queryByTestId("file-inspector")).toBeNull());
    expect(screen.getByTestId("site-preview-page")).toBe(app);
    expect(shownAppPage("primary")).toBe(app);
  });

  it("loads idle views once another file replaces a restored file that never showed", async () => {
    idleViewPreloads.mockClear();
    // The mocked inspector never reports the restored file as shown.
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs(["notes.txt"])));
    bridge.listWorkspaceFiles.mockResolvedValue({
      visibility: { status: "ready", rules: [] },
      files: ["notes.txt", "other.txt"].map((path) => ({ path, kind: "file" as const })),
      folders: [],
    });
    renderShell(bridge);
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    expect(await screen.findByTestId("file-inspector")).toBeTruthy();
    expect(idleViewPreloads).not.toHaveBeenCalled();

    requested.path = "other.txt";
    fireEvent.click(screen.getByRole("button", { name: "Open test tab" }));

    await waitFor(() => expect(idleViewPreloads).toHaveBeenCalled());
  });

  it("keeps the empty editor state when no tab is open", async () => {
    renderShell(makeBridge(Promise.resolve(storedStateWithTabs([]))));
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const pane = within(screen.getByTestId("editor-group-primary"));
    expect(pane.getByTestId("start-surface")).toBeTruthy();
    expect(pane.queryByTestId("file-inspector")).toBeNull();
  });

  it.each([
    ["darwin", { key: "}", code: "BracketRight", metaKey: true, shiftKey: true }],
    ["win32", { key: "PageDown", ctrlKey: true }],
  ] as const)(
    "cycles the focused group's tabs on %s, and leaves a claimed chord alone",
    async (platform, alternate) => {
      const tabs = ["a.txt", "b.txt", "c.txt"];
      const bridge = makeBridge(Promise.resolve(storedStateWithTabs(tabs)), platform);
      bridge.listWorkspaceFiles.mockResolvedValue({
        visibility: { status: "ready", rules: [] },
        files: tabs.map((path) => ({ path, kind: "file" as const })),
        folders: [],
      });
      renderShell(bridge);
      await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
      const pane = within(screen.getByTestId("editor-group-primary"));
      const active = () =>
        pane.getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")
          ?.dataset.testid;
      expect(active()).toBe(editorTabTestId("a.txt"));

      fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
      await waitFor(() => expect(active()).toBe(editorTabTestId("b.txt")));
      fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(active()).toBe(editorTabTestId("a.txt")));
      fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(active()).toBe(editorTabTestId("c.txt")));
      fireEvent.keyDown(window, alternate);
      await waitFor(() => expect(active()).toBe(editorTabTestId("a.txt")));
      act(() => bridge.emitMenuCommand("previous-tab"));
      await waitFor(() => expect(active()).toBe(editorTabTestId("c.txt")));

      // A control that gives ⌃Tab its own meaning claims it first.
      const field = document.createElement("input");
      document.body.append(field);
      field.addEventListener("keydown", (event) => event.preventDefault());
      fireEvent.keyDown(field, { key: "Tab", ctrlKey: true });
      field.remove();
      act(() => bridge.emitMenuCommand("next-tab"));
      await waitFor(() => expect(active()).toBe(editorTabTestId("a.txt")));
    },
  );

  it.each([
    ["win32", { ctrlKey: true }],
    ["darwin", { metaKey: true }],
  ] as const)(
    "reopens the tab just closed on %s, in its slot and shown, then the one before",
    async (platform, primary) => {
      const tabs = ["a.txt", "b.txt", "c.txt"];
      const bridge = makeBridge(Promise.resolve(storedStateWithTabs(tabs, "b.txt")), platform);
      bridge.listWorkspaceFiles.mockResolvedValue({
        visibility: { status: "ready", rules: [] },
        files: tabs.map((path) => ({ path, kind: "file" as const })),
        folders: [],
      });
      renderShell(bridge);
      await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
      const pane = within(screen.getByTestId("editor-group-primary"));
      const strip = () => pane.getAllByRole("tab").map((tab) => tab.dataset.testid);
      const active = () =>
        pane.getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")
          ?.dataset.testid;

      fireEvent.keyDown(window, { key: "w", ...primary });
      await waitFor(() => expect(strip()).toEqual(["a.txt", "c.txt"].map(editorTabTestId)));
      act(() => bridge.emitMenuCommand("close-tab"));
      await waitFor(() => expect(strip()).toEqual([editorTabTestId("a.txt")]));

      fireEvent.keyDown(window, { key: "T", shiftKey: true, ...primary });
      await waitFor(() => expect(strip()).toEqual(["a.txt", "c.txt"].map(editorTabTestId)));
      expect(active()).toBe(editorTabTestId("c.txt"));
      act(() => bridge.emitMenuCommand("reopen-closed-tab"));
      await waitFor(() => expect(strip()).toEqual(tabs.map(editorTabTestId)));
      expect(active()).toBe(editorTabTestId("b.txt"));

      act(() => bridge.emitMenuCommand("reopen-closed-tab"));
      expect(strip()).toEqual(tabs.map(editorTabTestId));
      expect(active()).toBe(editorTabTestId("b.txt"));
    },
  );

  it("passes over a closed file the listing no longer has, once it has read the listing again", async () => {
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs(["a.txt"])));
    bridge.listWorkspaceFiles.mockResolvedValue({
      visibility: { status: "ready", rules: [] },
      files: [{ path: "a.txt", kind: "file" as const }],
      folders: [],
    });
    renderShell(bridge);
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const pane = within(screen.getByTestId("editor-group-primary"));
    const strip = () => pane.queryAllByRole("tab").map((tab) => tab.dataset.testid);
    requested.path = "gone.txt";
    fireEvent.click(screen.getByRole("button", { name: "Open test tab" }));
    await waitFor(() => expect(strip()).toEqual(["a.txt", "gone.txt"].map(editorTabTestId)));

    act(() => bridge.emitMenuCommand("close-tab"));
    act(() => bridge.emitMenuCommand("close-tab"));
    await waitFor(() => expect(strip()).toEqual([]));
    const reads = bridge.listWorkspaceFiles.mock.calls.length;
    act(() => bridge.emitMenuCommand("reopen-closed-tab"));
    await waitFor(() => expect(strip()).toEqual([editorTabTestId("a.txt")]));
    expect(bridge.listWorkspaceFiles).toHaveBeenCalledTimes(reads);

    act(() => bridge.emitMenuCommand("reopen-closed-tab"));
    await waitFor(() => expect(bridge.listWorkspaceFiles).toHaveBeenCalledTimes(reads + 1));
    await act(async () => {});
    expect(strip()).toEqual([editorTabTestId("a.txt")]);
  });

  it.each(["darwin", "win32"] as const)(
    "closes the last tab, then on macOS the window (%s)",
    async (platform) => {
      const bridge = makeBridge(Promise.resolve(storedStateWithTabs(["b.md"])), platform);
      renderShell(bridge);
      await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
      const pane = within(screen.getByTestId("editor-group-primary"));
      expect(pane.getByTestId(editorTabTestId("b.md"))).toBeTruthy();

      act(() => bridge.emitMenuCommand("close-tab"));
      await waitFor(() => expect(pane.queryByTestId(editorTabTestId("b.md"))).toBeNull());
      expect(bridge.closeThisWindow).not.toHaveBeenCalled();

      act(() => bridge.emitMenuCommand("close-tab"));
      expect(bridge.closeThisWindow).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);
    },
  );

  it("opens capture recovery with History on the left and only the diff in a new right split without replacing an earlier diff", async () => {
    const earlier = momentDiffTabPath("earlier-1");
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs(["a.md", earlier])));
    bridge.getCaptureRecoveryStatus.mockResolvedValue({
      captureRecoveries: [
        {
          momentId: "rec-1",
          versionId: "v1",
          objectId: "obj-1",
          path: "a.md",
          captureMomentId: "cap-1",
          deleted: false,
        },
      ],
      mergeRemovals: [],
    });
    renderShell(bridge);
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const openHistory = await screen.findByTestId("workspace-shell-error-action");
    fireEvent.click(openHistory);

    await waitFor(() => {
      expect(screen.getAllByTestId(editorTabTestId(HISTORY_TAB_PATH))).toHaveLength(1);
      expect(screen.getByTestId(editorTabTestId(earlier))).toBeTruthy();
      expect(screen.getByTestId(editorTabTestId(momentDiffTabPath("rec-1")))).toBeTruthy();
      expect(screen.getByTestId("history-page")).toBeTruthy();
      expect(screen.getByTestId("engine-moment-diff-page")).toBeTruthy();
    });
  });

  it("passes Sharing focus to only one split Sharing tab", async () => {
    const bridge = makeBridge(
      Promise.resolve({
        ...storedStateWithTabs([SHARING_TAB_PATH]),
        editorGroups: [
          { id: "primary", tabs: [SHARING_TAB_PATH], activeTab: SHARING_TAB_PATH, size: 0.5 },
          { id: "split", tabs: [SHARING_TAB_PATH], activeTab: SHARING_TAB_PATH, size: 0.5 },
        ],
        activeEditorGroup: "primary",
      }),
    );
    renderShell(bridge);
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const views = await screen.findAllByTestId("sharing-view");
    expect(views).toHaveLength(2);
    fireEvent.click(within(views[1]!).getByRole("button", { name: "Focus s1" }));
    await waitFor(() => {
      const updated = screen.getAllByTestId("sharing-view");
      expect(updated.map((view) => view.dataset.focus)).toEqual(["granted:s1", ""]);
    });
  });
});
