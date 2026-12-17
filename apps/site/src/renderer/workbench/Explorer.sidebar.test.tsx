// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ExplorerMenuEntry,
  SitePackageInfo,
  WorkspaceFileEntry,
} from "../../../../desktop/src/ipc/bridgeContract";
import type { ExplorerApps } from "./AppsSection";
import { Explorer, type ExplorerProps } from "./Explorer";
import { siteTabPath } from "../../../../desktop/src/renderer/workbench/workbenchState";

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

function section(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

function treeRow(path: string): HTMLElement {
  const found = screen.getAllByTestId("tree-row").find((row) => row.dataset.path === path);
  if (!found) throw new Error(`no tree row for ${path}`);
  return found;
}

const RENAME: ExplorerMenuEntry = { kind: "item", label: "Rename", id: "rename" };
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
});

describe("Pinned", () => {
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
});

describe("Collections above the tree", () => {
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
});
