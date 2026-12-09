// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorTabs } from "./EditorTabs";
import { Explorer, type ExplorerProps } from "./Explorer";
import { createPathMarks, PendingShareMarks } from "./pendingShareMarks";
import { buildTree } from "./path-tree";
import { basenameOf } from "../path";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { parseTab } from "./workbenchState";
import { useWorkspaceListing } from "../shell/useWorkspaceListing";
import { indexFileListing } from "./file-listing-index";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";

// Real implementations, spied: every TreeRow render names its row through
// basenameOf or fileDisplayName, so their call count shows which rows actually re-rendered (the
// chatFileMentions precedent). The fixtures keep every other caller of either
// quiet — no open editors, no pins, no inline edit, no delete dialog — so a
// delta is TreeRow renders and nothing else.
vi.mock("./path-tree", { spy: true });
vi.mock("../path", { spy: true });
vi.mock("@dohc/workspace-contracts/kinds", { spy: true });
vi.mock("./workbenchState", { spy: true });
vi.mock("./file-listing-index", { spy: true });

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

function rowNameCalls(): number {
  return vi.mocked(basenameOf).mock.calls.length + vi.mocked(fileDisplayName).mock.calls.length;
}

describe("Explorer render cost", () => {
  it("keeps listing indexes and the tree through equal revalidation and activity replies", async () => {
    const previousBridge = window.dohcDesktop;
    const listWorkspaceFiles = vi.fn();
    window.dohcDesktop = { listWorkspaceFiles } as unknown as DohcDesktopBridge;
    const props = explorerProps();
    let listing!: ReturnType<typeof useWorkspaceListing>;
    function Host() {
      listing = useWorkspaceListing(props.workspaceId);
      return (
        <Explorer
          {...props}
          files={listing.files}
          folders={listing.folders}
          listingRequest={listing.fileListingCommit?.request ?? 0}
        />
      );
    }
    try {
      render(<Host />);
      const costs: Array<{ indexes: number; trees: number }> = [];
      for (const cached of [true, false, true, true]) {
        listWorkspaceFiles.mockResolvedValueOnce({
          visibility: { status: "ready", rules: [] },
          files: LARGE_FILE_PATHS.map((path) => ({ path, kind: "file" })),
          folders: [],
          ...(cached ? { cached: true } : {}),
        });
        const indexes = vi.mocked(indexFileListing).mock.calls.length;
        const trees = vi.mocked(buildTree).mock.calls.length;
        await act(async () => {
          await listing.refreshFiles(cached ? { allowCached: true } : {});
        });
        costs.push({
          indexes: vi.mocked(indexFileListing).mock.calls.length - indexes,
          trees: vi.mocked(buildTree).mock.calls.length - trees,
        });
        expect(listing.filesRevalidated).toBe(!cached);
      }
      expect(costs).toEqual([
        { indexes: 1, trees: 1 },
        { indexes: 0, trees: 0 },
        { indexes: 0, trees: 0 },
        { indexes: 0, trees: 0 },
      ]);
      // The last answer matched the shown cached listing, so the commit the
      // Explorer settles on stays at the third request.
      expect(listing.fileListingCommit?.request).toBe(3);
      expect(listing.listingsSettled).toBe(4);
      // A request the Explorer waits on commits even when nothing changed.
      listWorkspaceFiles.mockResolvedValueOnce({
        visibility: { status: "ready", rules: [] },
        files: LARGE_FILE_PATHS.map((path) => ({ path, kind: "file" })),
        folders: [],
        cached: true,
      });
      await act(async () => {
        const answered = listing.refreshFiles({ allowCached: true });
        expect(listing.newestFilesRequest()).toBe(5);
        await answered;
      });
      expect(listing.fileListingCommit?.request).toBe(5);
      expect(screen.getAllByTestId("tree-row").length).toBeGreaterThan(0);
    } finally {
      window.dohcDesktop = previousBridge;
    }
  });

  it("keeps the same tree for a same-listing rerender", () => {
    const props = explorerProps();
    const view = render(<Explorer {...props} />);

    expect(vi.mocked(buildTree)).toHaveBeenCalledTimes(1);
    view.rerender(<Explorer {...props} onRefresh={vi.fn()} />);
    expect(vi.mocked(buildTree)).toHaveBeenCalledTimes(1);
  });

  it("keeps EditorTabs out of an unrelated host re-render", () => {
    const props = {
      groupId: "group-1",
      groupNumber: 1,
      tabs: [{ path: "a.md" }],
      activeTab: "a.md",
      activeTabDirty: false,
      recoveryPaths: new Set<string>(),
      onActivate: vi.fn(),
      onClose: vi.fn(),
      onContextMenu: vi.fn(),
      onMove: vi.fn(),
      onMoveToGroup: vi.fn(),
      onCreateGroupRight: vi.fn(),
    };
    function Host() {
      const [, setTick] = useState(0);
      return (
        <>
          <button data-testid="bump" onClick={() => setTick((tick) => tick + 1)} />
          <EditorTabs {...props} />
        </>
      );
    }
    render(<Host />);
    const calls = vi.mocked(parseTab).mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("bump"));
    expect(vi.mocked(parseTab)).toHaveBeenCalledTimes(calls);
  });

  it("re-renders only the rows a selection change touches", () => {
    render(<Explorer {...explorerProps()} />);
    const baseline = rowNameCalls();

    fireEvent.click(rowButton("b.md"));
    expect(rowNameCalls()).toBe(baseline + 2);

    fireEvent.click(rowButton("d.md"));
    expect(rowNameCalls()).toBe(baseline + 4);
  });

  it("re-renders only the row whose pending-share mark changes, in a large tree", () => {
    const marks = createPathMarks();
    render(
      <PendingShareMarks.Provider value={marks}>
        <Explorer
          {...explorerProps({
            files: LARGE_FILE_PATHS.map((path) => ({ path, kind: "file" as const })),
          })}
        />
      </PendingShareMarks.Provider>,
    );
    const baseline = rowNameCalls();
    act(() => marks.set(["file-0003.md"], []));
    expect(rowNameCalls()).toBe(baseline + 1);
    act(() => marks.set(["file-0003.md"], []));
    expect(rowNameCalls()).toBe(baseline + 1);
    act(() => marks.set([], []));
    expect(rowNameCalls()).toBe(baseline + 2);
  });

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

  it("recomputes virtual rows when the Collections band above the tree changes height", () => {
    const observed: { callback: () => void; targets: Element[] }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        targets: Element[] = [];
        constructor(callback: () => void) {
          observed.push({ callback, targets: this.targets });
        }
        observe(target: Element) {
          this.targets.push(target);
        }
        disconnect() {}
      },
    );
    try {
      render(
        <Explorer
          {...explorerProps({
            files: LARGE_FILE_PATHS.map((path) => ({ path, kind: "file" as const })),
          })}
        />,
      );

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
      // The band's height pushes the tree down within the scroller.
      let bandHeight = 0;
      vi.spyOn(list, "getBoundingClientRect").mockImplementation(() => {
        const top = -2_800 + bandHeight;
        return {
          x: 0,
          y: top,
          top,
          right: 280,
          bottom: top + 14_000,
          left: 0,
          width: 280,
          height: 14_000,
          toJSON: () => ({}),
        };
      });
      fireEvent.scroll(container);

      expect(document.body.contains(rowButton("file-0100.md"))).toBe(true);
      expect(
        screen.queryAllByTestId("tree-row").some((row) => row.dataset.path === "file-0080.md"),
      ).toBe(false);

      const band = container.firstElementChild!;
      const observer = observed.find((each) => each.targets.includes(band));
      expect(observer?.targets).toContain(container);
      bandHeight = 532;
      act(() => observer!.callback());

      expect(document.body.contains(rowButton("file-0080.md"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a virtualized drag origin mounted until the gesture ends", async () => {
    render(
      <Explorer
        {...explorerProps({
          files: LARGE_FILE_PATHS.map((path) => ({ path, kind: "file" as const })),
        })}
      />,
    );

    const origin = rowButton("file-0001.md");
    fireEvent.dragStart(origin, {
      dataTransfer: { effectAllowed: "none", setData: vi.fn() },
    });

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

    expect(document.body.contains(origin)).toBe(true);
    fireEvent.dragEnd(origin);
    await waitFor(() => {
      expect(
        screen.queryAllByTestId("tree-row").some((row) => row.dataset.path === "file-0001.md"),
      ).toBe(false);
    });
  });

  it("moves keyboard focus to an unmounted End target", async () => {
    render(
      <Explorer
        {...explorerProps({
          files: LARGE_FILE_PATHS.map((path) => ({ path, kind: "file" as const })),
        })}
      />,
    );

    fireEvent.click(rowButton("file-0000.md"));
    fireEvent.keyDown(screen.getByTestId("file-tree"), { key: "End" });

    await waitFor(() => {
      const last = rowButton("file-0499.md");
      expect(document.activeElement).toBe(last);
      expect(last.getAttribute("tabindex")).toBe("0");
      expect(last.getAttribute("aria-posinset")).toBe("500");
    });
    expect(screen.getAllByTestId("tree-row").length).toBeLessThanOrEqual(64);
  });

  it("keeps a root create row reachable while the large tree is windowed", async () => {
    const props = explorerProps({
      files: LARGE_FILE_PATHS.map((path) => ({ path, kind: "file" as const })),
    });
    const view = render(<Explorer {...props} />);

    view.rerender(<Explorer {...props} newFolderRequest={1} />);

    const input = await screen.findByTestId("tree-edit-input");
    expect(input.getAttribute("aria-label")).toBe("New folder name");
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByTestId("tree-row").length).toBeLessThanOrEqual(64);
  });
});
