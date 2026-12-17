// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Explorer, type ExplorerProps } from "./Explorer";

// Real implementations, spied: every TreeRow render names its row through
// basenameOf or fileDisplayName, so their call count shows which rows actually re-rendered (the
// chatFileMentions precedent). The fixtures keep every other caller of either
// quiet — no open editors, no pins, no inline edit, no delete dialog — so a
// delta is TreeRow renders and nothing else.
vi.mock("./path-tree", { spy: true });
vi.mock("../../../../desktop/src/renderer/path", { spy: true });
vi.mock("@dohc/workspace-contracts/kinds", { spy: true });
vi.mock("../../../../desktop/src/renderer/workbench/workbenchState", { spy: true });

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const FILE_PATHS = ["a.md", "b.md", "c.md", "d.md"];
const LARGE_FILE_PATHS = Array.from(
  { length: 500 },
  (_, index) => `file-${String(index).padStart(4, "0")}.md`,
);

function explorerProps(overrides: Partial<ExplorerProps> = {}): ExplorerProps {
  return {
    workspaceId: "workspace-1",
    listed: true,
    files: FILE_PATHS.map((path) => ({ path, kind: "file" as const })),
    folders: [],
    editorGroups: [{ id: "group-1", tabs: [], activeTab: null, size: 1 }],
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
    collectionFolders: new Set<string>(),
    onOpenCollection: vi.fn(),
    onPathsChanged: vi.fn(),
    onImportFiles: vi.fn(),
    onRefreshShareMounts: vi.fn(),
    onUnmountShare: vi.fn(),
    onShare: vi.fn(),
    listingRequest: 0,
    onRefresh: vi.fn(() => 1),
    onError: vi.fn(),
    onNotice: vi.fn(),
    onNewCollection: vi.fn(),
    ...overrides,
  };
}

function rowButton(path: string): HTMLElement {
  const row = screen
    .getAllByTestId("tree-row")
    .find((candidate) => candidate.dataset.path === path);
  if (!row) throw new Error(`no tree row for ${path}`);
  return row;
}

describe("Explorer render cost", () => {
  it("mounts only a bounded window for a large tree", () => {
    render(
      <Explorer
        {...explorerProps({
          files: LARGE_FILE_PATHS.map((path) => ({ path, kind: "file" as const })),
        })}
      />,
    );

    const mounted = screen.getAllByTestId("tree-row");
    expect(mounted.length).toBeLessThanOrEqual(64);
    expect(mounted.every((row) => row.style.height === "28px")).toBe(true);
    expect(rowButton("file-0000.md").getAttribute("aria-posinset")).toBe("1");
    expect(rowButton("file-0000.md").getAttribute("aria-setsize")).toBe("500");
    expect(mounted.some((row) => row.dataset.path === "file-0499.md")).toBe(false);
  });

  it("windows scrolled rows while retaining the focused tree item", () => {
    render(
      <Explorer
        {...explorerProps({
          files: LARGE_FILE_PATHS.map((path) => ({ path, kind: "file" as const })),
        })}
      />,
    );

    const first = rowButton("file-0000.md");
    first.focus();
    fireEvent.click(first);
    expect(document.activeElement).toBe(first);

    const container = screen.getByTestId("file-tree");
    const list = screen.getByRole("tree", { name: "Workspace files" });
    Object.defineProperty(container, "clientHeight", { configurable: true, value: 280 });
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      value: 2_800,
      writable: true,
    });
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      right: 280,
      bottom: 280,
      left: 0,
      width: 280,
      height: 280,
      toJSON: () => ({}),
    });
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: -2_800,
      top: -2_800,
      right: 280,
      bottom: 137_200,
      left: 0,
      width: 280,
      height: 140_000,
      toJSON: () => ({}),
    });
    fireEvent.scroll(container);

    expect(document.body.contains(rowButton("file-0100.md"))).toBe(true);
    expect(document.body.contains(rowButton("file-0000.md"))).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(screen.getAllByTestId("tree-row").length).toBeLessThanOrEqual(36);
  });
});
