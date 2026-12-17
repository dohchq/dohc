// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../../../desktop/src/ipc/bridgeContract";
import { Explorer, type ExplorerProps } from "./Explorer";

const moveWorkspacePath = vi.fn();
const readExplorerMenu = vi.fn();
const createWorkspaceFile = vi.fn();
const createWorkspaceFolder = vi.fn();

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  moveWorkspacePath.mockResolvedValue({ path: "" });
  readExplorerMenu.mockResolvedValue([]);
  window.dohcDesktop = {
    moveWorkspacePath,
    readExplorerMenu,
    createWorkspaceFile,
    createWorkspaceFolder,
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
      { path: "hello.m", kind: "file" },
      { path: "notes.md", kind: "file" },
      { path: "LICENSE", kind: "file" },
      { path: "report.csv", kind: "file" },
      { path: "archive.tar.gz", kind: "file" },
    ],
    folders: ["drafts"],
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

async function beginRename(path: string): Promise<HTMLElement> {
  const row = screen
    .getAllByTestId("tree-row")
    .find((candidate) => candidate.dataset.path === path);
  if (!row) throw new Error(`no tree row for ${path}`);
  fireEvent.click(row);
  fireEvent.keyDown(row, { key: "F2" });
  return await screen.findByTestId("tree-edit-input");
}

async function renameTo(path: string, name: string): Promise<void> {
  const input = await beginRename(path);
  fireEvent.change(input, { target: { value: name } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("Explorer rename", () => {
  it.each(["a?b", "CON", "NUL.md", "tail.", "tail ", "a".repeat(253)])(
    "keeps the refused Windows name %s beside its error",
    async (name) => {
      window.dohcDesktop!.platform = "win32";
      const props = { ...explorerProps(), onBeginChanges: vi.fn() };
      render(<Explorer {...props} />);
      const input = await beginRename("notes.md");
      fireEvent.change(input, { target: { value: name } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.blur(input);
      expect(screen.getByRole("alert").textContent).toBeTruthy();
      expect((screen.getByTestId("tree-edit-input") as HTMLInputElement).value).toBe(name);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
      expect(input.classList.contains("border-danger")).toBe(true);
      expect(moveWorkspacePath).not.toHaveBeenCalled();
      expect(props.onBeginChanges).not.toHaveBeenCalled();
      expect(props.onError).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: "valid" } });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(input.hasAttribute("aria-invalid")).toBe(false);
      expect(input.classList.contains("border-danger")).toBe(false);
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(moveWorkspacePath).toHaveBeenCalledOnce());
    },
  );

  it("validates a Windows new folder inline before mutation", async () => {
    window.dohcDesktop!.platform = "win32";
    render(<Explorer {...explorerProps()} newFolderRequest={1} />);
    const input = await screen.findByTestId("tree-edit-input");
    fireEvent.change(input, { target: { value: "a?b" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toBe(
      "A name cannot contain a question mark (?). Remove it.",
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.classList.contains("border-danger")).toBe(true);
    expect((input as HTMLInputElement).value).toBe("a?b");
    expect(createWorkspaceFile).not.toHaveBeenCalled();
    expect(createWorkspaceFolder).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("tree-edit-input")).toBeNull();
  });

  it("keeps renaming through an Enter or Escape that an input method owns", async () => {
    render(<Explorer {...explorerProps()} />);
    const input = await beginRename("report.csv");
    fireEvent.change(input, { target: { value: "旅" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    await act(async () => {});
    expect(screen.getByTestId("tree-edit-input")).toBe(input);
    expect(moveWorkspacePath).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(moveWorkspacePath).toHaveBeenCalledWith(
        expect.objectContaining({ fromPath: "report.csv", toPath: "旅.csv" }),
      ),
    );
  });

  it("keeps a page a page when its new name has a dot", async () => {
    render(<Explorer {...explorerProps()} />);
    await renameTo("notes.md", "Release v1.2 notes");
    await waitFor(() =>
      expect(moveWorkspacePath).toHaveBeenCalledWith({
        workspaceId: "workspace-1",
        fromPath: "notes.md",
        toPath: "Release v1.2 notes.md",
      }),
    );
  });

  it.each([
    ["..", 'A name cannot be "..". Choose another name.'],
    ["drafts/../x", 'A name cannot be "..". Choose another name.'],
    ["CLASH", '"CLASH" already exists. Choose another name.'],
    ["drafts", '"drafts" already exists. Choose another name.'],
    ["notes.txt", "A page keeps its .md ending. Choose a name without another ending."],
  ])("keeps the typed name %s open beside its error", async (name, message) => {
    const props = {
      ...explorerProps(),
      files: [...explorerProps().files, { path: "clash.md", kind: "file" as const }],
      folders: ["drafts", "drafts.md"],
      onBeginChanges: vi.fn(),
    };
    render(<Explorer {...props} />);
    const input = await beginRename("notes.md");
    fireEvent.change(input, { target: { value: name } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toBe(message);
    expect((screen.getByTestId("tree-edit-input") as HTMLInputElement).value).toBe(name);
    expect(moveWorkspacePath).not.toHaveBeenCalled();
    expect(props.onBeginChanges).not.toHaveBeenCalled();
    expect(props.onError).not.toHaveBeenCalled();
  });

  it("lets a rename change only the case of its own name", async () => {
    render(<Explorer {...explorerProps()} />);
    await renameTo("notes.md", "Notes");
    await waitFor(() =>
      expect(moveWorkspacePath).toHaveBeenCalledWith(
        expect.objectContaining({ fromPath: "notes.md", toPath: "Notes.md" }),
      ),
    );
  });

  it("gives a new name without an extension the file's own extension", async () => {
    render(<Explorer {...explorerProps()} />);
    await renameTo("report.csv", "summary");
    await waitFor(() =>
      expect(moveWorkspacePath).toHaveBeenCalledWith({
        workspaceId: "workspace-1",
        fromPath: "report.csv",
        toPath: "summary.csv",
      }),
    );
    await waitFor(() =>
      expect((document.activeElement as HTMLElement).dataset.path).toBe("summary.csv"),
    );
  });
});

it("returns to the original row when a rename fails", async () => {
  moveWorkspacePath.mockRejectedValueOnce(new Error("Rename failed"));
  const props = explorerProps();
  render(<Explorer {...props} />);
  await renameTo("hello.m", "renamed.md");
  await waitFor(() => expect(props.onError).toHaveBeenCalled());
  await waitFor(() => expect((document.activeElement as HTMLElement).dataset.path).toBe("hello.m"));
});
