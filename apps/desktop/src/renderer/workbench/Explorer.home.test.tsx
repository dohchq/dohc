// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ExplorerMenuEntry,
  SitePackageInfo,
  WorkspaceFileEntry,
} from "../../ipc/bridgeContract";
import type { ExplorerApps } from "./AppsSection";
import { Explorer, type ExplorerProps } from "./Explorer";
import { FILES_SHOWN } from "./explorerHomeModel";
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
    reveal: false,
    onRevealed: vi.fn(),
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
    mode: "home",
    onModeChange: vi.fn(),
    listed: true,
    files: [
      file("notes.md"),
      file("Plans/Spring.md"),
      file("Plans/Old/Winter.md"),
      file("trip/index.html"),
      file("trip/readme.md"),
      file("guests/dataset.json"),
      file("guests/notes.md"),
      file("tasks/one.md"),
      file("budget.csv"),
      file("photos/tram.png"),
      file("plans/board.excalidraw"),
    ],
    folders: ["Plans", "Plans/Old", "trip", "guests", "tasks", "photos", "empty"],
    listingRequest: 0,
    editorGroups: [{ id: "group-1", tabs: [{ path: "notes.md" }], activeTab: "notes.md", size: 1 }],
    activeEditorGroup: "group-1",
    dirtyPaths: new Set(),
    shareView: null,
    recoveryPaths: new Set(),
    expandedFolders: [],
    pinned: [],
    openEditorsHeight: 180,
    onOpenEditorsHeightChange: vi.fn(),
    newFolderRequest: null,
    onNewPage: vi.fn(),
    onOpenFile: vi.fn(),
    onActivateTab: vi.fn(),
    onCloseTab: vi.fn(),
    onCloseAllTabs: vi.fn(),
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

function section(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

it.each([
  { offered: true, visible: true },
  { offered: false, visible: false },
  { offered: true, visible: false, folders: ["Workshop-Island"] },
  { offered: true, visible: false, files: [file("WORKSHOP-ISLAND")] },
  { offered: true, visible: false, shareView: {} as NonNullable<ExplorerProps["shareView"]> },
])(
  "offers Add Workshop Island only in an eligible workspace with a free name (%#)",
  async ({ offered, visible, ...overrides }) => {
    const user = userEvent.setup();
    const add = vi.fn();
    render(
      <Explorer
        {...explorerProps({
          ...overrides,
          apps: apps({ onAddWorkshopIsland: offered ? add : undefined }),
        })}
      />,
    );
    const actions = screen.queryByRole("button", { name: "Apps actions" });
    if (!visible) {
      expect(actions).toBeNull();
      return;
    }
    await user.click(actions!);
    await user.click(screen.getByRole("menuitem", { name: "Add Workshop Island" }));
    expect(add).toHaveBeenCalledOnce();
  },
);

function rowLabels(name: string): string[] {
  return [...section(name).querySelectorAll<HTMLElement>("[data-home-key]")]
    .filter(
      (element) =>
        element.dataset.testid !== undefined &&
        !element.dataset.homeKey!.startsWith("section:") &&
        !element.dataset.homeKey!.endsWith(":more"),
    )
    .map((element) => element.querySelector(".truncate")?.textContent ?? element.textContent ?? "");
}

const PAGE_PATHS = Array.from(
  { length: 500 },
  (_, index) => `file-${String(index).padStart(4, "0")}.md`,
);

function largeHome(): Partial<ExplorerProps> {
  return {
    files: PAGE_PATHS.map(file),
    folders: [],
    apps: undefined,
    dataCollections: [],
    collectionFolders: new Set(),
    editorGroups: [
      {
        id: "group-1",
        tabs: PAGE_PATHS.slice(0, 40).map((path) => ({ path })),
        activeTab: PAGE_PATHS[0]!,
        size: 1,
      },
    ],
  };
}

function mounted(path: string): boolean {
  return document.querySelector(`[data-home-key="pages:${path}"]`) !== null;
}

function rect(top: number, height: number) {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 280,
    bottom: top + height,
    width: 280,
    height,
    toJSON: () => ({}),
  };
}

// Renders Home in a 280 px scroller, 100 rows into Pages less `offset`: how
// far Open editors pushes Pages down.
function scrolledHome(props: ExplorerProps, offset: () => number) {
  const view = render(<Explorer {...props} />);
  const scroller = screen.getByTestId("file-tree");
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 280 });
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0, 280));
  vi.spyOn(section("Pages").querySelector("ul")!, "getBoundingClientRect").mockImplementation(() =>
    rect(-2_800 + offset(), 14_000),
  );
  fireEvent.scroll(scroller);
  return view;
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
  createWorkspaceFile: vi.fn(),
  readWorkspaceText: vi.fn(),
  writeWorkspaceText: vi.fn(),
};

beforeEach(() => {
  vi.stubGlobal("dohcDesktop", bridge);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Explorer Files", () => {
  it("shows nothing below the Files header before the first listing", () => {
    render(
      <Explorer {...explorerProps({ mode: "files", listed: false, files: [], folders: [] })} />,
    );

    expect(screen.queryByText("No files yet.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create your first file" })).toBeNull();
    expect(screen.queryByRole("tree")).toBeNull();
  });

  it('shows "No files yet." after an empty listing', () => {
    render(
      <Explorer {...explorerProps({ mode: "files", files: [], folders: [], editorGroups: [] })} />,
    );

    for (const line of [
      within(section("Files")).getByText("No files yet."),
      screen.getByText("No files open."),
    ]) {
      expect(line.className).toContain("text-muted");
      expect(line.className).not.toContain("text-subtle");
    }
    expect(screen.queryByRole("button", { name: "Create your first file" })).toBeNull();
    expect(screen.queryByRole("tree")).toBeNull();
  });

  it("shows the tree after a listing with a file", () => {
    render(
      <Explorer {...explorerProps({ mode: "files", files: [file("notes.md")], folders: [] })} />,
    );

    expect(within(screen.getByRole("tree")).getByRole("treeitem", { name: "notes" })).toBeTruthy();
    expect(screen.queryByText("No files yet.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create your first file" })).toBeNull();
  });

  it('swaps "No files yet." for the new folder row in an empty workspace', async () => {
    const user = userEvent.setup();
    render(<Explorer {...explorerProps({ mode: "files", files: [], folders: [] })} />);

    await user.click(within(section("Files")).getByRole("button", { name: "New folder" }));

    expect((await screen.findByTestId("tree-edit-input")).getAttribute("aria-label")).toBe(
      "New folder name",
    );
    expect(screen.queryByText("No files yet.")).toBeNull();
  });
});

describe("Explorer Home", () => {
  it("orders its sections Open editors, Apps, Pinned, Collections, Sketches, Pages, Other files", () => {
    render(<Explorer {...explorerProps({ pinned: ["notes.md"] })} />);

    const sections = [...screen.getByTestId("file-tree").querySelectorAll("section")];
    expect(sections.map((element) => element.getAttribute("aria-label"))).toEqual([
      "Open editors",
      "Apps",
      "Pinned",
      "Collections",
      "Sketches",
      "Pages",
      "Other files",
    ]);
    expect(screen.getByTestId("file-tree").getAttribute("aria-label")).toBe("Home");
  });

  it("shows Files' Open editors, and Tab moves on from it into Home's list", async () => {
    const onActivateTab = vi.fn();
    const onCloseTab = vi.fn();
    const user = userEvent.setup();
    render(
      <Explorer
        {...explorerProps({
          onActivateTab,
          onCloseTab,
          editorGroups: [
            {
              id: "group-1",
              tabs: [{ path: "notes.md" }, { path: "budget.csv" }],
              activeTab: "notes.md",
              size: 1,
            },
          ],
        })}
      />,
    );

    const openEditors = section("Open editors");
    expect(
      within(openEditors)
        .getAllByTestId("open-editor-row")
        .map((row) => row.dataset.path),
    ).toEqual(["notes.md", "budget.csv"]);
    expect(within(openEditors).getByRole("button", { name: "notes" }).title).toBe("notes.md");
    expect(within(openEditors).getByRole("button", { name: "Close notes" })).toBeTruthy();
    expect(
      within(openEditors).getByRole("separator", { name: "Resize open editors" }),
    ).toBeTruthy();
    await user.click(within(openEditors).getByRole("button", { name: "budget.csv" }));
    expect(onActivateTab).toHaveBeenCalledWith("group-1", "budget.csv");
    const close = within(openEditors).getByRole("button", { name: "Close budget.csv" });
    await user.click(close);
    expect(onCloseTab).toHaveBeenCalledWith("group-1", "budget.csv");

    close.focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId("explorer-apps-toggle"));
  });

  it("leaves Files to Open editors and the folder tree", () => {
    render(<Explorer {...explorerProps({ mode: "files", pinned: ["notes.md"] })} />);

    const sections = [...screen.getByTestId("file-tree").querySelectorAll(":scope > section")];
    expect(sections.map((element) => element.getAttribute("aria-label"))).toEqual([
      "Open editors",
      "Files",
    ]);
    expect(screen.queryByTestId("explorer-home")).toBeNull();
    expect(within(section("Open editors")).getByRole("button", { name: "notes" })).toBeTruthy();
  });

  it("draws no Pinned section with nothing in it, and always draws Open editors and Pages with its +", async () => {
    const onNewPage = vi.fn();
    const user = userEvent.setup();
    render(
      <Explorer
        {...explorerProps({
          files: [],
          folders: [],
          apps: undefined,
          dataCollections: [],
          collectionFolders: new Set(),
          onNewPage,
          editorGroups: [{ id: "group-1", tabs: [], activeTab: null, size: 1 }],
        })}
      />,
    );

    const empty = within(section("Open editors")).getByText("No files open.");
    expect(screen.getByTestId("open-editors-toggle").getAttribute("aria-describedby")).toBe(
      empty.id,
    );
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Apps" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Sketches" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Other files" })).toBeNull();
    expect(rowLabels("Pages")).toEqual([]);
    await user.click(within(section("Pages")).getByRole("button", { name: "New page" }));
    expect(onNewPage).toHaveBeenCalledWith("");
  });

  it("says when Pages, Collections or Apps has nothing, in a line the arrows pass over", async () => {
    const user = userEvent.setup();
    render(
      <Explorer
        {...explorerProps({
          files: [],
          folders: [],
          dataCollections: [],
          collectionFolders: new Set(),
          appFolders: new Set(),
          apps: apps({ state: { status: "ready", workspaceId: "workspace-1", apps: [] } }),
          onIncludeArchivedCollections: vi.fn(),
        })}
      />,
    );

    const lines = {
      pages: "No pages yet.",
      collections: "No Collections yet.",
      apps: "No apps yet.",
    };
    for (const [id, words] of Object.entries(lines)) {
      const line = screen.getByTestId(`explorer-${id}-empty`);
      expect(line.textContent).toBe(words);
      // The header's toggle reads the line, since focus never lands on it.
      expect(screen.getByTestId(`explorer-${id}-toggle`).getAttribute("aria-describedby")).toBe(
        line.id,
      );
    }
    expect(screen.queryByTestId("sites-count")).toBeNull();

    screen.getByTestId("explorer-apps-toggle").focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByTestId("explorer-collections-toggle"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByTestId("explorer-pages-toggle"));
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(screen.getByTestId("explorer-apps-toggle"));

    await user.keyboard("{ArrowLeft}");
    expect(screen.queryByTestId("explorer-apps-empty")).toBeNull();
    expect(screen.getByTestId("explorer-apps-toggle").hasAttribute("aria-describedby")).toBe(false);
  });

  it("offers New app in place of an empty Apps line, and from its header", async () => {
    const user = userEvent.setup();
    const onNewApp = vi.fn();
    render(
      <Explorer
        {...explorerProps({
          apps: apps({
            state: { status: "ready", workspaceId: "workspace-1", apps: [] },
            onNewApp,
          }),
        })}
      />,
    );

    expect(screen.queryByTestId("explorer-apps-empty")).toBeNull();
    await user.click(screen.getByTestId("explorer-apps-new"));
    await user.click(screen.getByTestId("explorer-apps-add"));
    expect(onNewApp).toHaveBeenCalledTimes(2);
  });

  it("holds Apps' place while its first read runs, and says nothing yet", () => {
    render(<Explorer {...explorerProps({ apps: apps({ state: { status: "loading" } }) })} />);

    expect(section("Apps")).toBeTruthy();
    expect(screen.queryByTestId("explorer-apps-empty")).toBeNull();
    expect(screen.queryByTestId("sites-row")).toBeNull();
  });

  it("shows an empty Apps section in a workspace of your own, and none in a share view", () => {
    const empty = apps({ state: { status: "ready", workspaceId: "workspace-1", apps: [] } });
    const view = render(<Explorer {...explorerProps({ apps: empty })} />);
    expect(screen.getByTestId("explorer-apps-empty")).toBeTruthy();

    view.rerender(
      <Explorer
        {...explorerProps({ apps: empty, shareView: { granterEmail: "sam@example.com" } })}
      />,
    );
    expect(screen.queryByRole("region", { name: "Apps" })).toBeNull();

    view.rerender(
      <Explorer {...explorerProps({ shareView: { granterEmail: "sam@example.com" } })} />,
    );
    expect(rowLabels("Apps")).toEqual(["Trip"]);

    view.rerender(
      <Explorer
        {...explorerProps({
          files: [file("trip/index.html")],
          folders: ["trip"],
          dataCollections: [],
          collectionFolders: new Set(),
          shareView: { granterEmail: "sam@example.com" },
        })}
      />,
    );
    expect(rowLabels("Apps")).toEqual(["Trip"]);
    expect(screen.queryByRole("region", { name: "Pages" })).toBeNull();
    expect(screen.queryByTestId("explorer-pages-empty")).toBeNull();
  });

  it("shows Pages with New page in a joined workspace at Edit, and no New page below it", async () => {
    const user = userEvent.setup();
    const onNewPage = vi.fn();
    const joined = { granterEmail: "sam@example.com" };
    const view = render(
      <Explorer
        {...explorerProps({
          files: [],
          folders: [],
          dataCollections: [],
          collectionFolders: new Set(),
          shareView: joined,
          creates: { pages: true, folders: false },
          onNewPage,
        })}
      />,
    );
    await user.click(within(section("Pages")).getByRole("button", { name: "New page" }));
    expect(onNewPage).toHaveBeenCalledWith("");

    view.rerender(
      <Explorer
        {...explorerProps({
          shareView: joined,
          creates: { pages: false, folders: false },
          onNewPage,
        })}
      />,
    );
    expect(rowLabels("Pages").length).toBeGreaterThan(0);
    expect(within(section("Pages")).queryByRole("button", { name: "New page" })).toBeNull();
  });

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
    expect(screen.queryByTestId("explorer-collections-empty")).toBeNull();
    expect(screen.queryByTestId("collections-failed")).toBeNull();
    expect(screen.getByTestId("explorer-collections-toggle").hasAttribute("aria-describedby")).toBe(
      false,
    );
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

    expect(screen.queryByTestId("explorer-collections-empty")).toBeNull();
    fireEvent.click(
      within(screen.getByTestId("collections-failed")).getByRole("button", { name: "Try again" }),
    );
    expect(onRetryCollections).toHaveBeenCalledOnce();
  });

  it("waits for the first listing before drawing any section", () => {
    render(<Explorer {...explorerProps({ listed: false })} />);

    expect(screen.queryByRole("region", { name: "Pages" })).toBeNull();
  });

  it("lists pages in their own folders, folders first, titled without .md", () => {
    render(<Explorer {...explorerProps({ expandedFolders: ["Plans"] })} />);

    // An app's files are its source, and a Collection's documents are its
    // records, so neither is a page. A folder with no page does not show.
    expect(rowLabels("Pages")).toEqual(["Plans", "Old", "Spring", "notes"]);
    const plans = within(section("Pages")).getByRole("button", { name: "Plans" });
    expect(plans.getAttribute("aria-expanded")).toBe("true");
  });

  it("opens a page, and folds a folder from its row and from the keyboard", async () => {
    const onOpenFile = vi.fn();
    const onToggleFolder = vi.fn();
    const onSetFolderExpanded = vi.fn();
    const user = userEvent.setup();
    render(
      <Explorer
        {...explorerProps({
          onOpenFile,
          onToggleFolder,
          onSetFolderExpanded,
          expandedFolders: ["Plans"],
        })}
      />,
    );

    await user.click(within(section("Pages")).getByRole("button", { name: "notes" }));
    expect(onOpenFile).toHaveBeenCalledWith("notes.md");
    const plans = within(section("Pages")).getByRole("button", { name: "Plans" });
    await user.click(plans);
    expect(onToggleFolder).toHaveBeenCalledWith("Plans");
    await user.keyboard("{ArrowLeft}");
    expect(onSetFolderExpanded).toHaveBeenCalledWith("Plans", false);
  });

  it("moves through every section as one list", async () => {
    const onOpenFile = vi.fn();
    const user = userEvent.setup();
    render(<Explorer {...explorerProps({ onOpenFile, pinned: ["budget.csv"] })} />);

    // Apps comes first, so its header holds Home's tab stop.
    const appsToggle = screen.getByTestId("explorer-apps-toggle");
    expect(appsToggle.tabIndex).toBe(0);
    appsToggle.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByTestId("sites-row"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByTestId("explorer-pinned-toggle"));
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter}");
    expect(onOpenFile).toHaveBeenLastCalledWith("budget.csv");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByTestId("explorer-collections-toggle"));
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByTestId("explorer-collections-toggle").getAttribute("aria-expanded")).toBe(
      "false",
    );
    await user.keyboard("{End}");
    expect((document.activeElement as HTMLElement).dataset.section).toBe("other");
  });

  it("lists Collections and opens each kind", async () => {
    const onOpenCollection = vi.fn();
    const onOpenDataCollection = vi.fn();
    const user = userEvent.setup();
    render(<Explorer {...explorerProps({ onOpenCollection, onOpenDataCollection })} />);

    expect(rowLabels("Collections")).toEqual(["Guests", "tasks"]);
    await user.click(within(section("Collections")).getByRole("button", { name: "Guests" }));
    expect(onOpenDataCollection).toHaveBeenCalledWith("guests/dataset.json", TABLE);
    await user.click(within(section("Collections")).getByRole("button", { name: "tasks" }));
    expect(onOpenCollection).toHaveBeenCalledWith("tasks");
  });

  it("selects the app whose tab is the focused tab and opens an app from its row", async () => {
    const onOpenFile = vi.fn();
    const user = userEvent.setup();
    const props = explorerProps({ onOpenFile });
    const view = render(<Explorer {...props} />);
    const row = screen.getByTestId("sites-row");
    expect(row.getAttribute("aria-current")).toBeNull();

    await user.click(row);
    expect(onOpenFile).toHaveBeenCalledWith(siteTabPath("trip"));

    const tab = siteTabPath("trip");
    view.rerender(
      <Explorer
        {...props}
        editorGroups={[{ id: "group-1", tabs: [{ path: tab }], activeTab: tab, size: 1 }]}
      />,
    );
    expect(screen.getByTestId("sites-row").getAttribute("aria-current")).toBe("page");
  });

  it("counts the Collections loaded so far with a + while more can load", () => {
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
    expect(screen.getByTestId("collections-more").textContent).toBe("Show more Collections");
    view.rerender(
      <Explorer {...explorerProps({ dataCollections: loaded, collectionFolders: new Set() })} />,
    );
    expect(screen.getByLabelText("24 Collections").textContent).toBe("24");
    expect(screen.queryByTestId("collections-more")).toBeNull();
  });

  it("lists other files by name with their folder, and sends the rest to Files", async () => {
    const onModeChange = vi.fn();
    const user = userEvent.setup();
    const view = render(<Explorer {...explorerProps({ onModeChange })} />);
    expect(rowLabels("Other files")).toEqual(["budget.csv", "tram.png"]);
    expect(
      within(section("Other files")).getByRole("button", { name: /^tram\.png/ }).textContent,
    ).toBe("tram.pngphotos");
    expect(screen.queryByTestId("other-files-show-all")).toBeNull();

    const many = Array.from({ length: FILES_SHOWN + 3 }, (_, index) =>
      file(`data/${String(index).padStart(2, "0")}.json`),
    );
    view.rerender(
      <Explorer {...explorerProps({ onModeChange, files: many, folders: ["data"] })} />,
    );
    expect(rowLabels("Other files")).toHaveLength(FILES_SHOWN);
    expect(screen.getByLabelText(`${FILES_SHOWN + 3} files`).textContent).toBe(
      String(FILES_SHOWN + 3),
    );
    await user.click(screen.getByTestId("other-files-show-all"));
    expect(onModeChange).toHaveBeenCalledWith("files");
  });

  it("lists Excalidraw files under Sketches, not Other files, and opens one from its row", async () => {
    const onModeChange = vi.fn();
    const onOpenFile = vi.fn();
    const user = userEvent.setup();
    const view = render(<Explorer {...explorerProps({ onModeChange, onOpenFile })} />);
    expect(rowLabels("Sketches")).toEqual(["board.excalidraw"]);
    expect(
      within(section("Sketches")).getByRole("button", { name: /^board\.excalidraw/ }).textContent,
    ).toBe("board.excalidrawplans");
    expect(screen.getByLabelText("1 sketch").textContent).toBe("1");
    expect(rowLabels("Other files")).not.toContain("board.excalidraw");
    await user.click(
      within(section("Sketches")).getByRole("button", { name: /^board\.excalidraw/ }),
    );
    expect(onOpenFile).toHaveBeenCalledWith("plans/board.excalidraw");
    expect(screen.queryByTestId("sketches-show-all")).toBeNull();

    const many = Array.from({ length: FILES_SHOWN + 2 }, (_, index) =>
      file(`ideas/${String(index).padStart(2, "0")}.excalidraw`),
    );
    view.rerender(
      <Explorer {...explorerProps({ onModeChange, files: many, folders: ["ideas"] })} />,
    );
    expect(rowLabels("Sketches")).toHaveLength(FILES_SHOWN);
    expect(screen.getByLabelText(`${FILES_SHOWN + 2} sketches`).textContent).toBe(
      String(FILES_SHOWN + 2),
    );
    expect(screen.queryByRole("region", { name: "Other files" })).toBeNull();
    await user.click(screen.getByTestId("sketches-show-all"));
    expect(onModeChange).toHaveBeenCalledWith("files");
  });

  it("lists HTML files outside apps under Visuals, after Sketches, with their own glyph", async () => {
    const onModeChange = vi.fn();
    const onOpenFile = vi.fn();
    const user = userEvent.setup();
    const files = [
      ...explorerProps().files,
      file("charts/sales.html"),
      file("orbit.htm"),
      file(".hidden/skip.html"),
    ];
    const view = render(<Explorer {...explorerProps({ onModeChange, onOpenFile, files })} />);
    const headings = [...document.querySelectorAll("section[aria-label]")].map((region) =>
      region.getAttribute("aria-label"),
    );
    expect(headings.indexOf("Visuals")).toBe(headings.indexOf("Sketches") + 1);
    // trip/index.html is the Trip app's entry and stays out.
    expect(rowLabels("Visuals")).toEqual(["orbit.htm", "sales.html"]);
    expect(screen.getByLabelText("2 visuals").textContent).toBe("2");
    expect(rowLabels("Other files")).not.toContain("sales.html");
    const row = within(section("Visuals")).getByRole("button", { name: /^sales\.html/ });
    expect(row.querySelector("svg")?.classList.contains("lucide-globe")).toBe(true);
    await user.click(row);
    expect(onOpenFile).toHaveBeenCalledWith("charts/sales.html");
    expect(screen.queryByTestId("visuals-show-all")).toBeNull();

    const many = Array.from({ length: FILES_SHOWN + 1 }, (_, index) =>
      file(`v/${String(index).padStart(2, "0")}.html`),
    );
    view.rerender(<Explorer {...explorerProps({ onModeChange, files: many, folders: ["v"] })} />);
    expect(rowLabels("Visuals")).toHaveLength(FILES_SHOWN);
    await user.click(screen.getByTestId("visuals-show-all"));
    expect(onModeChange).toHaveBeenCalledWith("files");

    view.rerender(<Explorer {...explorerProps({ files: [file("notes.md")] })} />);
    expect(screen.queryByRole("region", { name: "Visuals" })).toBeNull();
  });

  it("shows the files a deleted Collection left in its folder, and still leaves out a listed Collection's", () => {
    const files = [
      file("guests/dataset.json"),
      file("guests/notes.md"),
      file("old/dataset.json"),
      file("old/plan.md"),
      file("old/app/index.html"),
    ];
    render(
      <Explorer
        {...explorerProps({
          files,
          folders: ["guests", "old", "old/app"],
          expandedFolders: ["old"],
          unclaimedDatasetFolders: new Set(["old"]),
        })}
      />,
    );
    expect(rowLabels("Pages")).toEqual(["old", "plan"]);
    expect(rowLabels("Other files")).toEqual(["dataset.json"]);
    expect(rowLabels("Visuals")).toEqual(["index.html"]);
  });

  it("pins apps first, then everything else pinned, once each", () => {
    render(
      <Explorer
        {...explorerProps({
          pinned: ["notes.md", "trip", collectionTabPath("tasks"), "gone.md"],
          apps: apps({ pinnedApps: ["trip"] }),
        })}
      />,
    );

    expect(rowLabels("Pinned")).toEqual(["Trip", "notes", "tasks"]);
  });

  it("shows the Files menu for a row, with an app folder's sidebar pin", async () => {
    render(<Explorer {...explorerProps({ apps: apps({ pinnedApps: ["trip"] }) })} />);

    fireEvent.contextMenu(within(section("Pages")).getByRole("button", { name: "notes" }));
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "notes.md",
      kind: "file",
      surface: "home",
      pinned: false,
    });
    await screen.findByRole("menu", { name: "notes.md" });
    await userEvent.hover(within(section("Apps")).getByTestId("sites-row"));
    fireEvent.click(within(section("Apps")).getByRole("button", { name: "More actions for Trip" }));
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "trip",
      kind: "folder",
      surface: "home-object",
      pinned: true,
      object: "app",
    });
    await screen.findByRole("menu", { name: "trip" });
  });

  it("opens a row's menu under it from the Menu key, once, and gives focus back on Escape", async () => {
    const user = userEvent.setup();
    render(<Explorer {...explorerProps()} />);
    const target = within(section("Pages")).getByRole("button", { name: "notes" });
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 100, 200, 28));
    target.focus();
    fireEvent.keyDown(target, { key: "ContextMenu" });
    const menu = await screen.findByRole("menu", { name: "notes.md" });
    expect(menu.style.top).toBe("128px");
    expect(bridge.readExplorerMenu).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      path: "notes.md",
      kind: "file",
      surface: "home",
      pinned: false,
    });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Rename" }));
    fireEvent.contextMenu(target);
    await act(async () => {});
    expect(bridge.readExplorerMenu).toHaveBeenCalledOnce();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(target));
  });

  it("deletes from a row's menu without asking, with Undo on its notice", async () => {
    const user = userEvent.setup();
    const props = explorerProps();
    render(<Explorer {...props} />);
    fireEvent.contextMenu(within(section("Pages")).getByRole("button", { name: "notes" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(screen.queryByTestId("delete-confirm")).toBeNull();
    await waitFor(() =>
      expect(bridge.deleteWorkspacePath).toHaveBeenCalledWith({
        workspaceId: "workspace-1",
        relativePath: "notes.md",
      }),
    );
    await waitFor(() =>
      expect(props.onNotice).toHaveBeenCalledWith(
        "Deleted notes. It is in the system trash.",
        expect.any(Function),
      ),
    );
  });

  it("ends Open editors on a whole row, so no row shows half under its heading", () => {
    render(<Explorer {...explorerProps({ ...largeHome(), openEditorsHeight: 180 })} />);
    expect(screen.getByTestId("open-editors-list").style.maxHeight).toBe("168px");
  });

  it("fills the current Open editors row only when the list beside it can't show that item", () => {
    const guests = transactionalCollectionTabPath("guests/dataset.json", TABLE);
    const trip = siteTabPath("trip");
    const groups = (activeTab: string) => [
      {
        id: "group-1",
        tabs: [
          { path: "notes.md" },
          { path: "Plans/Spring.md" },
          { path: "tab://collection/c1" },
          { path: "tab://collection/tasks" },
          { path: guests },
          { path: trip },
        ],
        activeTab,
        size: 1,
      },
    ];
    const current = () => {
      const row = within(section("Open editors"))
        .getAllByTestId("open-editor-row")
        .find((element) => element.querySelector('[aria-current="true"]'));
      if (!row) throw new Error("no current Open editors row");
      return row;
    };
    const { rerender } = render(
      <Explorer {...explorerProps({ editorGroups: groups("notes.md") })} />,
    );
    expect(current().dataset.path).toBe("notes.md");
    expect(current().className).not.toContain("bg-selected");

    rerender(<Explorer {...explorerProps({ editorGroups: groups("tab://collection/c1") })} />);
    expect(current().dataset.path).toBe("tab://collection/c1");
    expect(current().className).toContain("bg-selected");

    rerender(<Explorer {...explorerProps({ editorGroups: groups("tab://collection/tasks") })} />);
    expect(current().dataset.path).toBe("tab://collection/tasks");
    expect(current().className).not.toContain("bg-selected");

    rerender(<Explorer {...explorerProps({ editorGroups: groups(guests) })} />);
    expect(current().dataset.path).toBe(guests);
    expect(current().className).not.toContain("bg-selected");

    rerender(<Explorer {...explorerProps({ editorGroups: groups(trip) })} />);
    expect(current().className).not.toContain("bg-selected");
    fireEvent.click(screen.getByTestId("explorer-apps-toggle"));
    expect(current().dataset.path).toBe(trip);
    expect(current().className).toContain("bg-selected");

    rerender(<Explorer {...explorerProps({ mode: "files", editorGroups: groups("notes.md") })} />);
    expect(current().className).not.toContain("bg-selected");

    rerender(
      <Explorer {...explorerProps({ mode: "files", editorGroups: groups("Plans/Spring.md") })} />,
    );
    expect(current().dataset.path).toBe("Plans/Spring.md");
    expect(current().className).toContain("bg-selected");
  });

  it("measures the Pages window again while Open editors above it is resized", () => {
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 1_000 });
    try {
      scrolledHome(
        explorerProps({ ...largeHome(), openEditorsHeight: 56 }),
        () => Number.parseFloat(screen.getByTestId("open-editors-list").style.maxHeight) - 56,
      );
      expect(mounted("file-0100.md")).toBe(true);
      expect(mounted("file-0080.md")).toBe(false);

      const handle = screen.getByTestId("open-editors-resize");
      Object.defineProperty(handle, "setPointerCapture", { value: vi.fn() });
      fireEvent.pointerDown(handle, { button: 0, buttons: 1, clientY: 0, pointerId: 1 });
      fireEvent.pointerMove(handle, { buttons: 1, clientY: 1_000, pointerId: 1 });

      expect(screen.getByTestId("open-editors-list").style.maxHeight).toBe("588px");
      expect(mounted("file-0080.md")).toBe(true);
    } finally {
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
    }
  });

  it("measures the Pages window again when a tab moves into a new group", () => {
    const props = explorerProps(largeHome());
    // Each group heading pushes Pages down, here by an exaggerated 150 px.
    const view = scrolledHome(
      props,
      () => 150 * section("Open editors").querySelectorAll('[role="heading"]').length,
    );
    expect(mounted("file-0080.md")).toBe(false);

    const tabs = props.editorGroups[0]!.tabs;
    view.rerender(
      <Explorer
        {...props}
        editorGroups={[
          { id: "group-1", tabs: tabs.slice(0, 20), activeTab: tabs[0]!.path, size: 1 },
          { id: "group-2", tabs: tabs.slice(20), activeTab: tabs[20]!.path, size: 1 },
        ]}
      />,
    );

    expect(mounted("file-0080.md")).toBe(true);
  });

  it("measures the Pages window again when apps load above it", () => {
    const props = explorerProps({ ...largeHome(), apps: apps({ state: { status: "loading" } }) });
    // Each app row pushes Pages down, here by an exaggerated 150 px.
    const view = scrolledHome(props, () => 150 * screen.queryAllByTestId("sites-row").length);
    expect(mounted("file-0080.md")).toBe(false);

    const loaded = Array.from({ length: 4 }, (_, index) => ({
      ...app,
      root: `app-${index}`,
      title: `App ${index}`,
    }));
    view.rerender(
      <Explorer
        {...props}
        apps={apps({ state: { status: "ready", workspaceId: "workspace-1", apps: loaded } })}
      />,
    );

    expect(mounted("file-0080.md")).toBe(true);
  });

  it("measures the Pages window again when Collections load above it", () => {
    const props = explorerProps({
      ...largeHome(),
      files: [...PAGE_PATHS, "guests/dataset.json"].map(file),
      onIncludeArchivedCollections: vi.fn(),
    });
    // Each Collection row pushes Pages down, here by an exaggerated 600 px.
    const view = scrolledHome(
      props,
      () => 600 * document.querySelectorAll('[data-home-key^="collections:"]').length,
    );
    expect(mounted("file-0080.md")).toBe(false);

    view.rerender(
      <Explorer
        {...props}
        dataCollections={[
          { datasetId: "d", datasetPath: "guests/dataset.json", tableId: TABLE, name: "Guests" },
        ]}
      />,
    );

    expect(rowLabels("Collections")).toEqual(["Guests"]);
    expect(mounted("file-0080.md")).toBe(true);
  });

  it("switches to Files to reveal a path", () => {
    const onModeChange = vi.fn();
    render(<Explorer {...explorerProps({ onModeChange, revealPaths: ["budget.csv"] })} />);

    expect(onModeChange).toHaveBeenCalledWith("files");
  });

  it("preloads Home rows on pointer enter and keyboard focus", () => {
    const onRowPointed = vi.fn();
    render(<Explorer {...explorerProps({ onRowPointed })} />);

    const noteRow = within(section("Pages")).getByRole("button", { name: "notes" });
    fireEvent.pointerEnter(noteRow.parentElement!);
    expect(onRowPointed).toHaveBeenCalledWith("notes.md", false);

    const collectionRow = within(section("Collections")).getByRole("button", { name: "tasks" });
    fireEvent.focus(collectionRow);
    expect(onRowPointed).toHaveBeenCalledWith(collectionTabPath("tasks"), false);

    const appRow = within(section("Apps")).getByTestId("sites-row");
    fireEvent.pointerEnter(appRow.parentElement!);
    expect(onRowPointed).toHaveBeenCalledWith(siteTabPath("trip"), false);
  });
});

describe("selecting several rows in Home", () => {
  const homeRow = (key: string) => {
    const element = document.querySelector<HTMLElement>(`[data-home-key="${key}"]`);
    if (!element) throw new Error(`Missing Home row: ${key}`);
    return element;
  };
  const picked = () =>
    [...document.querySelectorAll<HTMLElement>("[data-home-key]")]
      .filter((button) => button.hasAttribute("aria-describedby"))
      .map((button) => button.dataset.homeKey);
  const edged = () =>
    [...document.querySelectorAll<HTMLElement>("[data-testid='home-row-open-edge']")].map(
      (edge) => edge.parentElement?.querySelector<HTMLElement>("[data-home-key]")?.dataset.homeKey,
    );
  const bar = () => screen.queryByTestId("explorer-selection-bar");

  it("adds rows with Ctrl-click, and a plain click selects one row and opens it", () => {
    const onOpenFile = vi.fn();
    render(<Explorer {...explorerProps({ onOpenFile })} />);
    fireEvent.click(homeRow("pages:notes.md"), { ctrlKey: true });
    fireEvent.click(homeRow("apps:trip"), { ctrlKey: true });
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(picked()).toEqual(["apps:trip", "pages:notes.md"]);
    expect(homeRow("pages:notes.md").parentElement?.className).toContain("font-medium");
    expect(edged()).toEqual(["pages:notes.md"]);
    expect(bar()?.textContent).toBe("2 selected");
    const note = homeRow("apps:trip").getAttribute("aria-describedby");
    expect(note && document.getElementById(note)?.textContent).toBe("Selected");

    fireEvent.click(homeRow("pages:notes.md"));
    expect(onOpenFile).toHaveBeenCalledWith("notes.md");
    expect(picked()).toEqual([]);
    expect(edged()).toEqual([]);
    expect(homeRow("pages:notes.md").parentElement?.className).toContain("bg-selected font-medium");
    expect(bar()).toBeNull();
    expect(homeRow("apps:trip").getAttribute("aria-describedby")).toBeNull();
  });

  it("selects a range over Home's rows in order, across sections, and counts a pinned page once", () => {
    render(<Explorer {...explorerProps({ pinned: ["notes.md"] })} />);
    fireEvent.click(homeRow("pinned:notes.md"));
    fireEvent.click(homeRow("pages:notes.md"), { shiftKey: true });
    expect(picked()).toEqual([
      "pinned:notes.md",
      `collections:d:${TABLE}`,
      "collections:tasks/",
      "sketches:plans/board.excalidraw",
      "pages:Plans/",
      "pages:notes.md",
    ]);
    expect(bar()?.textContent).toBe("5 selected");
  });

  it("extends the selection with Shift and the arrows, past a heading", async () => {
    const user = userEvent.setup();
    render(<Explorer {...explorerProps()} />);
    await user.click(homeRow(`collections:d:${TABLE}`));
    expect(picked()).toEqual([`collections:d:${TABLE}`]);
    await user.keyboard("{Shift>}{ArrowDown}{ArrowDown}{ArrowDown}{/Shift}");
    expect(document.activeElement).toBe(homeRow("sketches:plans/board.excalidraw"));
    expect(picked()).toEqual([
      `collections:d:${TABLE}`,
      "collections:tasks/",
      "sketches:plans/board.excalidraw",
    ]);
  });

  it("selects every row with a path with Ctrl+A, and Escape clears it", async () => {
    const user = userEvent.setup();
    render(<Explorer {...explorerProps()} />);
    homeRow("pages:notes.md").focus();
    await user.keyboard("{Control>}a{/Control}");
    const rows = [...document.querySelectorAll<HTMLElement>("[data-home-key]")].filter(
      (button) => button.dataset.path,
    );
    expect(picked()).toEqual(rows.map((button) => button.dataset.homeKey));
    expect(bar()?.textContent).toBe(
      `${new Set(rows.map((button) => button.dataset.path)).size} selected`,
    );
    await user.keyboard("{Escape}");
    expect(picked()).toEqual([]);
    expect(bar()).toBeNull();
  });

  it("shows an app opened from its row as the open row, and clears it when another editor becomes active", () => {
    const props = explorerProps();
    const view = render(<Explorer {...props} />);
    fireEvent.click(homeRow("apps:trip"));
    const tab = siteTabPath("trip");
    view.rerender(
      <Explorer
        {...props}
        editorGroups={[{ id: "group-1", tabs: [{ path: tab }], activeTab: tab, size: 1 }]}
      />,
    );
    expect(picked()).toEqual([]);
    expect(homeRow("apps:trip").parentElement?.className).toContain("bg-selected font-medium");

    view.rerender(<Explorer {...props} />);
    expect(picked()).toEqual([]);
    expect(homeRow("apps:trip").parentElement?.className).not.toContain("font-medium");
  });

  it("deletes the whole selection without asking, with the folders of apps and Collections, under one Undo", async () => {
    const deleteWorkspacePath = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
      trashed: true,
      operationId: `dohc-operation:${relativePath}`,
      undo: { available: true as const },
    }));
    const undoHistoryOperation = vi.fn(async (_input: { operationId: string }) => ({
      ok: true,
      tracked: { state: "restored", momentCount: 1 },
      restored: [],
      remaining: [],
    }));
    vi.stubGlobal("dohcDesktop", { ...bridge, deleteWorkspacePath, undoHistoryOperation });
    const props = explorerProps();
    render(<Explorer {...props} />);
    fireEvent.click(homeRow("pages:notes.md"), { ctrlKey: true });
    fireEvent.click(homeRow("collections:tasks/"), { ctrlKey: true });
    fireEvent.click(homeRow("apps:trip"), { ctrlKey: true });
    fireEvent.keyDown(homeRow("apps:trip"), { key: "Delete" });
    expect(screen.queryByTestId("delete-confirm")).toBeNull();
    await waitFor(() =>
      expect(props.onNotice).toHaveBeenCalledWith(
        "Deleted 3 items. They are in the system trash.",
        expect.any(Function),
      ),
    );
    expect(props.onNotice).toHaveBeenCalledOnce();
    expect(deleteWorkspacePath.mock.calls.map(([input]) => input.relativePath)).toEqual([
      "notes.md",
      "tasks",
      "trip",
    ]);

    act(() => vi.mocked(props.onNotice).mock.calls[0]![1]!());
    await waitFor(() => expect(props.onNotice).toHaveBeenLastCalledWith("Restored 3 items"));
    expect(undoHistoryOperation.mock.calls.map(([input]) => input.operationId)).toEqual(
      ["notes.md", "tasks", "trip"].map((path) => `dohc-operation:${path}`),
    );
  });

  it("says where each row of the selection went", async () => {
    const deleteWorkspacePath = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
      trashed: relativePath !== "tasks",
      operationId: `dohc-operation:${relativePath}`,
      undo: { available: true as const },
    }));
    vi.stubGlobal("dohcDesktop", { ...bridge, deleteWorkspacePath });
    const props = explorerProps();
    render(<Explorer {...props} />);
    fireEvent.click(homeRow("pages:notes.md"), { ctrlKey: true });
    fireEvent.click(homeRow("collections:tasks/"), { ctrlKey: true });
    fireEvent.click(homeRow("apps:trip"), { ctrlKey: true });
    fireEvent.keyDown(homeRow("apps:trip"), { key: "Delete" });
    await waitFor(() =>
      expect(props.onNotice).toHaveBeenCalledWith(
        "Deleted 3 items. 2 are in the system trash, and 1 is in .dohc/local/trash in this workspace.",
        expect.any(Function),
      ),
    );
  });

  it("names the row that did not go when the rest of the selection went, under one Undo for the rest", async () => {
    const deleteWorkspacePath = vi.fn(async ({ relativePath }: { relativePath: string }) => {
      if (relativePath === "tasks")
        throw new Error(
          "Error invoking remote method 'desktop:delete-workspace-path': Error: The disk is full.",
        );
      return {
        trashed: true,
        operationId: `dohc-operation:${relativePath}`,
        undo: { available: true as const },
      };
    });
    const undoHistoryOperation = vi.fn(async (_input: { operationId: string }) => ({
      ok: true,
      tracked: { state: "restored", momentCount: 1 },
      restored: [],
      remaining: [],
    }));
    vi.stubGlobal("dohcDesktop", { ...bridge, deleteWorkspacePath, undoHistoryOperation });
    const props = explorerProps();
    render(<Explorer {...props} />);
    fireEvent.click(homeRow("pages:notes.md"), { ctrlKey: true });
    fireEvent.click(homeRow("collections:tasks/"), { ctrlKey: true });
    fireEvent.click(homeRow("apps:trip"), { ctrlKey: true });
    fireEvent.keyDown(homeRow("apps:trip"), { key: "Delete" });

    await waitFor(() =>
      expect(props.onNotice).toHaveBeenCalledWith(
        "Deleted 2 items. They are in the system trash.",
        expect.any(Function),
      ),
    );
    expect(props.onError).toHaveBeenCalledOnce();
    expect(vi.mocked(props.onError).mock.calls[0]![0]).toMatch(
      /^dohc could not delete "tasks"\. \S/,
    );

    act(() => vi.mocked(props.onNotice).mock.calls[0]![1]!());
    await waitFor(() => expect(props.onNotice).toHaveBeenLastCalledWith("Restored 2 items"));
    expect(undoHistoryOperation.mock.calls.map(([input]) => input.operationId)).toEqual(
      ["notes.md", "trip"].map((path) => `dohc-operation:${path}`),
    );
  });

  it("asks once in a share view to delete the whole selection, with the folders of apps and Collections", () => {
    render(<Explorer {...explorerProps({ shareView: { granterEmail: "sam@example.com" } })} />);
    fireEvent.click(homeRow("pages:notes.md"), { ctrlKey: true });
    fireEvent.click(homeRow("collections:tasks/"), { ctrlKey: true });
    fireEvent.click(homeRow("apps:trip"), { ctrlKey: true });
    fireEvent.keyDown(homeRow("apps:trip"), { key: "Delete" });
    const dialog = screen.getByTestId("delete-confirm");
    expect(within(dialog).getByRole("heading").textContent).toBe("Delete 3 items?");
    expect([...dialog.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "notes.md",
      "tasks",
      "trip",
    ]);
    expect(bridge.deleteWorkspacePath).not.toHaveBeenCalled();
  });

  it("deletes the selection from a heading, and the focused row alone when it is outside the selection", async () => {
    const user = userEvent.setup();
    render(<Explorer {...explorerProps()} />);
    const deleted = () =>
      bridge.deleteWorkspacePath.mock.calls.map(([input]) => input.relativePath);
    await user.click(homeRow("pages:Plans/"));
    await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
    act(() => document.querySelector<HTMLElement>('[data-home-key^="section:"]')!.focus());
    await user.keyboard("{Delete}");
    await waitFor(() => expect(deleted()).toEqual(["Plans", "notes.md"]));

    // The delete cleared the selection, and its rows wait for a listing.
    fireEvent.click(homeRow("apps:trip"), { ctrlKey: true });
    fireEvent.click(homeRow("collections:tasks/"), { ctrlKey: true });
    act(() => homeRow("other:budget.csv").focus());
    fireEvent.keyDown(homeRow("other:budget.csv"), { key: "Delete" });
    await waitFor(() => expect(deleted()).toEqual(["Plans", "notes.md", "budget.csv"]));
    expect(screen.queryByTestId("delete-confirm")).toBeNull();
  });

  it("drags every selected row from one selected page", () => {
    render(<Explorer {...explorerProps()} />);
    fireEvent.click(homeRow("pages:notes.md"), { ctrlKey: true });
    fireEvent.click(homeRow("pages:Plans/"), { ctrlKey: true });
    const setData = vi.fn();
    fireEvent.dragStart(homeRow("pages:notes.md"), {
      dataTransfer: { effectAllowed: "none", setData },
    });
    expect(setData).toHaveBeenCalledWith("text/plain", "notes.md\nPlans");
  });

  it("leaves a selected folder's contents out of the delete, since the folder carries them", async () => {
    const onPathsChanged = vi.fn();
    const user = userEvent.setup();
    const props = explorerProps({ expandedFolders: ["Plans"], onPathsChanged });
    render(<Explorer {...props} />);
    homeRow("pages:notes.md").focus();
    await user.keyboard("{Control>}a{/Control}");
    expect(picked()).toEqual(
      expect.arrayContaining(["pages:Plans/", "pages:Plans/Old/", "pages:Plans/Spring.md"]),
    );
    await user.keyboard("{Delete}");

    expect(screen.queryByTestId("delete-confirm")).toBeNull();
    await waitFor(() => expect(onPathsChanged).toHaveBeenCalled());
    const deleted = bridge.deleteWorkspacePath.mock.calls.map(([input]) => input.relativePath);
    expect(deleted).toContain("Plans");
    expect(deleted.filter((path) => path.startsWith("Plans/"))).toEqual([]);
    await waitFor(() =>
      expect(props.onNotice).toHaveBeenCalledWith(
        `Deleted ${deleted.length} items. They are in the system trash.`,
        expect.any(Function),
      ),
    );
  });

  it("drags a selected folder without its selected contents", () => {
    render(<Explorer {...explorerProps({ expandedFolders: ["Plans"] })} />);
    fireEvent.click(homeRow("pages:Plans/"), { ctrlKey: true });
    fireEvent.click(homeRow("pages:Plans/Spring.md"), { ctrlKey: true });
    fireEvent.click(homeRow("pages:notes.md"), { ctrlKey: true });
    const setData = vi.fn();
    fireEvent.dragStart(homeRow("pages:Plans/Spring.md"), {
      dataTransfer: { effectAllowed: "none", setData },
    });
    expect(setData).toHaveBeenCalledWith("text/plain", "Plans\nnotes.md");
  });

  it("sends a selected row's menu the selection's count, and a row outside it its own menu", async () => {
    render(<Explorer {...explorerProps()} />);
    fireEvent.click(homeRow("pages:notes.md"), { ctrlKey: true });
    fireEvent.click(homeRow("other:budget.csv"), { ctrlKey: true });
    fireEvent.contextMenu(homeRow("other:budget.csv"));
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "budget.csv",
      kind: "file",
      surface: "home",
      pinned: false,
      count: 2,
    });
    fireEvent.contextMenu(homeRow("pages:Plans/"));
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "Plans",
      kind: "folder",
      surface: "home",
      pinned: false,
    });
    await screen.findByRole("menu", { name: "Plans" });
    expect(bar()).toBeNull();
  });

  it("deletes the selection from a selected row's menu without asking", async () => {
    const user = userEvent.setup();
    const props = explorerProps();
    render(<Explorer {...props} />);
    fireEvent.click(homeRow("pages:notes.md"), { ctrlKey: true });
    fireEvent.click(homeRow("other:budget.csv"), { ctrlKey: true });
    fireEvent.contextMenu(homeRow("other:budget.csv"));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(screen.queryByTestId("delete-confirm")).toBeNull();
    await waitFor(() =>
      expect(props.onNotice).toHaveBeenCalledWith(
        "Deleted 2 items. They are in the system trash.",
        expect.any(Function),
      ),
    );
    expect(bridge.deleteWorkspacePath.mock.calls.map(([input]) => input.relativePath)).toEqual([
      "notes.md",
      "budget.csv",
    ]);
  });

  it("hides internal collection-views JSON files from Other files while keeping lookalikes", () => {
    render(
      <Explorer
        {...explorerProps({
          files: [
            file("notes.md"),
            file("budget.csv"),
            file(
              "collection-views/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.json",
            ),
            file("collection-views/notes.json"),
          ],
        })}
      />,
    );
    expect(rowLabels("Other files")).toEqual(["budget.csv", "notes.json"]);
  });

  it("ignores Home section headers on pointer and keyboard context menu requests", () => {
    render(
      <Explorer
        {...explorerProps({
          files: [file("notes.md"), file("Plans/Spring.md")],
          folders: ["Plans", "trip"],
          apps: apps({ pinnedApps: ["trip"] }),
        })}
      />,
    );

    fireEvent.contextMenu(screen.getByTestId("explorer-apps-toggle"));
    fireEvent.contextMenu(screen.getByTestId("explorer-apps-toggle").querySelector("svg")!);
    fireEvent.contextMenu(screen.getByTestId("explorer-collections-toggle"));
    const openEditorsToggle = screen.getByTestId("open-editors-toggle");
    fireEvent.contextMenu(openEditorsToggle);
    openEditorsToggle.focus();
    fireEvent.keyDown(openEditorsToggle, { key: "ContextMenu" });
    fireEvent.keyDown(openEditorsToggle, { key: "F10", shiftKey: true });
    const newPageBtn = within(section("Pages")).getByRole("button", { name: "New page" });
    newPageBtn.focus();
    fireEvent.keyDown(newPageBtn, { key: "ContextMenu" });
    expect(bridge.readExplorerMenu).not.toHaveBeenCalled();
  });

  it("opens the Home root menu on background right-click and retires open or pending menus on mode switch", async () => {
    const props = explorerProps();
    const view = render(<Explorer {...props} />);

    fireEvent.contextMenu(screen.getByTestId("file-tree"));
    await screen.findByRole("menu", { name: "Home" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      kind: "root",
      surface: "home",
      pinned: false,
    });

    view.rerender(<Explorer {...props} mode="files" />);
    expect(screen.queryByRole("menu")).toBeNull();

    view.rerender(<Explorer {...props} mode="home" />);
    let resolveLate!: (entries: ExplorerMenuEntry[]) => void;
    bridge.readExplorerMenu.mockReturnValueOnce(
      new Promise<ExplorerMenuEntry[]>((resolve) => {
        resolveLate = resolve;
      }),
    );
    fireEvent.contextMenu(screen.getByTestId("file-tree"));
    view.rerender(<Explorer {...props} mode="files" />);
    await act(async () => {
      resolveLate([RENAME]);
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("sends home-object for Collections, Apps, and pinned objects while keeping Pages folders on home", async () => {
    render(
      <Explorer
        {...explorerProps({
          files: [file("notes.md"), file("Plans/Spring.md"), file("guests/dataset.json")],
          folders: ["Plans", "assets", "guests", "tasks", "trip"],
          collectionFolders: new Set(["tasks"]),
          dataCollections: [
            { datasetId: "d1", datasetPath: "guests/dataset.json", tableId: TABLE, name: "Guests" },
          ],
          apps: apps({ pinnedApps: ["trip"] }),
          pinned: ["assets", "tasks"],
        })}
      />,
    );

    const guests = within(section("Collections")).getByRole("button", { name: "Guests" });
    fireEvent.contextMenu(guests);
    await screen.findByRole("menu", { name: "guests" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "guests",
      kind: "folder",
      surface: "home-object",
      pinned: false,
      object: "data-collection",
    });

    const tasks = within(section("Collections")).getByRole("button", { name: "tasks" });
    fireEvent.contextMenu(tasks);
    await screen.findByRole("menu", { name: "tasks" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "tasks",
      kind: "folder",
      surface: "home-object",
      pinned: true,
      object: "collection",
    });

    const pinnedApp = within(section("Pinned")).getByRole("button", { name: "Trip" });
    pinnedApp.focus();
    fireEvent.keyDown(pinnedApp, { key: "F10", shiftKey: true });
    await screen.findByRole("menu", { name: "trip" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "trip",
      kind: "folder",
      surface: "home-object",
      pinned: true,
      object: "app",
    });

    const pinnedFolder = within(section("Pinned")).getByRole("button", { name: "assets" });
    pinnedFolder.focus();
    fireEvent.keyDown(pinnedFolder, { key: "ContextMenu" });
    await screen.findByRole("menu", { name: "assets" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "assets",
      kind: "folder",
      surface: "home-object",
      pinned: true,
    });

    const pagesFolder = homeRow("pages:Plans/");
    pagesFolder.focus();
    fireEvent.keyDown(pagesFolder, { key: "ContextMenu" });
    await screen.findByRole("menu", { name: "Plans" });
    expect(bridge.readExplorerMenu).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      path: "Plans",
      kind: "folder",
      surface: "home",
      pinned: false,
    });
  });
});

describe("Explorer Home Collection grouping", () => {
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
        {
          datasetId: "d-sets",
          datasetPath: "sets/dataset.json",
          tableId: TABLE,
          name: "Sets",
        },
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
        {...groupedWorkspaceProps({
          collectionsGroupBy: "none",
          onCollectionsGroupByChange,
        })}
      />,
    );
    expect(rowLabels("Collections")).toEqual([
      "Currencies",
      "Accounts",
      "Sets",
      "drive-waitlist",
      "notes",
    ]);

    await user.click(
      within(section("Collections")).getByRole("button", { name: "Collections actions" }),
    );
    const toggle = screen.getByTestId("collections-group-by-app");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await user.click(toggle);
    expect(onCollectionsGroupByChange).toHaveBeenCalledWith("app");

    view.rerender(
      <Explorer
        {...groupedWorkspaceProps({
          collectionsGroupBy: "app",
          onCollectionsGroupByChange,
        })}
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
    expect(rowLabels("Collections")).toEqual([
      "Currencies",
      "Accounts",
      "Sets",
      "drive-waitlist",
      "notes",
    ]);
    expect(
      within(section("Collections")).queryByRole("button", { name: "Collections actions" }),
    ).toBeNull();
  });

  it("groups Collections by app, includes colocated folders and Other, omits empty apps, and keeps unique count", async () => {
    const onOpenDataCollection = vi.fn();
    const onOpenCollection = vi.fn();
    const user = userEvent.setup();
    render(
      <Explorer
        {...groupedWorkspaceProps({
          onOpenDataCollection,
          onOpenCollection,
        })}
      />,
    );

    // 4 dataset Collections + 1 document Collection folder = 5 unique Collections,
    // even though Accounts appears under both Dashboard and Money and there are 4 group rows.
    expect(screen.getByLabelText("5 Collections").textContent).toBe("5");
    expect(rowLabels("Collections")).toEqual([
      "Dashboard",
      "Accounts",
      "Money",
      "Currencies",
      "Accounts",
      "Workouts",
      "Sets",
      "notes",
      "Other",
      "drive-waitlist",
    ]);
    expect(within(section("Collections")).queryByRole("button", { name: "Empty app" })).toBeNull();

    // Clicking a Collection inside a group still opens it.
    await user.click(within(section("Collections")).getByRole("button", { name: "Currencies" }));
    expect(onOpenDataCollection).toHaveBeenCalledWith("currencies/dataset.json", TABLE);
    await user.click(within(section("Collections")).getByRole("button", { name: "notes" }));
    expect(onOpenCollection).toHaveBeenCalledWith("workouts/notes");

    // Other group has no misleading app or folder glyph (only chevron + label).
    const otherButton = within(section("Collections")).getByRole("button", { name: "Other" });
    expect(otherButton.querySelectorAll("svg")).toHaveLength(1);
  });

  it("folds groups by click and keyboard, hands active highlight back to Open editors, and never deletes on a group header", async () => {
    const user = userEvent.setup();
    const activeTab = transactionalCollectionTabPath("currencies/dataset.json", TABLE);
    render(
      <Explorer
        {...groupedWorkspaceProps({
          editorGroups: [{ id: "group-1", tabs: [{ path: activeTab }], activeTab, size: 1 }],
        })}
      />,
    );

    const openEditorRow = within(section("Open editors")).getByTestId("open-editor-row");
    expect(openEditorRow.className).not.toContain("bg-selected");

    const moneyGroup = within(section("Collections")).getByRole("button", { name: "Money" });
    const currencies = within(section("Collections")).getByRole("button", { name: "Currencies" });
    expect(moneyGroup.getAttribute("aria-expanded")).toBe("true");
    expect(currencies.getAttribute("aria-current")).toBe("page");

    // Select Currencies, move focus with ArrowLeft onto Money group header, then press Delete:
    // the group header must ignore Delete even though Currencies was selected.
    fireEvent.click(currencies, { ctrlKey: true });
    currencies.focus();
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(moneyGroup);
    await user.keyboard("{Delete}");
    await user.keyboard("{F2}");
    fireEvent.contextMenu(moneyGroup);
    expect(bridge.deleteWorkspacePath).not.toHaveBeenCalled();
    expect(bridge.readExplorerMenu).not.toHaveBeenCalled();

    // Collapse Money with ArrowLeft: hides its children and hands active fill back to Open editors.
    await user.keyboard("{ArrowLeft}");
    expect(moneyGroup.getAttribute("aria-expanded")).toBe("false");
    expect(within(section("Collections")).queryByRole("button", { name: "Currencies" })).toBeNull();
    expect(openEditorRow.className).toContain("bg-selected");

    // ArrowLeft again moves focus to the Collections section header.
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(screen.getByTestId("explorer-collections-toggle"));

    // ArrowDown back to Money, ArrowRight expands it again.
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(moneyGroup);
    await user.keyboard("{ArrowRight}");
    expect(moneyGroup.getAttribute("aria-expanded")).toBe("true");
    expect(within(section("Collections")).getByRole("button", { name: "Currencies" })).toBeTruthy();

    // Clicking the group row toggles it closed too.
    await user.click(moneyGroup);
    expect(moneyGroup.getAttribute("aria-expanded")).toBe("false");
  });

  it("falls back to flat when no workspace app matches, ignores mounted share apps, and holds while apps load", () => {
    const view = render(
      <Explorer
        {...groupedWorkspaceProps({
          apps: apps({ state: { status: "loading" } }),
        })}
      />,
    );
    expect(screen.getByLabelText("5 Collections").textContent).toBe("5");
    expect(rowLabels("Collections")).toEqual([]);
    expect(screen.queryByTestId("explorer-collections-empty")).toBeNull();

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
    expect(rowLabels("Collections")).toEqual(["Currencies", "Accounts", "Sets", "drive-waitlist"]);
    expect(within(section("Collections")).queryByRole("button", { name: "Other" })).toBeNull();
  });

  it("resets collapsed Collection groups on workspace switch and re-measures Pages when a group folds", async () => {
    const user = userEvent.setup();
    const grouped = groupedWorkspaceProps();
    const props = explorerProps({
      ...largeHome(),
      files: [...PAGE_PATHS, "currencies/dataset.json", "accounts/dataset.json"].map(file),
      apps: grouped.apps,
      dataCollections: grouped.dataCollections,
      collectionFolders: grouped.collectionFolders,
      collectionsGroupBy: "app",
    });
    const view = scrolledHome(
      props,
      () => 300 * (document.querySelectorAll('[data-home-key^="collections:"]').length - 8),
    );
    const moneyGroup = within(section("Collections")).getByRole("button", { name: "Money" });
    expect(mounted("file-0080.md")).toBe(true);

    await user.click(moneyGroup);
    expect(moneyGroup.getAttribute("aria-expanded")).toBe("false");
    expect(mounted("file-0080.md")).toBe(false);

    view.rerender(<Explorer {...props} workspaceId="workspace-2" />);
    expect(
      within(section("Collections"))
        .getByRole("button", { name: "Money" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("sets and shows icons for document Collections and multi-table or co-located data Collections", async () => {
    const user = userEvent.setup();
    const datasetId = "11111111-1111-4111-8111-111111111111";
    const contactsId = "22222222-2222-4222-8222-222222222222";
    const dealsId = "33333333-3333-4333-8333-333333333333";
    const SET_ICON_AND_PIN: ExplorerMenuEntry[] = [
      RENAME,
      SET_ICON,
      { kind: "item", label: "Pin", id: "pin" },
      DELETE,
    ];
    bridge.readExplorerMenu.mockResolvedValue(SET_ICON_AND_PIN);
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
            {
              datasetId,
              datasetPath: "crm/dataset.json",
              tableId: dealsId,
              name: "Deals",
            },
          ],
        })}
      />,
    );

    expect(
      within(section("Collections")).getByRole("button", { name: "tasks" }).textContent,
    ).toContain("✅");
    expect(
      within(section("Collections")).getByRole("button", { name: "Contacts" }).textContent,
    ).toContain("👤");

    fireEvent.contextMenu(within(section("Collections")).getByRole("button", { name: "tasks" }));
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

    // Co-located app + multi-table dataset: right-clicking Deals targets dealsId, not crm/dohc.json.
    fireEvent.contextMenu(within(section("Collections")).getByRole("button", { name: "Deals" }));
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

    // Pinning a data Collection row from Home pins its table tab path, not the folder.
    fireEvent.contextMenu(within(section("Collections")).getByRole("button", { name: "Deals" }));
    await user.click(await screen.findByRole("menuitem", { name: "Pin" }));
    expect(onTogglePin).toHaveBeenCalledWith(
      transactionalCollectionTabPath("crm/dataset.json", dealsId),
    );
  });
});
