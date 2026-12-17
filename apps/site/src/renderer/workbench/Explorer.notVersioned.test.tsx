// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../../../desktop/src/ipc/bridgeContract";
import { Explorer, type ExplorerProps } from "./Explorer";
import { createNotVersionedMarks, NotVersionedMarks } from "./notVersionedMarks";

const moveWorkspacePath = vi.fn();
const deleteWorkspacePath = vi.fn();
const readExplorerMenu = vi.fn();

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  moveWorkspacePath.mockResolvedValue({ path: "" });
  deleteWorkspacePath.mockResolvedValue({ trashed: true });
  readExplorerMenu.mockResolvedValue([]);
  window.dohcDesktop = {
    moveWorkspacePath,
    deleteWorkspacePath,
    readExplorerMenu,
  } as unknown as DohcDesktopBridge;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function explorerProps(): ExplorerProps {
  return {
    workspaceId: "workspace-1",
    listed: true,
    files: [
      { path: "clip.mp4", kind: "file" },
      { path: "notes.md", kind: "file" },
    ],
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
  };
}

function renderExplorer(marked: string[]) {
  const marks = createNotVersionedMarks();
  marks.set(marked);
  const props = explorerProps();
  render(
    <NotVersionedMarks.Provider value={marks}>
      <Explorer {...props} />
    </NotVersionedMarks.Provider>,
  );
  return { marks, props };
}

const row = (path: string) =>
  screen.getAllByTestId("tree-row").find((candidate) => candidate.dataset.path === path)!;

async function renameTo(path: string, name: string) {
  fireEvent.click(row(path));
  fireEvent.keyDown(row(path), { key: "F2" });
  const input = await screen.findByTestId("tree-edit-input");
  fireEvent.change(input, { target: { value: name } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("Explorer, in a version, for files it does not track", () => {
  it("asks before a delete, then deletes", async () => {
    renderExplorer(["clip.mp4"]);
    fireEvent.click(row("clip.mp4"));
    fireEvent.keyDown(row("clip.mp4"), { key: "Delete" });
    const dialog = await screen.findByTestId("not-versioned-confirm");
    expect(dialog.textContent).toContain("Delete clip.mp4 from Main too?");
    expect(deleteWorkspacePath).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("confirm-not-versioned"));
    await waitFor(() =>
      expect(deleteWorkspacePath).toHaveBeenCalledWith({
        workspaceId: "workspace-1",
        relativePath: "clip.mp4",
        confirmNotVersioned: true,
      }),
    );
  });

  it("asks when main refuses a file the marks had not caught, then runs it again", async () => {
    const { props } = renderExplorer([]);
    moveWorkspacePath.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'desktop:move-workspace-path': NotVersionedError: This change also happens in Main, because notes.md isn't versioned.\nnotes.md",
      ),
    );
    await renameTo("notes.md", "renamed.md");
    const dialog = await screen.findByTestId("not-versioned-confirm");
    expect(dialog.textContent).toContain("Rename notes.md in Main too?");
    expect(props.onError).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("confirm-not-versioned"));
    await waitFor(() =>
      expect(moveWorkspacePath).toHaveBeenLastCalledWith({
        workspaceId: "workspace-1",
        fromPath: "notes.md",
        toPath: "renamed.md",
        confirmNotVersioned: true,
      }),
    );
  });
});

it("pressing Delete again asks once, and a question never follows the person to another workspace", async () => {
  const marks = createNotVersionedMarks();
  marks.set(["clip.mp4"]);
  const props = explorerProps();
  const { rerender } = render(
    <NotVersionedMarks.Provider value={marks}>
      <Explorer {...props} />
    </NotVersionedMarks.Provider>,
  );
  fireEvent.click(row("clip.mp4"));
  fireEvent.keyDown(row("clip.mp4"), { key: "Delete" });
  fireEvent.keyDown(row("clip.mp4"), { key: "Delete" });
  fireEvent.click(await screen.findByTestId("cancel-not-versioned"));
  await waitFor(() => expect(screen.queryByTestId("not-versioned-confirm")).toBeNull());

  fireEvent.keyDown(row("clip.mp4"), { key: "Delete" });
  await screen.findByTestId("not-versioned-confirm");
  rerender(
    <NotVersionedMarks.Provider value={marks}>
      <Explorer {...props} workspaceId="workspace-2" />
    </NotVersionedMarks.Provider>,
  );
  await waitFor(() => expect(screen.queryByTestId("not-versioned-confirm")).toBeNull());
  expect(deleteWorkspacePath).not.toHaveBeenCalled();
});

describe("Explorer, for a move main says may change who can see the item", () => {
  const accessRefusal = () =>
    new Error(
      "Error invoking remote method 'desktop:move-workspace-path': AccessChangeError: Moving draft.md into team may change who can see it. People who could read it may keep a copy.",
    );
  function renderWithTeam() {
    const props = {
      ...explorerProps(),
      files: [{ path: "draft.md", kind: "file" as const }],
      folders: ["team"],
    };
    render(<Explorer {...props} />);
    return props;
  }
  function dragInto(path: string, folder: string) {
    const dataTransfer = {
      effectAllowed: "move",
      dropEffect: "move",
      files: [],
      types: [],
      setData: vi.fn(),
    };
    fireEvent.dragStart(row(path), { dataTransfer });
    fireEvent.dragOver(row(folder), { dataTransfer });
    fireEvent.drop(row(folder), { dataTransfer });
  }

  it("moves once the person agrees, telling main they did", async () => {
    const props = renderWithTeam();
    moveWorkspacePath.mockRejectedValueOnce(accessRefusal());
    dragInto("draft.md", "team");
    fireEvent.click(await screen.findByTestId("confirm-access-change"));
    await waitFor(() =>
      expect(moveWorkspacePath).toHaveBeenLastCalledWith({
        workspaceId: "workspace-1",
        fromPath: "draft.md",
        toPath: "team/draft.md",
        confirmAccessChange: true,
      }),
    );
    expect(props.onError).not.toHaveBeenCalled();
  });
});
