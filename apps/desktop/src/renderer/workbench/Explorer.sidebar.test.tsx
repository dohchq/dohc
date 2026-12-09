// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ExplorerMenuEntry,
  SitePackageInfo,
  WorkspaceFileEntry,
} from "../../ipc/bridgeContract";
import type { ExplorerApps } from "./AppsSection";
import { Explorer, type ExplorerProps } from "./Explorer";
import { collectionTabPath, siteTabPath, transactionalCollectionTabPath } from "./workbenchState";

const app = {
  root: "trip",
  title: "Trip",
  kind: "static",
  confidence: "high",
  entryPath: "trip/index.html",
  configPath: null,
  packagePath: null,
  packageManager: null,
  scripts: {},
  configuredScripts: {},
  configuredPreviewMode: null,
  configuredBuildOutput: null,
  buildOutputs: [],
  sourceFiles: ["trip/index.html"],
  shareManifest: { ok: false, reason: "no-runnable-artifact" },
  diagnostics: [],
  authority: { kind: "workspace" },
} as unknown as SitePackageInfo;

function apps(overrides: Partial<ExplorerApps> = {}): ExplorerApps {
  return {
    state: { status: "ready", workspaceId: "workspace-1", apps: [app] },
    retry: vi.fn(),
    pinnedApps: [],
    onSetPinned: vi.fn(),
    ...overrides,
  };
}

const TABLE = "00000000-0000-4000-8000-000000000002";

function file(path: string): WorkspaceFileEntry {
  return { path, kind: "file" };
}

function explorerProps(overrides: Partial<ExplorerProps> = {}): ExplorerProps {
  return {
    workspaceId: "workspace-1",
    listed: true,
    files: [
      file("notes.md"),
      file("Plans/Spring.md"),
      file("trip/index.html"),
      file("guests/dataset.json"),
      file("tasks/one.md"),
    ],
    folders: ["Plans", "trip", "guests", "tasks"],
    listingRequest: 0,
    editorGroups: [{ id: "group-1", tabs: [{ path: "notes.md" }], activeTab: "notes.md", size: 1 }],
    activeEditorGroup: "group-1",
    shareView: null,
    expandedFolders: [],
    pinned: [],
    newFolderRequest: null,
    onNewPage: vi.fn(),
    onOpenFile: vi.fn(),
    onActivateTab: vi.fn(),
    onCollapseFolders: vi.fn(),
    onSetFolderExpanded: vi.fn(),
    onToggleFolder: vi.fn(),
    onTogglePin: vi.fn(),
    collectionFolders: new Set(["tasks"]),
    appFolders: new Set(["trip"]),
    onOpenCollection: vi.fn(),
    apps: apps(),
    dataCollections: [
      { datasetId: "d", datasetPath: "guests/dataset.json", tableId: TABLE, name: "Guests" },
    ],
    onOpenDataCollection: vi.fn(),
    onPathsChanged: vi.fn(),
    onImportFiles: vi.fn(),
    onRefreshShareMounts: vi.fn(),
    onUnmountShare: vi.fn(),
    onShare: vi.fn(),
    onRefresh: vi.fn(() => 1),
    onError: vi.fn(),
    onNotice: vi.fn(),
    onNewCollection: vi.fn(),
    ...overrides,
  };
}

function activeTab(path: string): Pick<ExplorerProps, "editorGroups"> {
  return { editorGroups: [{ id: "group-1", tabs: [{ path }], activeTab: path, size: 1 }] };
}

function section(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

function bandLabels(): string[] {
  return screen
    .queryAllByTestId("collection-row")
    .map((row) => row.querySelector(".truncate")?.textContent ?? "");
}

function pinnedLabels(): string[] {
  return screen
    .queryAllByTestId("sidebar-pinned-row")
    .map((row) => row.querySelector(".truncate")?.textContent ?? "");
}

function treeRow(path: string): HTMLElement {
  const found = screen.getAllByTestId("tree-row").find((row) => row.dataset.path === path);
  if (!found) throw new Error(`no tree row for ${path}`);
  return found;
}

const RENAME: ExplorerMenuEntry = { kind: "item", label: "Rename", id: "rename" };
const SET_ICON: ExplorerMenuEntry = { kind: "item", label: "Set icon…", id: "set-icon" };
const DELETE: ExplorerMenuEntry = { kind: "item", label: "Delete", id: "delete" };

const bridge = {
  readExplorerMenu: vi.fn(async (_input: unknown): Promise<ExplorerMenuEntry[]> => [
    RENAME,
    DELETE,
  ]),
  deleteWorkspacePath: vi.fn(async (_input: { workspaceId: string; relativePath: string }) => ({
    trashed: true,
    operationId: "dohc-operation:22222222-2222-4222-8222-222222222222",
    undo: { available: true as const },
  })),
  createWorkspaceFile: vi.fn().mockResolvedValue({}),
  moveWorkspacePath: vi.fn(),
  readWorkspaceText: vi.fn(),
  writeWorkspaceText: vi.fn(),
};

beforeEach(() => {
  vi.stubGlobal("dohcDesktop", bridge);
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the sidebar's Files section", () => {
  const empty = {
    files: [],
    folders: [],
    dataCollections: [],
    collectionFolders: new Set<string>(),
  };

  it("shows nothing under Files before the first listing", () => {
    render(<Explorer {...explorerProps({ ...empty, listed: false })} />);

    expect(screen.queryByText("No files yet.")).toBeNull();
    expect(screen.queryByRole("tree")).toBeNull();
  });

  it('shows "No files yet." after an empty listing', () => {
    render(<Explorer {...explorerProps(empty)} />);

    const line = within(section("Files")).getByText("No files yet.");
    expect(line.className).toContain("text-muted");
    expect(screen.queryByRole("tree")).toBeNull();
  });

  it("shows the tree after a listing with a file", () => {
    render(<Explorer {...explorerProps({ ...empty, files: [file("notes.md")] })} />);

    expect(within(screen.getByRole("tree")).getByRole("treeitem", { name: "notes" })).toBeTruthy();
    expect(screen.queryByText("No files yet.")).toBeNull();
  });

  it('swaps "No files yet." for the new folder row in an empty workspace', async () => {
    const user = userEvent.setup();
    render(<Explorer {...explorerProps(empty)} />);

    await user.click(within(section("Files")).getByRole("button", { name: "New folder" }));

    expect((await screen.findByTestId("tree-edit-input")).getAttribute("aria-label")).toBe(
      "New folder name",
    );
    expect(screen.queryByText("No files yet.")).toBeNull();
  });

  it("shows every workspace folder in Files accurately on disk and opens objects on click", () => {
    const props = explorerProps({
      folders: ["trip", "tasks", "guests", "trip-logistics", "Plans"],
    });
    render(<Explorer {...props} />);

    // Every real workspace folder stays visible in Files at normal contrast with its folder name on disk.
    expect(screen.queryByRole("region", { name: "Collections" })).toBeNull();
    expect(screen.queryByTestId("sidebar-toggle-backing-folders")).toBeNull();
    expect(treeRow("trip")).toBeTruthy();
    expect(treeRow("tasks")).toBeTruthy();
    expect(treeRow("guests").getAttribute("aria-label")).toBe("guests");
    expect(treeRow("guests").title).toBe("guests — Guests");
    expect(treeRow("trip-logistics")).toBeTruthy();
    expect(treeRow("Plans")).toBeTruthy();
    expect(treeRow("notes.md")).toBeTruthy();

    fireEvent.click(treeRow("trip"));
    expect(props.onOpenFile).toHaveBeenCalledWith(siteTabPath("trip"));
    fireEvent.click(treeRow("tasks"));
    expect(props.onOpenCollection).toHaveBeenCalledWith("tasks");
    fireEvent.click(treeRow("guests"));
    expect(props.onOpenDataCollection).toHaveBeenCalledWith("guests/dataset.json", TABLE);
    fireEvent.click(treeRow("Plans"));
    expect(props.onToggleFolder).toHaveBeenCalledWith("Plans");
    expect(props.onToggleFolder).toHaveBeenCalledTimes(1);
  });

  it("leads an App folder's menu with Show source and Open beside", async () => {
    const user = userEvent.setup();
    const onOpenBeside = vi.fn();
    const props = explorerProps({ onOpenBeside });
    render(<Explorer {...props} />);

    fireEvent.contextMenu(treeRow("trip"));
    const menu = await screen.findByRole("menu", { name: "trip" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: "trip", kind: "folder", object: "app" }),
    );
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.dataset.testid),
    ).toEqual([
      "explorer-menu-item-show-source",
      "explorer-menu-item-open-beside",
      "explorer-menu-item-rename",
      "explorer-menu-item-delete",
    ]);
    await user.click(screen.getByTestId("explorer-menu-item-open-beside"));
    expect(onOpenBeside).toHaveBeenCalledWith(siteTabPath("trip"));

    fireEvent.contextMenu(treeRow("trip"));
    await user.click(await screen.findByTestId("explorer-menu-item-show-source"));
    expect(props.onSetFolderExpanded).toHaveBeenCalledWith("trip", true);
    expect(props.onOpenFile).not.toHaveBeenCalled();
  });

  it("offers no Show source for a plain folder, and Open beside only for what a row opens", async () => {
    render(<Explorer {...explorerProps({ onOpenBeside: vi.fn() })} />);

    fireEvent.contextMenu(treeRow("Plans"));
    await screen.findByRole("menu", { name: "Plans" });
    expect(screen.queryByTestId("explorer-menu-item-show-source")).toBeNull();
    expect(screen.queryByTestId("explorer-menu-item-open-beside")).toBeNull();

    fireEvent.contextMenu(treeRow("notes.md"));
    await screen.findByRole("menu", { name: "notes.md" });
    expect(screen.getByTestId("explorer-menu-item-open-beside")).toBeTruthy();
    expect(screen.queryByTestId("explorer-menu-item-show-source")).toBeNull();
  });
});

describe("Pinned", () => {
  it("draws no Pinned section with nothing pinned", () => {
    render(<Explorer {...explorerProps()} />);

    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
  });

  it("keeps Pinned to non-app pins while pinned Apps stay in Apps without double-listing", () => {
    render(
      <Explorer
        {...explorerProps({
          pinned: ["notes.md", "trip", collectionTabPath("tasks"), "gone.md"],
          apps: apps({ pinnedApps: ["trip"] }),
        })}
      />,
    );

    expect(pinnedLabels()).toEqual(["notes", "tasks"]);
    const appRows = within(section("Apps")).getAllByTestId("sidebar-app-row");
    expect(
      appRows.map((row) => [row.querySelector(".truncate")?.textContent, row.dataset.pinned]),
    ).toEqual([["Trip", "true"]]);
  });

  it("opens a pinned row, and offers Open, Open beside and Unpin from its menu", async () => {
    const user = userEvent.setup();
    const onOpenBeside = vi.fn();
    const onUnpin = vi.fn();
    const props = explorerProps({ pinned: ["notes.md"], onOpenBeside, onUnpin });
    render(<Explorer {...props} />);

    const notes = within(section("Pinned")).getByRole("button", { name: "notes" });
    expect(notes.getAttribute("aria-current")).toBe("page");
    await user.click(notes);
    expect(props.onOpenFile).toHaveBeenLastCalledWith("notes.md");

    fireEvent.contextMenu(notes);
    const menu = await screen.findByTestId("sidebar-pinned-menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Open", "Open beside", "Unpin"]);
    await user.click(screen.getByTestId("sidebar-pinned-open-beside"));
    expect(onOpenBeside).toHaveBeenCalledWith("notes.md");

    notes.focus();
    fireEvent.keyDown(notes, { key: "F10", shiftKey: true });
    await user.click(await screen.findByTestId("sidebar-pinned-unpin"));
    expect(onUnpin).toHaveBeenCalledWith("notes.md");
    // Pinned keeps its own menu; main's is the tree's.
    expect(bridge.readExplorerMenu).not.toHaveBeenCalled();
  });

  it("shows a pinned folder's row in the tree", async () => {
    const props = explorerProps({ pinned: ["Plans"] });
    render(<Explorer {...props} />);

    fireEvent.click(within(section("Pinned")).getByRole("button", { name: "Plans" }));
    expect(props.onSetFolderExpanded).toHaveBeenCalledWith("Plans", true);
    await waitFor(() => expect(treeRow("Plans").getAttribute("aria-selected")).toBe("true"));
    expect(props.onOpenFile).not.toHaveBeenCalled();
  });
});

describe("Apps", () => {
  const docsApp = { ...app, root: "docs", title: "Docs" } as unknown as SitePackageInfo;
  const rootApp = { ...app, root: ".", title: "Root App" } as unknown as SitePackageInfo;

  it("keeps a compact Apps header at 0 apps in own workspaces with New app and Workshop Island, and omits Apps in empty share views", async () => {
    const user = userEvent.setup();
    const onNewApp = vi.fn();
    const onAddWorkshopIsland = vi.fn();
    const props = explorerProps({
      apps: apps({
        state: { status: "ready", workspaceId: "workspace-1", apps: [] },
        onNewApp,
        onAddWorkshopIsland,
      }),
    });
    const view = render(<Explorer {...props} />);
    const appsRegion = section("Apps");
    expect(within(appsRegion).queryAllByTestId("sidebar-app-row")).toEqual([]);
    await user.click(within(appsRegion).getByRole("button", { name: "New app" }));
    expect(onNewApp).toHaveBeenCalledOnce();
    await user.click(within(appsRegion).getByRole("button", { name: "Apps actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Add Workshop Island" }));
    expect(onAddWorkshopIsland).toHaveBeenCalledOnce();

    // Once workshop-island exists, Apps actions disappears.
    view.rerender(<Explorer {...props} folders={[...props.folders, "workshop-island"]} />);
    expect(within(section("Apps")).queryByRole("button", { name: "Apps actions" })).toBeNull();

    // In a share view with 0 apps, no failed read, and no missing pins, Apps omits itself.
    view.rerender(<Explorer {...props} shareView={{ granterEmail: "owner@example.com" }} />);
    expect(screen.queryByRole("region", { name: "Apps" })).toBeNull();
  });

  it("starts expanded, keeps pinned and active apps when collapsed, and resets on workspace switch", async () => {
    const user = userEvent.setup();
    const budgetApp = { ...app, root: "budget", title: "Budget" } as unknown as SitePackageInfo;
    const props = explorerProps({
      ...activeTab(siteTabPath("docs")),
      apps: apps({
        state: { status: "ready", workspaceId: "workspace-1", apps: [budgetApp, docsApp, app] },
        pinnedApps: ["trip"],
      }),
    });
    const view = render(<Explorer {...props} />);
    const titles = () =>
      within(section("Apps"))
        .getAllByTestId("sidebar-app-row")
        .map((row) => row.querySelector(".truncate")?.textContent ?? "");
    expect(titles()).toEqual(["Trip", "Budget", "Docs"]);

    const toggle = within(section("Apps")).getByRole("button", { name: "Apps" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(titles()).toEqual(["Trip", "Docs"]);

    view.rerender(
      <Explorer
        {...props}
        workspaceId="workspace-2"
        apps={apps({
          state: { status: "ready", workspaceId: "workspace-2", apps: [budgetApp, docsApp, app] },
          pinnedApps: ["trip"],
        })}
      />,
    );
    expect(
      within(section("Apps")).getByRole("button", { name: "Apps" }).getAttribute("aria-expanded"),
    ).toBe("true");
    expect(titles()).toEqual(["Trip", "Budget", "Docs"]);
  });

  it("preserves loading and missing pinned apps, and keeps pinned apps alongside RetryRow on failure", async () => {
    const user = userEvent.setup();
    const onUnpin = vi.fn();
    const retry = vi.fn();
    render(
      <Explorer
        {...explorerProps({
          onUnpin,
          apps: apps({
            state: { status: "failed", workspaceId: "workspace-1" },
            retry,
            pinnedApps: ["apps/gone", "trip"],
            pinnedAppDetails: [
              { root: "apps/gone", label: "gone", missing: true },
              { root: "trip", label: "Trip", missing: false },
            ],
          }),
        })}
      />,
    );

    const appsRegion = section("Apps");
    expect(within(appsRegion).getByTestId("sites-failed")).toBeTruthy();
    await user.click(within(appsRegion).getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();

    const rows = within(appsRegion).getAllByTestId("sidebar-app-row");
    expect(rows.map((row) => [row.dataset.appRoot, row.dataset.missing])).toEqual([
      ["apps/gone", "true"],
      ["trip", undefined],
    ]);
    fireEvent.contextMenu(rows[0]!);
    const menu = await screen.findByTestId("sidebar-apps-menu");
    expect(within(menu).queryByTestId("sidebar-apps-open")).toBeNull();
    expect(within(menu).queryByTestId("sidebar-apps-open-beside")).toBeNull();
    await user.click(within(menu).getByTestId("sidebar-apps-unpin"));
    expect(onUnpin).toHaveBeenCalledWith(siteTabPath("apps/gone"));
  });

  it("uses main's authoritative menu without leaking tree multiselection, and expands source on Show source", async () => {
    const user = userEvent.setup();
    const props = explorerProps();
    render(<Explorer {...props} />);

    // Select two items in the tree, including "trip".
    fireEvent.click(treeRow("notes.md"));
    fireEvent.click(treeRow("trip"), { ctrlKey: true });

    // Right-click "Trip" in the Apps section — must open single-item home-object menu, not multi-select.
    const tripAppRow = within(section("Apps")).getByTestId("sidebar-app-row");
    fireEvent.contextMenu(tripAppRow);
    await waitFor(() => expect(bridge.readExplorerMenu).toHaveBeenCalledOnce());
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "folder",
        path: "trip",
        surface: "home-object",
        object: "app",
      }),
    );
    expect(bridge.readExplorerMenu.mock.calls[0]![0]).not.toHaveProperty("count");
    const showSource = await screen.findByTestId("explorer-menu-item-show-source");
    await user.click(showSource);
    expect(props.onSetFolderExpanded).toHaveBeenCalledWith("trip", true);
    await waitFor(() => expect(treeRow("trip").getAttribute("aria-selected")).toBe("true"));
  });

  it("caps Apps at 5 rows by default and expands via Show N more", async () => {
    const user = userEvent.setup();
    const manyApps = Array.from({ length: 8 }, (_, index) => ({
      ...app,
      root: `app-${index}`,
      title: `App ${index + 1}`,
    })) as unknown as SitePackageInfo[];
    render(
      <Explorer
        {...explorerProps({
          apps: apps({ state: { status: "ready", workspaceId: "workspace-1", apps: manyApps } }),
        })}
      />,
    );

    const appsRegion = section("Apps");
    expect(within(appsRegion).getAllByTestId("sidebar-app-row")).toHaveLength(5);
    const more = within(appsRegion).getByTestId("sidebar-apps-more");
    expect(more.textContent).toBe("Show 3 more");
    await user.click(more);
    expect(within(appsRegion).getAllByTestId("sidebar-app-row")).toHaveLength(8);
    expect(within(appsRegion).getByTestId("sidebar-apps-more").textContent).toBe("Show less");
  });

  it("renders a non-collapsible Apps heading when a workspace has zero apps", () => {
    render(
      <Explorer
        {...explorerProps({
          apps: apps({
            state: { status: "ready", workspaceId: "workspace-1", apps: [] },
            onNewApp: vi.fn(),
          }),
        })}
      />,
    );
    const appsRegion = section("Apps");
    expect(within(appsRegion).queryByRole("button", { name: "Apps" })).toBeNull();
    expect(within(appsRegion).getByRole("heading", { name: "Apps" })).toBeTruthy();
    expect(within(appsRegion).getByRole("button", { name: "New app" })).toBeTruthy();
  });

  it("limits root apps ('.') to Open, Open beside, Pin/Unpin, and title Rename without calling main's folder menu", async () => {
    const user = userEvent.setup();
    const onSetPinned = vi.fn();
    const onOpenBeside = vi.fn();
    render(
      <Explorer
        {...explorerProps({
          onOpenBeside,
          apps: apps({
            state: { status: "ready", workspaceId: "workspace-1", apps: [rootApp] },
            onSetPinned,
          }),
        })}
      />,
    );

    const row = within(section("Apps")).getByTestId("sidebar-app-row");
    fireEvent.contextMenu(row);
    const menu = await screen.findByTestId("sidebar-apps-menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Open", "Open beside", "Pin", "Rename"]);
    expect(bridge.readExplorerMenu).not.toHaveBeenCalled();
    await user.click(within(menu).getByTestId("sidebar-apps-pin"));
    expect(onSetPinned).toHaveBeenCalledWith(".", true);
  });

  it("marks disappeared settings pins and legacy app-tab pins Missing once discovery settles, and keeps Unpin working", async () => {
    const user = userEvent.setup();
    const onUnpin = vi.fn();
    render(
      <Explorer
        {...explorerProps({
          onUnpin,
          pinned: [siteTabPath("apps/legacy-gone")],
          apps: apps({
            state: { status: "ready", workspaceId: "workspace-1", apps: [] },
            pinnedApps: ["apps/settings-gone"],
            // Stale pinnedAppDetails still claims missing: false after discovery refreshed.
            pinnedAppDetails: [{ root: "apps/settings-gone", label: "Old Portal", missing: false }],
          }),
        })}
      />,
    );

    const rows = within(section("Apps")).getAllByTestId("sidebar-app-row");
    expect(
      rows.map((row) => [
        row.dataset.appRoot,
        row.querySelector(".truncate")?.textContent,
        row.dataset.missing,
      ]),
    ).toEqual([
      ["apps/settings-gone", "Old Portal", "true"],
      ["apps/legacy-gone", "legacy-gone", "true"],
    ]);

    fireEvent.contextMenu(rows[1]!);
    const menu = await screen.findByTestId("sidebar-apps-menu");
    expect(within(menu).queryByTestId("sidebar-apps-open")).toBeNull();
    await user.click(within(menu).getByTestId("sidebar-apps-unpin"));
    expect(onUnpin).toHaveBeenCalledWith(siteTabPath("apps/legacy-gone"));
  });

  it("renames an App's title in dohc.json from Apps menu or F2 without moving its folder", async () => {
    const user = userEvent.setup();
    const props = explorerProps();
    render(<Explorer {...props} />);

    // Menu Rename writes title to dohc.json (even with characters invalid in folder names).
    fireEvent.contextMenu(within(section("Apps")).getByTestId("sidebar-app-row"));
    await user.click(await screen.findByTestId("explorer-menu-item-rename"));
    const input = await screen.findByTestId("sidebar-app-rename-input");
    expect(document.activeElement).toBe(input);
    expect((input as HTMLInputElement).value).toBe("Trip");
    await user.clear(input);
    await user.type(input, "Trip Planner: Q3/Q4{Enter}");
    await waitFor(() =>
      expect(bridge.createWorkspaceFile).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: "workspace-1",
          relativePath: "trip/dohc.json",
          initialText: expect.stringContaining('"title": "Trip Planner: Q3/Q4"'),
        }),
      ),
    );
    expect(bridge.moveWorkspacePath).not.toHaveBeenCalled();

    // F2 on the focused App row opens the same inline title rename input, and IME
    // composition keys neither commit nor cancel the rename.
    const row = within(section("Apps")).getByTestId("sidebar-app-row");
    row.focus();
    fireEvent.keyDown(row, { key: "F2" });
    const f2Input = await screen.findByTestId("sidebar-app-rename-input");
    expect(document.activeElement).toBe(f2Input);
    fireEvent.keyDown(f2Input, { key: "Enter", keyCode: 229, isComposing: true });
    fireEvent.keyDown(f2Input, { key: "Escape", keyCode: 229, isComposing: true });
    expect(screen.getByTestId("sidebar-app-rename-input")).toBeTruthy();
    fireEvent.keyDown(f2Input, { key: "Escape" });
    expect(screen.queryByTestId("sidebar-app-rename-input")).toBeNull();
  });

  it("closes an already-open bulk Files menu when one of its targets disappears from the listing", async () => {
    const initial = explorerProps();
    const view = render(<Explorer {...initial} />);

    fireEvent.click(treeRow("notes.md"));
    fireEvent.click(treeRow("trip"), { ctrlKey: true });
    fireEvent.contextMenu(treeRow("notes.md"));
    await screen.findByTestId("explorer-menu-item-delete");

    view.rerender(
      <Explorer
        {...initial}
        files={initial.files.filter((entry) => !entry.path.startsWith("trip/"))}
        folders={initial.folders.filter((folder) => folder !== "trip")}
      />,
    );
    await waitFor(() => expect(screen.queryByTestId("explorer-menu-item-delete")).toBeNull());
    expect(bridge.deleteWorkspacePath).not.toHaveBeenCalled();
  });
});

describe("Collections above the tree", () => {
  it("holds Collections' place while its list is read again, and says nothing yet", () => {
    render(
      <Explorer
        {...explorerProps({
          dataCollections: [],
          collectionFolders: new Set(),
          onIncludeArchivedCollections: vi.fn(),
          includeArchivedCollections: true,
          collectionsUnknown: "reading",
        })}
      />,
    );

    expect(section("Collections")).toBeTruthy();
    expect(screen.queryByTestId("collections-failed")).toBeNull();
  });

  it("leaves Try again in Collections' place when that read fails, and still says nothing", () => {
    const onRetryCollections = vi.fn();
    render(
      <Explorer
        {...explorerProps({
          dataCollections: [],
          collectionFolders: new Set(),
          onIncludeArchivedCollections: vi.fn(),
          includeArchivedCollections: true,
          collectionsUnknown: "failed",
          onRetryCollections,
        })}
      />,
    );

    fireEvent.click(
      within(screen.getByTestId("collections-failed")).getByRole("button", { name: "Try again" }),
    );
    expect(onRetryCollections).toHaveBeenCalledOnce();
  });

  it("lists standalone Collections in Files with active highlight, Archived label, and opens each kind", async () => {
    const user = userEvent.setup();
    const activeGuests = transactionalCollectionTabPath("guests/dataset.json", TABLE);
    const props = explorerProps({
      ...activeTab(activeGuests),
      dataCollections: [
        {
          datasetId: "d",
          datasetPath: "guests/dataset.json",
          tableId: TABLE,
          name: "Guests",
          archived: true,
        },
      ],
    });
    render(<Explorer {...props} />);

    expect(screen.queryByRole("region", { name: "Collections" })).toBeNull();
    const guestsRow = treeRow("guests");
    expect(guestsRow.getAttribute("aria-label")).toBe("guests, Archived");
    expect(guestsRow.textContent).toContain("Archived");
    expect(guestsRow.className).toContain("bg-selected");
    await user.click(guestsRow);
    expect(props.onOpenDataCollection).toHaveBeenCalledWith("guests/dataset.json", TABLE);
    // Header create actions fall back to the parent folder when a data Collection folder is selected.
    await user.click(within(section("Files")).getByRole("button", { name: "New page" }));
    expect(props.onNewPage).toHaveBeenLastCalledWith("");
    await user.click(within(section("Files")).getByTestId("explorer-collections-add"));
    expect(props.onNewCollection).toHaveBeenLastCalledWith("");
    await user.click(treeRow("tasks"));
    expect(props.onOpenCollection).toHaveBeenCalledWith("tasks");
  });

  it("caps unplaced Collections in the fallback strip at 5 rows and offers server paging", () => {
    const loaded = Array.from({ length: 24 }, (_, index) => ({
      datasetId: `d${index}`,
      datasetPath: `c${index}/dataset.json`,
      tableId: TABLE,
      name: `Collection ${index}`,
    }));
    const view = render(
      <Explorer
        {...explorerProps({
          dataCollections: loaded,
          collectionFolders: new Set(),
          onMoreDataCollections: vi.fn(),
        })}
      />,
    );
    expect(screen.getAllByTestId("collection-row")).toHaveLength(5);
    expect(screen.getByTestId("sidebar-collections-more").textContent).toBe("Show 19 more");
    fireEvent.click(screen.getByTestId("sidebar-collections-more"));
    expect(screen.getAllByTestId("collection-row")).toHaveLength(24);
    expect(screen.getByTestId("collections-more").textContent).toBe("Show more Collections");
    view.rerender(
      <Explorer {...explorerProps({ dataCollections: loaded, collectionFolders: new Set() })} />,
    );
    expect(screen.queryByTestId("collections-more")).toBeNull();
  });

  it("loads a row's view on pointer enter and keyboard focus", () => {
    const onRowPointed = vi.fn();
    render(<Explorer {...explorerProps({ onRowPointed })} />);

    fireEvent.pointerEnter(treeRow("guests"));
    expect(onRowPointed).toHaveBeenLastCalledWith(
      transactionalCollectionTabPath("guests/dataset.json", TABLE),
      false,
    );
    fireEvent.focus(treeRow("tasks"));
    expect(onRowPointed).toHaveBeenLastCalledWith("tasks", true);
    fireEvent.pointerEnter(treeRow("notes.md"));
    expect(onRowPointed).toHaveBeenLastCalledWith("notes.md", false);
  });

  it("opens no menu from a section's header", () => {
    render(<Explorer {...explorerProps()} />);

    fireEvent.contextMenu(screen.getByTestId("explorer-files-header"));
    const newPage = within(section("Files")).getByRole("button", { name: "New page" });
    newPage.focus();
    fireEvent.keyDown(newPage, { key: "ContextMenu" });
    fireEvent.keyDown(newPage, { key: "F10", shiftKey: true });
    expect(bridge.readExplorerMenu).not.toHaveBeenCalled();
  });

  it("asks main for the object's menu and pins a standalone Collection's table tab from Files", async () => {
    const user = userEvent.setup();
    const onTogglePin = vi.fn();
    bridge.readExplorerMenu.mockResolvedValue([
      RENAME,
      { kind: "item", label: "Pin", id: "pin" },
      DELETE,
    ]);
    render(<Explorer {...explorerProps({ pinned: ["tasks"], onTogglePin })} />);

    fireEvent.contextMenu(treeRow("guests"));
    await screen.findByRole("menu", { name: "guests" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "guests",
      kind: "folder",
      surface: "files",
      pinned: false,
      object: "data-collection",
    });
    await user.click(await screen.findByRole("menuitem", { name: "Pin" }));
    expect(onTogglePin).toHaveBeenCalledWith(
      transactionalCollectionTabPath("guests/dataset.json", TABLE),
    );

    const tasks = treeRow("tasks");
    tasks.focus();
    fireEvent.keyDown(tasks, { key: "ContextMenu" });
    await screen.findByRole("menu", { name: "tasks" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "tasks",
      kind: "folder",
      surface: "files",
      pinned: true,
      object: "collection",
    });
  });
});

describe("Accordion App cards and Files Collections", () => {
  const siteApp = (
    root: string,
    title: string,
    declaredCollections?: SitePackageInfo["declaredCollections"],
    authority: SitePackageInfo["authority"] = { kind: "workspace" },
  ): SitePackageInfo =>
    ({
      ...app,
      root,
      title,
      entryPath: `${root}/index.html`,
      sourceFiles: [`${root}/index.html`],
      authority,
      ...(declaredCollections ? { declaredCollections } : {}),
    }) as SitePackageInfo;

  const groupedWorkspaceProps = (overrides: Partial<ExplorerProps> = {}): ExplorerProps =>
    explorerProps({
      files: [
        file("notes.md"),
        file("dashboard/index.html"),
        file("money/index.html"),
        file("workouts/index.html"),
        file("currencies/dataset.json"),
        file("accounts/dataset.json"),
        file("sets/dataset.json"),
        file("waitlist/dataset.json"),
        file("workouts/notes/one.md"),
      ],
      folders: ["dashboard", "money", "workouts", "currencies", "accounts", "sets", "waitlist"],
      appFolders: new Set(["dashboard", "money", "workouts"]),
      collectionFolders: new Set(["workouts/notes"]),
      apps: apps({
        state: {
          status: "ready",
          workspaceId: "workspace-1",
          apps: [
            siteApp("dashboard", "Dashboard", {
              datasetPaths: ["accounts/dataset.json"],
              collectionPaths: [],
            }),
            siteApp("money", "Money", {
              datasetPaths: ["accounts/dataset.json", "currencies/dataset.json"],
              collectionPaths: [],
            }),
            siteApp("workouts", "Workouts", {
              datasetPaths: ["sets/dataset.json"],
              collectionPaths: [],
            }),
            siteApp("empty-app", "Empty app"),
          ],
        },
      }),
      dataCollections: [
        {
          datasetId: "d-cur",
          datasetPath: "currencies/dataset.json",
          tableId: TABLE,
          name: "Currencies",
        },
        {
          datasetId: "d-acc",
          datasetPath: "accounts/dataset.json",
          tableId: TABLE,
          name: "Accounts",
        },
        { datasetId: "d-sets", datasetPath: "sets/dataset.json", tableId: TABLE, name: "Sets" },
        {
          datasetId: "d-wait",
          datasetPath: "waitlist/dataset.json",
          tableId: TABLE,
          name: "drive-waitlist",
        },
      ],
      ...overrides,
    });

  it("starts App cards closed with subtitles, keeps one accordion open at a time, and places standalone Collections in Files", async () => {
    const user = userEvent.setup();
    const props = groupedWorkspaceProps();
    render(<Explorer {...props} />);

    const appCard = (root: string) =>
      screen.getAllByTestId("sidebar-app-card").find((card) => card.dataset.appRoot === root)!;

    // All App cards start closed by default with quiet count subtitles; Empty app has no toggle.
    expect(appCard("dashboard").textContent).toContain("1 Collection");
    expect(appCard("money").textContent).toContain("2 Collections");
    expect(appCard("workouts").textContent).toContain("2 Collections");
    expect(appCard("empty-app").textContent).toContain("App");
    expect(
      within(appCard("dashboard"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(within(appCard("empty-app")).queryByTestId("sidebar-app-collections-toggle")).toBeNull();

    // Standalone waitlist lives in Files alongside all real disk folders; no Collections strip renders.
    expect(screen.queryByRole("region", { name: "Collections" })).toBeNull();
    expect(treeRow("waitlist").getAttribute("aria-label")).toBe("waitlist");
    expect(treeRow("waitlist").title).toBe("waitlist — drive-waitlist");
    expect(treeRow("currencies")).toBeTruthy();
    expect(treeRow("accounts")).toBeTruthy();
    expect(treeRow("sets")).toBeTruthy();

    // Single-open accordion: opening Money folds Dashboard; opening Workouts folds Money.
    await user.click(within(appCard("dashboard")).getByTestId("sidebar-app-collections-toggle"));
    expect(
      within(appCard("dashboard"))
        .getAllByTestId("collection-row")
        .map((row) => row.querySelector(".truncate")?.textContent),
    ).toEqual(["Accounts"]);

    await user.click(within(appCard("money")).getByTestId("sidebar-app-collections-toggle"));
    expect(
      within(appCard("dashboard"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      within(appCard("money"))
        .getAllByTestId("collection-row")
        .map((row) => row.querySelector(".truncate")?.textContent),
    ).toEqual(["Currencies", "Accounts"]);

    await user.click(within(appCard("money")).getByRole("button", { name: "Currencies" }));
    expect(props.onOpenDataCollection).toHaveBeenCalledWith("currencies/dataset.json", TABLE);

    await user.click(within(appCard("workouts")).getByTestId("sidebar-app-collections-toggle"));
    expect(
      within(appCard("money"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      within(appCard("workouts"))
        .getAllByTestId("collection-row")
        .map((row) => row.querySelector(".truncate")?.textContent),
    ).toEqual(["Sets", "notes"]);
    await user.click(within(appCard("workouts")).getByRole("button", { name: "notes" }));
    expect(props.onOpenCollection).toHaveBeenCalledWith("workouts/notes");
  });

  it("auto-opens an App card when its Collection is active, respects manual collapse, and resets on workspace switch", async () => {
    const user = userEvent.setup();
    const openCur = transactionalCollectionTabPath("currencies/dataset.json", TABLE);
    const openSets = transactionalCollectionTabPath("sets/dataset.json", TABLE);
    const props = groupedWorkspaceProps(activeTab(openCur));
    const view = render(<Explorer {...props} />);
    const appCard = (root: string) =>
      screen.getAllByTestId("sidebar-app-card").find((card) => card.dataset.appRoot === root)!;

    // Money opens automatically because Currencies is active; Dashboard stays closed.
    const moneyToggle = within(appCard("money")).getByTestId("sidebar-app-collections-toggle");
    expect(moneyToggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(appCard("dashboard"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      within(appCard("money"))
        .getByRole("button", { name: "Currencies" })
        .getAttribute("aria-current"),
    ).toBe("page");

    // Manual collapse beats auto-open while Currencies remains active.
    await user.click(moneyToggle);
    expect(moneyToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(appCard("money")).queryByRole("button", { name: "Currencies" })).toBeNull();

    // Leaving to a non-Collection tab and returning to Currencies auto-opens Money again.
    view.rerender(<Explorer {...groupedWorkspaceProps(activeTab("notes.md"))} />);
    view.rerender(<Explorer {...groupedWorkspaceProps(activeTab(openCur))} />);
    expect(
      within(appCard("money"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("true");

    // Switching active tab to Sets auto-opens Workouts.
    view.rerender(<Explorer {...groupedWorkspaceProps(activeTab(openSets))} />);
    expect(
      within(appCard("workouts"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("true");

    // Switching workspaces with no active Collection leaves even a single App card closed.
    view.rerender(
      <Explorer
        {...groupedWorkspaceProps({
          workspaceId: "workspace-2",
          apps: apps({
            state: {
              status: "ready",
              workspaceId: "workspace-2",
              apps: [
                siteApp("money", "Money", {
                  datasetPaths: ["accounts/dataset.json", "currencies/dataset.json"],
                  collectionPaths: [],
                }),
              ],
            },
          }),
        })}
      />,
    );
    expect(
      within(appCard("money"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("caps an expanded App ledger at 4 rows and offers an inline filter once Collections exceed 4", async () => {
    const user = userEvent.setup();
    const names = ["Accounts", "Budgets", "Categories", "Invoices", "Ledgers", "Receipts", "Taxes"];
    const makeCollections = (count: number) =>
      names.slice(0, count).map((name, index) => ({
        datasetId: `d-${index}`,
        datasetPath: "finance/dataset.json",
        tableId: `00000000-0000-4000-8000-00000000001${index}`,
        name,
      }));
    const financeProps = (count: number, extra: Partial<ExplorerProps> = {}) =>
      explorerProps({
        files: [file("notes.md"), file("finance/index.html"), file("finance/dataset.json")],
        folders: ["finance"],
        appFolders: new Set(["finance"]),
        collectionFolders: new Set(),
        apps: apps({
          state: {
            status: "ready",
            workspaceId: "workspace-1",
            apps: [siteApp("finance", "Finance")],
          },
        }),
        dataCollections: makeCollections(count),
        ...extra,
      });

    // At 4 Collections, no filter appears; at 5 (exceeds the 4-row cap), the filter appears.
    const view = render(<Explorer {...financeProps(4)} />);
    const card = () => screen.getByTestId("sidebar-app-card");
    await user.click(within(card()).getByTestId("sidebar-app-collections-toggle"));
    expect(within(card()).getAllByTestId("collection-row")).toHaveLength(4);
    expect(within(card()).queryByTestId("sidebar-app-collections-filter")).toBeNull();

    view.rerender(<Explorer {...financeProps(5)} />);
    expect(within(card()).getByTestId("sidebar-app-collections-filter")).toBeTruthy();

    view.rerender(<Explorer {...financeProps(7, { onMoreDataCollections: vi.fn() })} />);
    expect(card().textContent).toContain("7+ Collections");

    // Starts capped at 4 rows with Show 3 more + inline filter input.
    expect(within(card()).getAllByTestId("collection-row")).toHaveLength(4);
    expect(within(card()).getByTestId("sidebar-app-collections-more").textContent).toBe(
      "Show 3 more",
    );
    const filter = within(card()).getByTestId("sidebar-app-collections-filter") as HTMLInputElement;
    await user.type(filter, "tax");
    expect(
      within(card())
        .getAllByTestId("collection-row")
        .map((row) => row.querySelector(".truncate")?.textContent),
    ).toEqual(["Taxes"]);

    // Escape clears the filter without leaving the ledger; empty query shows 4 rows again.
    fireEvent.keyDown(filter, { key: "Escape" });
    expect(filter.value).toBe("");
    expect(within(card()).getAllByTestId("collection-row")).toHaveLength(4);

    // Folding and reopening resets local filter and Show more state.
    await user.click(within(card()).getByTestId("sidebar-app-collections-more"));
    expect(within(card()).getAllByTestId("collection-row")).toHaveLength(7);
    await user.click(within(card()).getByTestId("sidebar-app-collections-toggle"));
    await user.click(within(card()).getByTestId("sidebar-app-collections-toggle"));
    expect(within(card()).getAllByTestId("collection-row")).toHaveLength(4);
  });

  it("attaches shared App Collections in share views, ignores mounted share Apps in owner workspaces, and places multi-table folders in the fallback strip", async () => {
    const user = userEvent.setup();
    const view = render(
      <Explorer
        {...groupedWorkspaceProps({
          collectionFolders: new Set(),
          shareView: { granterEmail: "owner@example.com" },
          apps: apps({
            state: {
              status: "ready",
              workspaceId: "workspace-1",
              apps: [
                siteApp(
                  "money",
                  "Shared Money",
                  { datasetPaths: ["currencies/dataset.json"], collectionPaths: [] },
                  { kind: "share", mountRoot: "shared-with-me/alice" },
                ),
              ],
            },
          }),
        })}
      />,
    );
    const card = screen.getByTestId("sidebar-app-card");
    expect(card.textContent).toContain("1 Collection");
    await user.click(within(card).getByTestId("sidebar-app-collections-toggle"));
    expect(
      within(card)
        .getAllByTestId("collection-row")
        .map((row) => row.querySelector(".truncate")?.textContent),
    ).toEqual(["Currencies"]);
    // Collections actions stays hidden in share views.
    expect(screen.queryByTestId("explorer-collections-actions")).toBeNull();

    // In an owner workspace, mounted share Apps don't claim local Collections; multi-table standalone folders land in CollectionsStrip.
    view.rerender(
      <Explorer
        {...groupedWorkspaceProps({
          collectionFolders: new Set(),
          shareView: null,
          apps: apps({
            state: {
              status: "ready",
              workspaceId: "workspace-1",
              apps: [
                siteApp(
                  "shared-with-me/alice/money",
                  "Shared Money",
                  { datasetPaths: ["currencies/dataset.json"], collectionPaths: [] },
                  { kind: "share", mountRoot: "shared-with-me/alice" },
                ),
              ],
            },
          }),
          dataCollections: [
            {
              datasetId: "d-cur",
              datasetPath: "currencies/dataset.json",
              tableId: TABLE,
              name: "Currencies",
            },
            {
              datasetId: "d-cur",
              datasetPath: "currencies/dataset.json",
              tableId: "00000000-0000-4000-8000-000000000009",
              name: "Rates",
            },
            {
              datasetId: "d-wait",
              datasetPath: "waitlist/dataset.json",
              tableId: TABLE,
              name: "drive-waitlist",
            },
          ],
        })}
      />,
    );
    expect(bandLabels()).toEqual(["Currencies", "Rates"]);
    expect(treeRow("waitlist").getAttribute("aria-label")).toBe("waitlist");
  });

  it("sets and shows icons for standalone Files and App-card Collections via mouse and keyboard menus", async () => {
    const user = userEvent.setup();
    const datasetId = "11111111-1111-4111-8111-111111111111";
    const contactsId = "22222222-2222-4222-8222-222222222222";
    const dealsId = "33333333-3333-4333-8333-333333333333";
    bridge.readExplorerMenu.mockResolvedValue([
      RENAME,
      SET_ICON,
      { kind: "item", label: "Pin", id: "pin" },
      DELETE,
    ]);
    const onTogglePin = vi.fn();
    bridge.readWorkspaceText.mockImplementation(
      async ({ relativePath }: { relativePath: string }) => {
        if (relativePath === "tasks/collection.yaml") {
          return {
            text: "version: 1\nname: Tasks\nfields: {}\n",
            contentHash: "h1",
            truncated: false,
          };
        }
        return {
          text: JSON.stringify(
            { formatVersion: 1, datasetId, tableId: dealsId, icon: "🚀", views: [] },
            null,
            2,
          ),
          contentHash: "h2",
          truncated: false,
        };
      },
    );
    bridge.createWorkspaceFile.mockResolvedValue({
      path: `collection-views/${datasetId}/${dealsId}.json`,
    });
    bridge.writeWorkspaceText.mockResolvedValue({ status: "written" });

    render(
      <Explorer
        {...explorerProps({
          onTogglePin,
          files: [
            { path: "tasks/collection.yaml", kind: "file", icon: "✅" },
            file("crm/index.html"),
            file("crm/dataset.json"),
          ],
          folders: ["tasks", "crm"],
          collectionFolders: new Set(["tasks"]),
          appFolders: new Set(["crm"]),
          apps: apps({
            state: { status: "ready", workspaceId: "workspace-1", apps: [siteApp("crm", "CRM")] },
          }),
          dataCollections: [
            {
              datasetId,
              datasetPath: "crm/dataset.json",
              tableId: contactsId,
              name: "Contacts",
              icon: "👤",
            },
            { datasetId, datasetPath: "crm/dataset.json", tableId: dealsId, name: "Deals" },
          ],
        })}
      />,
    );

    // Open CRM's accordion card (closed by default).
    await user.click(within(section("Apps")).getByTestId("sidebar-app-collections-toggle"));

    const contacts = within(section("Apps")).getByRole("button", { name: /Contacts/ });
    const deals = within(section("Apps")).getByRole("button", { name: "Deals" });
    expect(treeRow("tasks").textContent).toContain("✅");
    expect(contacts.textContent).toContain("👤");

    fireEvent.contextMenu(treeRow("tasks"));
    await user.click(await screen.findByRole("menuitem", { name: "Set icon…" }));
    await user.click(
      within(screen.getByTestId("page-icon-picker")).getByRole("button", { name: "Use 🌱" }),
    );
    await waitFor(() =>
      expect(bridge.writeWorkspaceText).toHaveBeenCalledWith(
        expect.objectContaining({
          relativePath: "tasks/collection.yaml",
          text: expect.stringContaining("icon: 🌱"),
        }),
      ),
    );

    // Deals shares its folder with the App and with Contacts, so its menu
    // targets its own table (both by mouse and keyboard ContextMenu).
    fireEvent.contextMenu(deals);
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: "crm", kind: "folder", object: "data-collection" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Set icon…" }));
    await user.click(
      within(screen.getByTestId("page-icon-picker")).getByRole("button", { name: "Use 🚀" }),
    );
    await waitFor(() =>
      expect(bridge.createWorkspaceFile).toHaveBeenCalledWith(
        expect.objectContaining({
          relativePath: `collection-views/${datasetId}/${dealsId}.json`,
        }),
      ),
    );

    // Pinning an App-card data Collection via keyboard menu pins its table tab.
    deals.focus();
    fireEvent.keyDown(deals, { key: "ContextMenu" });
    await user.click(await screen.findByRole("menuitem", { name: "Pin" }));
    expect(onTogglePin).toHaveBeenCalledWith(
      transactionalCollectionTabPath("crm/dataset.json", dealsId),
    );
  });

  it("keeps an App card visible while collapsed when its Collection is active, and keeps all workspace folders plain in Files", async () => {
    const user = userEvent.setup();
    const activeSet = transactionalCollectionTabPath("sets/dataset.json", TABLE);
    render(<Explorer {...groupedWorkspaceProps(activeTab(activeSet))} />);

    await user.click(within(section("Apps")).getByRole("button", { name: "Apps" }));
    expect(
      within(section("Apps"))
        .getAllByTestId("sidebar-app-row")
        .map((row) => row.dataset.appRoot),
    ).toEqual(["workouts"]);
    expect(within(section("Apps")).getByRole("button", { name: "Sets" })).toBeTruthy();

    expect(treeRow("workouts").getAttribute("aria-label")).toBe("workouts");
    expect(treeRow("sets").getAttribute("aria-label")).toBe("sets");
    expect(treeRow("waitlist").getAttribute("aria-label")).toBe("waitlist");
    expect(within(treeRow("workouts")).queryByTestId("tree-row-source")).toBeNull();
    expect(within(treeRow("notes.md")).queryByTestId("tree-row-source")).toBeNull();
  });

  it("ignores file drops onto Pinned, Apps, Collections, or the Files header instead of moving to root", async () => {
    const user = userEvent.setup();
    const onBeginChanges = vi.fn(async () => ({ settle: async () => undefined, release: vi.fn() }));
    render(
      <Explorer
        {...explorerProps({
          files: [
            file("notes.md"),
            file("Plans/Spring.md"),
            file("trip/index.html"),
            file("trip/dataset.json"),
          ],
          folders: ["Plans", "trip"],
          expandedFolders: ["Plans"],
          pinned: ["notes.md"],
          appFolders: new Set(["trip"]),
          apps: apps(),
          dataCollections: [
            {
              datasetId: "d-trip",
              datasetPath: "trip/dataset.json",
              tableId: TABLE,
              name: "Stops",
            },
            {
              datasetId: "d-g",
              datasetPath: "guests/dataset.json",
              tableId: TABLE,
              name: "Guests",
            },
          ],
          onBeginChanges,
        })}
      />,
    );

    // Expand Trip's card so Stops is mounted as a drop target too.
    await user.click(within(section("Apps")).getByTestId("sidebar-app-collections-toggle"));

    const source = treeRow("Plans/Spring.md");
    const targets = [
      screen.getByTestId("sidebar-pinned-row"),
      screen.getByTestId("sidebar-app-row"),
      within(section("Apps")).getByRole("button", { name: "Stops" }),
      within(section("Collections")).getByRole("button", { name: "Guests" }),
      screen.getByTestId("explorer-files-header"),
    ];
    for (const target of targets) {
      const dataTransfer = {
        effectAllowed: "move",
        dropEffect: "none",
        types: [],
        files: [],
        setData: vi.fn(),
      };
      fireEvent.dragStart(source, { dataTransfer });
      fireEvent.dragOver(target, { dataTransfer });
      fireEvent.drop(target, { dataTransfer });
      fireEvent.dragEnd(source);
    }

    expect(onBeginChanges).not.toHaveBeenCalled();
  });

  it("shows custom emoji icon and summary on sidebar App cards with compact Collection count beside the toggle", async () => {
    const user = userEvent.setup();
    const money = {
      ...siteApp("money", "Money", {
        datasetPaths: ["currencies/dataset.json", "accounts/dataset.json"],
        collectionPaths: [],
      }),
      icon: "🧾",
      summary: "Track monthly cashflow and shared expenses",
    };
    const empty = siteApp("empty-app", "Empty app");
    const props = groupedWorkspaceProps({
      apps: apps({
        pinnedApps: ["money"],
        state: {
          status: "ready",
          workspaceId: "workspace-1",
          apps: [money, empty],
        },
      }),
    });
    render(<Explorer {...props} />);

    const card = (root: string) =>
      screen.getAllByTestId("sidebar-app-card").find((el) => el.dataset.appRoot === root)!;

    // Pinned app with custom icon + summary replaces "2 Collections" subtitle and keeps count on the chevron button.
    const moneyCard = card("money");
    expect(within(moneyCard).getByTestId("sidebar-app-tile").textContent).toBe("🧾");
    expect(moneyCard.textContent).toContain("Track monthly cashflow and shared expenses");
    expect(moneyCard.textContent).not.toContain("2 Collections");
    expect(within(moneyCard).getByTestId("sidebar-app-row").title).toBe(
      "money\nTrack monthly cashflow and shared expenses",
    );
    expect(within(moneyCard).getByTestId("sidebar-app-collection-count").textContent).toBe("2");

    // Accordion ledger still opens and shows the 2 owned Collections.
    await user.click(within(moneyCard).getByTestId("sidebar-app-collections-toggle"));
    expect(within(moneyCard).getAllByTestId("collection-row")).toHaveLength(2);

    // Fallback app without icon or summary keeps hue initial tile and "App" subtitle.
    const emptyCard = card("empty-app");
    expect(within(emptyCard).getByTestId("sidebar-app-tile").textContent).toBe("E");
    expect(emptyCard.textContent).toContain("App");
    expect(within(emptyCard).queryByTestId("sidebar-app-collection-count")).toBeNull();
  });
});
