// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import { Explorer, type ExplorerProps } from "./Explorer";

const moveWorkspacePath = vi.fn();

// jsdom has no DragEvent, so a drag event would carry no pointer position.
class PointerDragEvent extends MouseEvent {}

beforeEach(() => {
  vi.stubGlobal("DragEvent", PointerDragEvent);
  Element.prototype.scrollIntoView = vi.fn();
  moveWorkspacePath.mockImplementation(async (payload: { toPath: string }) => ({
    path: payload.toPath,
    operationId: "dohc-operation:11111111-1111-4111-8111-111111111111",
    undo: { available: true },
  }));
  window.dohcDesktop = { platform: "win32", moveWorkspacePath } as unknown as DohcDesktopBridge;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function explorerProps(overrides: Partial<ExplorerProps> = {}): ExplorerProps {
  return {
    workspaceId: "workspace-a",
    mode: "files",
    onModeChange: vi.fn(),
    listed: true,
    files: [
      { path: "notes.md", kind: "file" },
      { path: "plan.md", kind: "file" },
      { path: "drafts/old.md", kind: "file" },
    ],
    folders: ["drafts"],
    editorGroups: [{ id: "group-1", tabs: [], activeTab: null, size: 1 }],
    activeEditorGroup: "group-1",
    dirtyPaths: new Set(),
    shareView: null,
    recoveryPaths: new Set(),
    expandedFolders: ["drafts"],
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

function row(path: string): HTMLElement {
  const found = screen.getAllByTestId("tree-row").find((each) => each.dataset.path === path);
  if (!found) throw new Error(`no tree row for ${path}`);
  return found;
}

function words(): string | null {
  return screen.queryByTestId("explorer-drop-words")?.textContent ?? null;
}

const moving = () => ({
  effectAllowed: "move",
  dropEffect: "move",
  files: [],
  types: [],
  setData: vi.fn(),
});

describe("Explorer drop look", () => {
  it("names where a drag lands beside the pointer, and why it cannot land", () => {
    render(<Explorer {...explorerProps()} />);
    const dataTransfer = moving();
    fireEvent.dragStart(row("notes.md"), { dataTransfer });
    fireEvent.dragOver(row("drafts"), { dataTransfer, clientX: 100, clientY: 50 });
    expect(words()).toBe("Move to drafts");
    expect(screen.getByTestId("explorer-drop-words").style.transform).toBe(
      "translate(114px, 70px)",
    );
    // Over a file, its folder lights and is named.
    fireEvent.dragOver(row("drafts/old.md"), { dataTransfer });
    expect(words()).toBe("Move to drafts");
    expect(row("drafts").dataset.dropState).toBe("move");
    expect(row("drafts/old.md").dataset.dropState).toBe("move");
    fireEvent.dragOver(row("plan.md"), { dataTransfer });
    expect(words()).toBe("Already in Files");
    // Over the row being dragged, nothing is said.
    fireEvent.dragOver(row("notes.md"), { dataTransfer });
    expect(words()).toBeNull();
    fireEvent.dragEnd(row("notes.md"), { dataTransfer });

    fireEvent.dragStart(row("drafts"), { dataTransfer });
    fireEvent.dragOver(row("drafts/old.md"), { dataTransfer });
    expect(words()).toBe("A folder can't go inside itself");
    expect(row("drafts").dataset.dropState).toBe("blocked");
    expect(row("drafts/old.md").dataset.dropState).toBeUndefined();
    fireEvent.dragEnd(row("drafts"), { dataTransfer });
    expect(words()).toBeNull();
  });

  it("says nothing over a dragged row when other rows are dragged with it", () => {
    render(<Explorer {...explorerProps()} />);
    fireEvent.click(row("drafts"), { ctrlKey: true });
    fireEvent.click(row("drafts/old.md"), { ctrlKey: true });
    fireEvent.click(row("notes.md"), { ctrlKey: true });
    const dataTransfer = moving();
    fireEvent.dragStart(row("drafts/old.md"), { dataTransfer });
    fireEvent.dragOver(row("drafts/old.md"), { dataTransfer });
    expect(words()).toBeNull();
    expect(row("drafts").dataset.dropState).toBeUndefined();
    fireEvent.dragOver(row("drafts"), { dataTransfer });
    expect(words()).toBeNull();
    expect(row("drafts").dataset.dropState).toBeUndefined();
  });

  it("puts the words above the pointer at the window's bottom edge", () => {
    render(<Explorer {...explorerProps()} />);
    const dataTransfer = moving();
    fireEvent.dragStart(row("notes.md"), { dataTransfer });
    fireEvent.dragOver(row("drafts"), { dataTransfer, clientX: 100, clientY: window.innerHeight });
    expect(screen.getByTestId("explorer-drop-words").style.transform).toBe(
      `translate(114px, ${window.innerHeight - 8}px)`,
    );
  });

  it("keeps the words inside the window, measured after they change", () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return (this.textContent?.length ?? 0) * 10;
    });
    render(<Explorer {...explorerProps()} />);
    const placed = () => screen.getByTestId("explorer-drop-words").style.transform;
    const dataTransfer = moving();
    fireEvent.dragStart(row("notes.md"), { dataTransfer });
    // "Move to drafts" fits right of the pointer; the longer "Already in Files" does not.
    const x = window.innerWidth - 164;
    fireEvent.dragOver(row("drafts"), { dataTransfer, clientX: x, clientY: 50 });
    expect(placed()).toBe(`translate(${x + 14}px, 70px)`);
    fireEvent.dragOver(row("plan.md"), { dataTransfer, clientX: x, clientY: 50 });
    expect(placed()).toBe(`translate(${x - 14 - 160}px, 70px)`);
    vi.stubGlobal("innerWidth", 120);
    fireEvent.dragOver(row("plan.md"), { dataTransfer, clientX: 100, clientY: 50 });
    expect(placed()).toBe("translate(8px, 70px)");
  });

  it("outlines the whole tree when a drag would land at the top level, not when it is already there", () => {
    render(<Explorer {...explorerProps()} />);
    const tree = screen.getByTestId("file-tree");
    const dataTransfer = moving();
    fireEvent.dragStart(row("drafts/old.md"), { dataTransfer });
    fireEvent.dragOver(tree, { dataTransfer });
    expect(tree.classList.contains("outline-2")).toBe(true);
    expect(words()).toBe("Move to Files");
    fireEvent.dragEnd(row("drafts/old.md"), { dataTransfer });

    fireEvent.dragStart(row("notes.md"), { dataTransfer });
    fireEvent.dragOver(tree, { dataTransfer });
    expect(tree.classList.contains("outline-2")).toBe(false);
    expect(words()).toBe("Already in Files");
  });

  it("names an import from outside dohc", () => {
    render(<Explorer {...explorerProps()} />);
    const dataTransfer = { dropEffect: "copy", files: [], types: ["Files"] };
    fireEvent.dragOver(row("drafts"), { dataTransfer });
    expect(words()).toBe("Import to drafts");
  });
});

describe("Explorer move landing", () => {
  it("opens the folder a move lands in, washes the moved row once and focuses it without selecting", async () => {
    const props = explorerProps({ expandedFolders: [] });
    const { rerender } = render(<Explorer {...props} />);
    const dataTransfer = moving();
    fireEvent.dragStart(row("notes.md"), { dataTransfer });
    fireEvent.dragOver(row("drafts"), { dataTransfer });
    fireEvent.drop(row("drafts"), { dataTransfer });
    await waitFor(() => expect(props.onSetFolderExpanded).toHaveBeenCalledWith("drafts", true));
    rerender(<Explorer {...props} expandedFolders={["drafts"]} />);
    const landed = row("drafts/notes.md");
    expect(landed.classList.contains("dohc-target-flash")).toBe(true);
    expect(landed.getAttribute("aria-selected")).toBe("false");
    await waitFor(() => expect(document.activeElement).toBe(landed));
    await waitFor(() => expect(landed.classList.contains("dohc-target-flash")).toBe(false), {
      timeout: 2000,
    });
    expect(props.onModeChange).not.toHaveBeenCalled();
  });

  it("scrolls a landed row in a long list into view without taking focus from the editor", async () => {
    const pages = Array.from({ length: 250 }, (_, index) => ({
      path: `a/p${String(index).padStart(3, "0")}.md`,
      kind: "file" as const,
    }));
    const props = explorerProps({
      files: [...pages, { path: "b/zz.md", kind: "file" }],
      folders: ["a", "b"],
      expandedFolders: ["b"],
    });
    const { rerender } = render(
      <>
        <input data-testid="editor" />
        <Explorer {...props} />
      </>,
    );
    const editor = screen.getByTestId("editor");
    editor.focus();
    const dataTransfer = moving();
    fireEvent.dragStart(row("b/zz.md"), { dataTransfer });
    fireEvent.dragOver(row("a"), { dataTransfer });
    fireEvent.drop(row("a"), { dataTransfer });
    await waitFor(() => expect(props.onSetFolderExpanded).toHaveBeenCalledWith("a", true));
    rerender(
      <>
        <input data-testid="editor" />
        <Explorer {...props} expandedFolders={["a", "b"]} />
      </>,
    );
    await waitFor(() =>
      expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(row("a/zz.md")),
    );
    expect(row("a/zz.md").classList.contains("dohc-target-flash")).toBe(true);
    expect(document.activeElement).toBe(editor);
  });

  it("washes nothing when the move is refused", async () => {
    moveWorkspacePath.mockRejectedValueOnce(new Error("disk full"));
    const props = explorerProps();
    render(<Explorer {...props} />);
    const dataTransfer = moving();
    fireEvent.dragStart(row("notes.md"), { dataTransfer });
    fireEvent.dragOver(row("drafts"), { dataTransfer });
    fireEvent.drop(row("drafts"), { dataTransfer });
    await waitFor(() => expect(props.onError).toHaveBeenCalled());
    expect(document.querySelector(".dohc-target-flash")).toBeNull();
  });

  it("washes a page moved in Home and stays in Home", async () => {
    const props = explorerProps({ mode: "home" });
    render(<Explorer {...props} />);
    const homeRow = (path: string) =>
      screen.getAllByTestId("home-row").find((each) => each.dataset.path === path)!;
    const dataTransfer = moving();
    fireEvent.dragStart(homeRow("notes.md"), { dataTransfer });
    fireEvent.dragOver(homeRow("drafts"), { dataTransfer });
    expect(words()).toBe("Move to drafts");
    fireEvent.drop(homeRow("drafts"), { dataTransfer });
    await waitFor(() =>
      expect(
        homeRow("drafts/notes.md").parentElement!.classList.contains("dohc-target-flash"),
      ).toBe(true),
    );
    expect(props.onModeChange).not.toHaveBeenCalled();
  });

  it("opens Pages when a move lands while Pages is closed", async () => {
    let finish = () => {};
    moveWorkspacePath.mockImplementationOnce(
      (payload: { toPath: string }) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              path: payload.toPath,
              operationId: "dohc-operation:11111111-1111-4111-8111-111111111111",
              undo: { available: true },
            });
        }),
    );
    render(<Explorer {...explorerProps({ mode: "home" })} />);
    const homeRow = (path: string) =>
      screen.queryAllByTestId("home-row").find((each) => each.dataset.path === path);
    const dataTransfer = moving();
    fireEvent.dragStart(homeRow("notes.md")!, { dataTransfer });
    fireEvent.dragOver(homeRow("drafts")!, { dataTransfer });
    fireEvent.drop(homeRow("drafts")!, { dataTransfer });
    await waitFor(() => expect(moveWorkspacePath).toHaveBeenCalled());
    const toggle = screen.getByTestId("explorer-pages-toggle");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    finish();
    await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("true"));
    expect(homeRow("drafts/notes.md")!.parentElement!.classList.contains("dohc-target-flash")).toBe(
      true,
    );
  });

  it("brings a page landed far down Home's long Pages list into view and washes it", async () => {
    const pages = Array.from({ length: 250 }, (_, index) => ({
      path: `a/p${String(index).padStart(3, "0")}.md`,
      kind: "file" as const,
    }));
    const props = explorerProps({
      mode: "home",
      files: [...pages, { path: "b/zz.md", kind: "file" }],
      folders: ["a", "b"],
      expandedFolders: ["b"],
    });
    const { rerender } = render(<Explorer {...props} />);
    const homeRow = (path: string) =>
      screen.getAllByTestId("home-row").find((each) => each.dataset.path === path);
    const dataTransfer = moving();
    fireEvent.dragStart(homeRow("b/zz.md")!, { dataTransfer });
    fireEvent.dragOver(homeRow("a")!, { dataTransfer });
    fireEvent.drop(homeRow("a")!, { dataTransfer });
    await waitFor(() => expect(props.onSetFolderExpanded).toHaveBeenCalledWith("a", true));
    rerender(<Explorer {...props} expandedFolders={["a", "b"]} />);
    await waitFor(() => expect(homeRow("a/zz.md")).toBeDefined());
    const landed = homeRow("a/zz.md")!;
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(landed);
    expect(landed.parentElement!.classList.contains("dohc-target-flash")).toBe(true);
  });
});
