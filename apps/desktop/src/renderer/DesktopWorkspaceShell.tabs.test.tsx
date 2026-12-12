// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ExplorerProps } from "./workbench/Explorer";
import { siteTabPath } from "./workbench/workbenchState";
import { makeBridge, renderShell, storedStateWithTabs } from "./DesktopWorkspaceShell.testHarness";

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
    automationFocus?: { automationId: string } | null;
    onLifecycleChanged?(): void;
  }) => (
    <div
      data-testid="transactional-collection-page"
      data-path={props.datasetPath}
      data-table={props.tableId}
      data-focus={props.automationFocus?.automationId ?? ""}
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

describe("shell tab surfaces", () => {
  it("opens the command palette from the rail", async () => {
    renderShell(makeBridge(Promise.resolve(storedStateWithTabs([]))));
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "Command palette" }));
    expect(await screen.findByTestId("command-palette")).toBeTruthy();
  });

  it("returns to the same Home tab from the rail and keeps the page open", async () => {
    renderShell(makeBridge(Promise.resolve(storedStateWithTabs([]))));
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const home = screen.getByTestId("activity-home");
    fireEvent.click(home);
    expect(screen.queryByRole("tab", { name: "Home" })).toBeNull();
    requested.path = "notes.txt";
    fireEvent.click(screen.getByRole("button", { name: "Open test tab" }));
    await screen.findByTestId("file-inspector");
    expect(home.hasAttribute("aria-current")).toBe(false);
    fireEvent.click(home);
    await screen.findByTestId("start-surface");
    expect(home.getAttribute("aria-current")).toBe("page");
    fireEvent.keyDown(screen.getByRole("tab", { name: "notes.txt" }), { key: "Enter" });
    await screen.findByTestId("file-inspector");
    fireEvent.click(home);
    expect(screen.getByRole("tab", { name: "Home" }).getAttribute("aria-selected")).toBe("true");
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

  it("opens a Data Collection's automation from its Notice in that Collection's tab, on the automation's table", async () => {
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs([])));
    const automationId = "collection:00000000-0000-4000-8000-000000000001#close-paid";
    bridge.listAutomationHolds.mockResolvedValue({
      holds: [
        {
          automationId,
          automationName: "Close paid",
          definitionHash: "0123456789abcdef",
          step: "0",
          seq: 1,
          collection: "Budget",
          collectionPath: "Budget",
          target: "https://example.test/hook",
          action: "send-http",
          stoppedFor: null,
          fileUnread: false,
        },
      ],
      stops: [],
      unreadable: false,
      unprovenPaths: [],
    });
    bridge.findAutomationCollection.mockResolvedValue({
      status: "found",
      collectionPath: "Budget",
      dataset: {
        datasetPath: "Budget/dataset.json",
        tableId: "00000000-0000-4000-8000-000000000002",
      },
    });
    renderShell(bridge);
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    fireEvent.click(await screen.findByTestId(`notice-automation-hold-${automationId}-0-open-row`));
    const page = await screen.findByTestId("transactional-collection-page");
    expect({ ...page.dataset }).toMatchObject({
      path: "Budget/dataset.json",
      table: "00000000-0000-4000-8000-000000000002",
      focus: automationId,
    });
    expect(screen.queryByTestId("collection-page")).toBeNull();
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
});
