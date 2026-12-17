// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../../../desktop/src/ipc/bridgeContract";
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
    listed: true,
    files: [
      { path: "notes.md", kind: "file" },
      { path: "plan.md", kind: "file" },
      { path: "drafts/old.md", kind: "file" },
    ],
    folders: ["drafts"],
    editorGroups: [{ id: "group-1", tabs: [], activeTab: null, size: 1 }],
    activeEditorGroup: "group-1",
    shareView: null,
    expandedFolders: ["drafts"],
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

function row(path: string): HTMLElement {
  const found = screen.getAllByTestId("tree-row").find((each) => each.dataset.path === path);
  if (!found) throw new Error(`no tree row for ${path}`);
  return found;
}

const moving = () => ({
  effectAllowed: "move",
  dropEffect: "move",
  files: [],
  types: [],
  setData: vi.fn(),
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
  });
});
