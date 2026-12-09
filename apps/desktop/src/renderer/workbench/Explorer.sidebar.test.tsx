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

function band(name: string): HTMLElement {
  return within(section("Collections")).getByRole("button", { name });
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

  it("hides App, Collection, and Chat Group backing folders by default and reveals them on toggle", () => {
    const props = explorerProps({
      folders: ["trip", "tasks", "guests", "trip-logistics", "Plans"],
      chatFolders: new Set(["trip-logistics"]),
    });
    render(<Explorer {...props} />);

    // Backing folders are hidden in Files by default; plain folders and pages stay visible.
    expect(screen.queryByRole("treeitem", { name: "trip" })).toBeNull();
    expect(screen.queryByRole("treeitem", { name: "tasks" })).toBeNull();
    expect(screen.queryByRole("treeitem", { name: "guests" })).toBeNull();
    expect(screen.queryByRole("treeitem", { name: "trip-logistics" })).toBeNull();
    expect(treeRow("Plans")).toBeTruthy();
    expect(treeRow("notes.md")).toBeTruthy();

    // Toggling Show all folders reveals them and keeps object-folder clicks working.
    fireEvent.click(screen.getByTestId("sidebar-toggle-backing-folders"));
    fireEvent.click(treeRow("trip"));
    expect(props.onOpenFile).toHaveBeenCalledWith(siteTabPath("trip"));
    fireEvent.click(treeRow("tasks"));
    expect(props.onOpenCollection).toHaveBeenCalledWith("tasks");
    fireEvent.click(treeRow("guests"));
    expect(props.onOpenDataCollection).toHaveBeenCalledWith("guests/dataset.json", TABLE);
    fireEvent.click(treeRow("Plans"));
    expect(props.onToggleFolder).toHaveBeenCalledWith("Plans");
    expect(props.onToggleFolder).toHaveBeenCalledTimes(1);
    expect(treeRow("trip-logistics")).toBeTruthy();
  });

  it("leads an App folder's menu with Show source and Open beside", async () => {
    const user = userEvent.setup();
    const onOpenBeside = vi.fn();
    const props = explorerProps({ onOpenBeside });
    render(<Explorer {...props} />);

    await user.click(screen.getByTestId("sidebar-toggle-backing-folders"));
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

  it("uses main's authoritative menu without leaking tree multiselection, and auto-reveals hidden folders on Show source", async () => {
    const user = userEvent.setup();
    const props = explorerProps();
    render(<Explorer {...props} />);

    // Select two items in the tree (after showing backing folders), including "trip".
    await user.click(screen.getByTestId("sidebar-toggle-backing-folders"));
    fireEvent.click(treeRow("notes.md"));
    fireEvent.click(treeRow("trip"), { ctrlKey: true });
    // Hide backing folders again so Show source must auto-reveal the app folder.
    await user.click(screen.getByTestId("sidebar-toggle-backing-folders"));
    expect(screen.queryByRole("treeitem", { name: "trip" })).toBeNull();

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

  it("prunes hidden backing folders from selection so bulk Delete and drag never act on hidden rows", async () => {
    const user = userEvent.setup();
    render(<Explorer {...explorerProps()} />);

    // Show backing folders, select both the app folder "trip" and "notes.md", then hide backing folders.
    await user.click(screen.getByTestId("sidebar-toggle-backing-folders"));
    fireEvent.click(treeRow("notes.md"));
    fireEvent.click(treeRow("trip"), { ctrlKey: true });
    expect(screen.getByText("2 selected")).toBeTruthy();

    await user.click(screen.getByTestId("sidebar-toggle-backing-folders"));
    expect(screen.queryByRole("treeitem", { name: "trip" })).toBeNull();
    expect(screen.queryByText("2 selected")).toBeNull();

    // Dragging "notes.md" carries only "notes.md", never the hidden "trip" folder.
    const transferred: Record<string, string> = {};
    fireEvent.dragStart(treeRow("notes.md"), {
      dataTransfer: {
        effectAllowed: "",
        setData: (type: string, value: string) => {
          transferred[type] = value;
        },
      },
    });
    expect(transferred["text/plain"]).toBe("notes.md");

    // Right-clicking "notes.md" -> Delete deletes only "notes.md", never hidden "trip".
    fireEvent.contextMenu(treeRow("notes.md"));
    await waitFor(() => expect(bridge.readExplorerMenu).toHaveBeenCalledOnce());
    expect(bridge.readExplorerMenu.mock.calls[0]![0]).not.toHaveProperty("count");
    await user.click(await screen.findByTestId("explorer-menu-item-delete"));
    await waitFor(() => expect(bridge.deleteWorkspacePath).toHaveBeenCalledOnce());
    expect(bridge.deleteWorkspacePath).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "workspace-1", relativePath: "notes.md" }),
    );
  });

  it("closes an already-open bulk Files menu when app discovery hides one of its targets", async () => {
    const initial = explorerProps({ appFolders: new Set() });
    const view = render(<Explorer {...initial} />);

    // Before app discovery classifies "trip", select both "notes.md" and "trip" and open the bulk menu.
    fireEvent.click(treeRow("notes.md"));
    fireEvent.click(treeRow("trip"), { ctrlKey: true });
    fireEvent.contextMenu(treeRow("notes.md"));
    await screen.findByTestId("explorer-menu-item-delete");

    // App discovery classifies "trip" as a backing folder -> tree hides "trip" and closes the stale menu.
    view.rerender(<Explorer {...initial} appFolders={new Set(["trip"])} />);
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

  it("lists Collections and opens each kind", async () => {
    const user = userEvent.setup();
    const props = explorerProps();
    render(<Explorer {...props} />);

    expect(bandLabels()).toEqual(["Guests", "tasks"]);
    await user.click(band("Guests"));
    expect(props.onOpenDataCollection).toHaveBeenCalledWith("guests/dataset.json", TABLE);
    await user.click(band("tasks"));
    expect(props.onOpenCollection).toHaveBeenCalledWith("tasks");
  });

  it("caps Collections at 5 rows and counts loaded Collections with a + while more can load", () => {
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
    expect(screen.getByLabelText("24 or more Collections").textContent).toBe("24+");
    expect(screen.getAllByTestId("collection-row")).toHaveLength(5);
    expect(screen.getByTestId("sidebar-collections-more").textContent).toBe("Show 19 more");
    fireEvent.click(screen.getByTestId("sidebar-collections-more"));
    expect(screen.getAllByTestId("collection-row")).toHaveLength(24);
    expect(screen.getByTestId("collections-more").textContent).toBe("Show more Collections");
    view.rerender(
      <Explorer {...explorerProps({ dataCollections: loaded, collectionFolders: new Set() })} />,
    );
    expect(screen.getByLabelText("24 Collections").textContent).toBe("24");
    expect(screen.queryByTestId("collections-more")).toBeNull();
  });

  it("loads a row's view on pointer enter and keyboard focus", () => {
    const onRowPointed = vi.fn();
    render(<Explorer {...explorerProps({ onRowPointed })} />);

    fireEvent.pointerEnter(band("Guests"));
    expect(onRowPointed).toHaveBeenLastCalledWith(
      transactionalCollectionTabPath("guests/dataset.json", TABLE),
      false,
    );
    fireEvent.focus(band("tasks"));
    expect(onRowPointed).toHaveBeenLastCalledWith(collectionTabPath("tasks"), false);
    fireEvent.pointerEnter(treeRow("notes.md"));
    expect(onRowPointed).toHaveBeenLastCalledWith("notes.md", false);
  });

  it("opens no menu from a section's header", () => {
    render(<Explorer {...explorerProps()} />);

    fireEvent.contextMenu(screen.getByTestId("explorer-collections-toggle"));
    fireEvent.contextMenu(screen.getByTestId("explorer-collections-toggle").querySelector("svg")!);
    fireEvent.contextMenu(screen.getByTestId("explorer-files-header"));
    const newPage = within(section("Files")).getByRole("button", { name: "New page" });
    newPage.focus();
    fireEvent.keyDown(newPage, { key: "ContextMenu" });
    fireEvent.keyDown(newPage, { key: "F10", shiftKey: true });
    expect(bridge.readExplorerMenu).not.toHaveBeenCalled();
  });

  it("asks main for the object's menu from a Collection row", async () => {
    render(<Explorer {...explorerProps({ pinned: ["tasks"] })} />);

    fireEvent.contextMenu(band("Guests"));
    await screen.findByRole("menu", { name: "guests" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "guests",
      kind: "folder",
      surface: "home-object",
      pinned: false,
      object: "data-collection",
    });

    const tasks = band("tasks");
    tasks.focus();
    fireEvent.keyDown(tasks, { key: "ContextMenu" });
    await screen.findByRole("menu", { name: "tasks" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "tasks",
      kind: "folder",
      surface: "home-object",
      pinned: true,
      object: "collection",
    });
  });
});

describe("Collections grouped by App", () => {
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
      onCollectionsGroupByChange: vi.fn(),
      ...overrides,
    });

  it("toggles Group by app from the Collections actions menu and hides it in share views", async () => {
    const onCollectionsGroupByChange = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <Explorer
        {...groupedWorkspaceProps({ collectionsGroupBy: "none", onCollectionsGroupByChange })}
      />,
    );
    expect(bandLabels()).toEqual(["Currencies", "Accounts", "Sets", "drive-waitlist", "notes"]);

    await user.click(
      within(section("Collections")).getByRole("button", { name: "Collections actions" }),
    );
    const toggle = screen.getByTestId("collections-group-by-app");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await user.click(toggle);
    expect(onCollectionsGroupByChange).toHaveBeenCalledWith("app");

    view.rerender(
      <Explorer
        {...groupedWorkspaceProps({ collectionsGroupBy: "app", onCollectionsGroupByChange })}
      />,
    );
    await user.click(
      within(section("Collections")).getByRole("button", { name: "Collections actions" }),
    );
    expect(screen.getByTestId("collections-group-by-app").getAttribute("aria-checked")).toBe(
      "true",
    );
    await user.click(screen.getByTestId("collections-group-by-app"));
    expect(onCollectionsGroupByChange).toHaveBeenCalledWith("none");

    view.rerender(
      <Explorer
        {...groupedWorkspaceProps({
          collectionsGroupBy: "app",
          onCollectionsGroupByChange,
          shareView: { granterEmail: "owner@example.com" },
        })}
      />,
    );
    expect(bandLabels()).toEqual(["Currencies", "Accounts", "Sets", "drive-waitlist", "notes"]);
    expect(
      within(section("Collections")).queryByRole("button", { name: "Collections actions" }),
    ).toBeNull();
  });

  it("attaches app-owned Collections to App cards, keeps standalone Collections separate, and collapses trays when 3+ Apps own data", async () => {
    const user = userEvent.setup();
    const props = groupedWorkspaceProps();
    render(<Explorer {...props} />);

    // 3 workspace Apps own Collections, so their trays start collapsed; Empty app has no toggle.
    const appCard = (root: string) =>
      screen.getAllByTestId("sidebar-app-card").find((card) => card.dataset.appRoot === root)!;
    expect(
      within(appCard("dashboard")).getByTestId("sidebar-app-collections-toggle").textContent,
    ).toBe("1");
    expect(within(appCard("money")).getByTestId("sidebar-app-collections-toggle").textContent).toBe(
      "2",
    );
    expect(
      within(appCard("workouts")).getByTestId("sidebar-app-collections-toggle").textContent,
    ).toBe("2");
    expect(within(appCard("empty-app")).queryByTestId("sidebar-app-collections-toggle")).toBeNull();

    // Only standalone drive-waitlist sits under Collections, with no Other header.
    expect(screen.getByLabelText("1 Collection").textContent).toBe("1");
    expect(bandLabels()).toEqual(["drive-waitlist"]);
    expect(within(section("Collections")).queryByRole("button", { name: "Other" })).toBeNull();
    expect(within(section("Collections")).queryByRole("button", { name: "Empty app" })).toBeNull();

    // Expanding trays reveals each App's Collections; shared Accounts shows on both Dashboard and Money.
    await user.click(within(appCard("dashboard")).getByTestId("sidebar-app-collections-toggle"));
    await user.click(within(appCard("money")).getByTestId("sidebar-app-collections-toggle"));
    await user.click(within(appCard("workouts")).getByTestId("sidebar-app-collections-toggle"));
    expect(
      within(appCard("dashboard"))
        .getAllByTestId("collection-row")
        .map((row) => row.querySelector(".truncate")?.textContent),
    ).toEqual(["Accounts"]);
    expect(
      within(appCard("money"))
        .getAllByTestId("collection-row")
        .map((row) => row.querySelector(".truncate")?.textContent),
    ).toEqual(["Currencies", "Accounts"]);
    expect(
      within(appCard("workouts"))
        .getAllByTestId("collection-row")
        .map((row) => row.querySelector(".truncate")?.textContent),
    ).toEqual(["Sets", "notes"]);

    await user.click(within(appCard("money")).getByRole("button", { name: "Currencies" }));
    expect(props.onOpenDataCollection).toHaveBeenCalledWith("currencies/dataset.json", TABLE);
    await user.click(within(appCard("workouts")).getByRole("button", { name: "notes" }));
    expect(props.onOpenCollection).toHaveBeenCalledWith("workouts/notes");
  });

  it("auto-expands trays for <=2 owning Apps or an active Collection, toggles on click, and resets on workspace switch", async () => {
    const user = userEvent.setup();
    const open = transactionalCollectionTabPath("currencies/dataset.json", TABLE);
    const props = groupedWorkspaceProps(activeTab(open));
    const view = render(<Explorer {...props} />);
    const appCard = (root: string) =>
      screen.getAllByTestId("sidebar-app-card").find((card) => card.dataset.appRoot === root)!;

    // With 3 owning Apps, only Money opens automatically because Currencies is active.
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

    // Clicking the toggle overrides auto-open and collapses the tray.
    await user.click(moneyToggle);
    expect(moneyToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(appCard("money")).queryByRole("button", { name: "Currencies" })).toBeNull();

    // Switching workspaces resets local tray overrides.
    view.rerender(<Explorer {...props} workspaceId="workspace-2" />);
    expect(
      within(appCard("money"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("true");

    // With <=2 owning Apps, trays start open automatically even when inactive.
    view.rerender(
      <Explorer
        {...groupedWorkspaceProps({
          workspaceId: "workspace-3",
          apps: apps({
            state: {
              status: "ready",
              workspaceId: "workspace-3",
              apps: [
                siteApp("dashboard", "Dashboard", {
                  datasetPaths: ["accounts/dataset.json"],
                  collectionPaths: [],
                }),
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
      within(appCard("dashboard"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      within(appCard("money"))
        .getByTestId("sidebar-app-collections-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("falls back to flat when no workspace App matches, ignores mounted share Apps, and holds while Apps load", () => {
    const view = render(
      <Explorer {...groupedWorkspaceProps({ apps: apps({ state: { status: "loading" } }) })} />,
    );
    expect(screen.getByLabelText("5 Collections").textContent).toBe("5");
    expect(bandLabels()).toEqual([]);

    view.rerender(
      <Explorer
        {...groupedWorkspaceProps({
          collectionFolders: new Set(),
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
        })}
      />,
    );
    expect(bandLabels()).toEqual(["Currencies", "Accounts", "Sets", "drive-waitlist"]);
    expect(within(section("Collections")).queryByRole("button", { name: "Other" })).toBeNull();
  });

  it("sets and shows icons for standalone and App-tray Collections via mouse and keyboard menus", async () => {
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

    const contacts = within(section("Apps")).getByRole("button", { name: /Contacts/ });
    const deals = within(section("Apps")).getByRole("button", { name: "Deals" });
    expect(band("tasks").textContent).toContain("✅");
    expect(contacts.textContent).toContain("👤");

    fireEvent.contextMenu(band("tasks"));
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

    // Pinning an App-tray data Collection via keyboard menu pins its table tab.
    deals.focus();
    fireEvent.keyDown(deals, { key: "ContextMenu" });
    await user.click(await screen.findByRole("menuitem", { name: "Pin" }));
    expect(onTogglePin).toHaveBeenCalledWith(
      transactionalCollectionTabPath("crm/dataset.json", dealsId),
    );
  });

  it("keeps an App card visible while collapsed when its Collection is active, and marks revealed backing folders as source", async () => {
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

    // Revealing backing folders tags App and Collection folders with a quiet source pill.
    await user.click(screen.getByTestId("sidebar-toggle-backing-folders"));
    const workoutsFolder = treeRow("workouts");
    expect(workoutsFolder.getAttribute("aria-label")).toBe("workouts");
    expect(within(workoutsFolder).getByTestId("tree-row-source").textContent).toBe("source");
    expect(within(treeRow("notes.md")).queryByTestId("tree-row-source")).toBeNull();
  });

  it("does not dim or tag App folders as source when Apps failed to load and Show all folders is off", () => {
    render(
      <Explorer
        {...explorerProps({
          apps: apps({ state: { status: "failed", workspaceId: "workspace-1" } }),
        })}
      />,
    );
    expect(within(treeRow("trip")).queryByTestId("tree-row-source")).toBeNull();
  });

  it("ignores file drops onto Pinned, Apps, Collections, or the Files header instead of moving to root", () => {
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
});
