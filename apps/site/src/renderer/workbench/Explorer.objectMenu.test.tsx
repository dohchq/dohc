// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DohcDesktopBridge,
  ExplorerMenuEntry,
} from "../../../../desktop/src/ipc/bridgeContract";
import { Explorer, type ExplorerProps } from "./Explorer";
import { EDIT_HISTORY_EVENTS } from "../../../../desktop/src/ipc/channels";

const RENAME: ExplorerMenuEntry = { kind: "item", label: "Rename", id: "rename" };
const DELETE: ExplorerMenuEntry = { kind: "item", label: "Delete", id: "delete" };
const PIN: ExplorerMenuEntry = { kind: "item", label: "Pin", id: "pin" };
const EXPORT: ExplorerMenuEntry = { kind: "item", label: "Export as zip…", id: "export-zip" };
const REVEAL: ExplorerMenuEntry = {
  kind: "item",
  label: "Show in File Explorer",
  id: "open-externally",
};
const SEPARATOR: ExplorerMenuEntry = { kind: "separator" };

const RENAMED = "dohc-operation:11111111-1111-4111-8111-111111111111";
const DELETED = "dohc-operation:22222222-2222-4222-8222-222222222222";

const bridge = {
  readExplorerMenu: vi.fn(),
  revealExplorerPath: vi.fn(),
  moveWorkspacePath: vi.fn(),
  deleteWorkspacePath: vi.fn(),
  undoHistoryOperation: vi.fn(),
  exportWorkspaceZip: vi.fn(),
};

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  bridge.readExplorerMenu.mockResolvedValue([RENAME, DELETE, SEPARATOR, PIN, EXPORT, REVEAL]);
  bridge.revealExplorerPath.mockResolvedValue(undefined);
  bridge.exportWorkspaceZip.mockResolvedValue({ path: null });
  bridge.moveWorkspacePath.mockImplementation(async (payload: { toPath: string }) => ({
    path: payload.toPath,
    operationId: RENAMED,
    undo: { available: true },
  }));
  bridge.deleteWorkspacePath.mockResolvedValue({
    trashed: true,
    operationId: DELETED,
    undo: { available: true },
  });
  bridge.undoHistoryOperation.mockResolvedValue({
    ok: true,
    tracked: { state: "restored", momentCount: 1 },
    restored: [],
    remaining: [],
  });
  window.dohcDesktop = { platform: "win32", ...bridge } as unknown as DohcDesktopBridge;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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

function row(path: string): HTMLElement {
  const found = screen
    .getAllByTestId("tree-row")
    .find((candidate) => candidate.dataset.path === path);
  if (!found) throw new Error(`no tree row for ${path}`);
  return found;
}

function labels(): (string | null | undefined)[] {
  return screen
    .getAllByRole("menuitem")
    .map(
      (item) =>
        [...item.children].find((child) => child.tagName === "SPAN" && child.textContent)
          ?.textContent,
    );
}

async function renameTo(path: string, name: string): Promise<void> {
  fireEvent.click(row(path));
  fireEvent.keyDown(row(path), { key: "F2" });
  const input = await screen.findByTestId("tree-edit-input");
  fireEvent.change(input, { target: { value: name } });
  fireEvent.keyDown(input, { key: "Enter" });
}

async function noticeWithUndo(props: ExplorerProps, message: string): Promise<() => void> {
  await waitFor(() => expect(props.onNotice).toHaveBeenCalledWith(message, expect.any(Function)));
  return vi.mocked(props.onNotice).mock.calls.find(([text]) => text === message)![1]!;
}

describe("the Explorer's menu", () => {
  it("asks main about what was right-clicked and draws only the entries main returned", async () => {
    bridge.readExplorerMenu.mockResolvedValue([RENAME, SEPARATOR, EXPORT]);
    render(<Explorer {...explorerProps({ pinned: ["notes.md"] })} />);
    fireEvent.contextMenu(row("notes.md"), { clientX: 30, clientY: 40 });

    const menu = await screen.findByRole("menu", { name: "notes.md" });
    expect(bridge.readExplorerMenu).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      path: "notes.md",
      kind: "file",
      surface: "files",
      pinned: true,
    });
    expect(labels()).toEqual(["Rename", "Export as zip…"]);
    for (const item of screen.getAllByRole("menuitem"))
      expect(item.querySelector("svg")).not.toBeNull();
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    expect(menu.style.left).toBe("30px");
    expect(menu.style.top).toBe("40px");
    expect(screen.getByRole("menuitem", { name: "Rename" }).getAttribute("aria-keyshortcuts")).toBe(
      "F2",
    );
  });

  it("runs each pick through its own operation, which main checks again", async () => {
    const user = userEvent.setup();
    const props = explorerProps();
    render(<Explorer {...props} />);
    fireEvent.contextMenu(row("notes.md"));
    await user.click(await screen.findByRole("menuitem", { name: "Show in File Explorer" }));
    expect(bridge.revealExplorerPath).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      path: "notes.md",
    });

    bridge.revealExplorerPath.mockRejectedValueOnce(new Error("no such file"));
    fireEvent.pointerDown(row("plan.md"));
    fireEvent.contextMenu(row("plan.md"));
    await user.click(await screen.findByRole("menuitem", { name: "Show in File Explorer" }));
    await waitFor(() =>
      expect(props.onError).toHaveBeenCalledWith(
        expect.stringMatching(/^dohc could not show plan\.md in /),
        expect.any(Error),
        expect.any(Function),
      ),
    );

    fireEvent.contextMenu(row("plan.md"));
    await user.click(await screen.findByRole("menuitem", { name: "Pin" }));
    expect(props.onTogglePin).toHaveBeenCalledWith("plan.md");
  });

  it("deletes from the menu without asking, since Undo can bring it back", async () => {
    const user = userEvent.setup();
    const props = explorerProps();
    render(<Explorer {...props} />);
    fireEvent.contextMenu(row("notes.md"));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(screen.queryByTestId("delete-confirm")).toBeNull();
    await waitFor(() =>
      expect(bridge.deleteWorkspacePath).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        relativePath: "notes.md",
      }),
    );
    await noticeWithUndo(props, "Deleted notes. It is in the system trash.");
  });

  it("still asks in a share view, whose delete has no trash", async () => {
    const user = userEvent.setup();
    render(<Explorer {...explorerProps({ shareView: { granterEmail: "owner@dohc.test" } })} />);
    fireEvent.contextMenu(row("notes.md"));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(screen.getByTestId("delete-confirm")).toBeTruthy();
    expect(bridge.deleteWorkspacePath).not.toHaveBeenCalled();
  });
});

describe("Undo after a rename, a move or a delete", () => {
  it("undoes a rename with the operation id main returned, and moves its tabs back", async () => {
    const props = explorerProps();
    render(<Explorer {...props} />);
    await renameTo("notes.md", "ideas");
    const undo = await noticeWithUndo(props, "Renamed notes to ideas");

    vi.mocked(props.onPathsChanged).mockClear();
    act(() => undo());
    await waitFor(() =>
      expect(bridge.undoHistoryOperation).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        operationId: RENAMED,
      }),
    );
    await waitFor(() => expect(props.onNotice).toHaveBeenCalledWith("Renamed ideas back to notes"));
    expect(props.onPathsChanged).toHaveBeenCalledWith([
      expect.objectContaining({ kind: "file", fromPath: "ideas.md", toPath: "notes.md" }),
    ]);
  });

  it("undoes the tree's latest change once with Ctrl+Z or Edit > Undo, and ends its notice", async () => {
    const SECOND = "dohc-operation:33333333-3333-4333-8333-333333333333";
    bridge.moveWorkspacePath
      .mockImplementationOnce(async (payload: { toPath: string }) => ({
        path: payload.toPath,
        operationId: RENAMED,
        undo: { available: true },
      }))
      .mockImplementationOnce(async (payload: { toPath: string }) => ({
        path: payload.toPath,
        operationId: SECOND,
        undo: { available: true },
      }));
    const props = explorerProps();
    const dismissed: string[] = [];
    vi.mocked(props.onNotice).mockImplementation((message) => () => void dismissed.push(message));
    render(<Explorer {...props} />);
    await renameTo("notes.md", "ideas");
    const first = await noticeWithUndo(props, "Renamed notes to ideas");
    await renameTo("plan.md", "goals");
    await noticeWithUndo(props, "Renamed plan to goals");
    const undone = () => bridge.undoHistoryOperation.mock.calls.map(([input]) => input.operationId);

    // Typing in the rename field keeps the field's own undo.
    fireEvent.keyDown(row("ideas.md"), { key: "F2" });
    const field = await screen.findByTestId("tree-edit-input");
    expect(fireEvent.keyDown(field, { key: "z", ctrlKey: true })).toBe(true);
    fireEvent.keyDown(field, { key: "Escape" });
    expect(undone()).toEqual([]);

    const key = await waitFor(() => row("goals.md"));
    expect(fireEvent.keyDown(key, { key: "z", ctrlKey: true })).toBe(false);
    await waitFor(() => expect(undone()).toEqual([SECOND]));
    expect(dismissed).toEqual(["Renamed plan to goals"]);

    // Only the latest change undoes by key or menu; the earlier one keeps its notice's Undo.
    const menu = new Event(EDIT_HISTORY_EVENTS.undo, { bubbles: true, cancelable: true });
    act(() => void row("ideas.md").dispatchEvent(menu));
    expect(menu.defaultPrevented).toBe(false);
    expect(fireEvent.keyDown(row("ideas.md"), { key: "z", ctrlKey: true })).toBe(true);
    act(() => first());
    await waitFor(() => expect(undone()).toEqual([SECOND, RENAMED]));
    act(() => first());
    await act(async () => {});
    expect(undone()).toEqual([SECOND, RENAMED]);
  });

  it("undoes a change with Edit > Undo from the tree", async () => {
    const props = explorerProps();
    render(<Explorer {...props} />);
    await renameTo("notes.md", "ideas");
    await noticeWithUndo(props, "Renamed notes to ideas");
    const menu = new Event(EDIT_HISTORY_EVENTS.undo, { bubbles: true, cancelable: true });
    act(() => void row("ideas.md").dispatchEvent(menu));
    expect(menu.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(bridge.undoHistoryOperation).toHaveBeenCalledWith(
        expect.objectContaining({ operationId: RENAMED }),
      ),
    );
  });

  it("files a refused Undo with Try again, which asks main again", async () => {
    const reason = "Cannot undo the rename. ideas.md is no longer there.";
    bridge.undoHistoryOperation.mockResolvedValueOnce({
      ok: false,
      reason,
      refusal: { code: "unexplained" },
    });
    const props = explorerProps();
    render(<Explorer {...props} />);
    await renameTo("notes.md", "ideas");
    const undo = await noticeWithUndo(props, "Renamed notes to ideas");
    act(() => undo());
    await waitFor(() =>
      expect(props.onError).toHaveBeenCalledWith(
        "dohc could not undo the rename.",
        expect.objectContaining({ message: reason }),
        expect.any(Function),
      ),
    );
    expect(props.onNotice).not.toHaveBeenCalledWith("Renamed ideas back to notes");

    const retry = vi.mocked(props.onError).mock.calls[0]![2]!;
    act(() => retry());
    await waitFor(() => expect(bridge.undoHistoryOperation).toHaveBeenCalledTimes(2));
    expect(bridge.undoHistoryOperation).toHaveBeenLastCalledWith({
      workspaceId: "workspace-a",
      operationId: RENAMED,
    });
    await waitFor(() => expect(props.onNotice).toHaveBeenCalledWith("Renamed ideas back to notes"));
  });

  // A lost reply reads as refused, but the rename may be undone, so a draft
  // that fails to save is kept, as after any move. A refusal main names came
  // before any change.
  it.each([
    ["reply lost after placement", { code: "unexplained" } as const, { captureOnFailure: true }],
    [
      "domain error: Undo refused: old path occupied: notes.md",
      { code: "old-path-occupied", path: "notes.md" } as const,
      undefined,
    ],
  ])(
    "keeps a draft that fails to save when a refused Undo may have run: %s",
    async (reason, refusal, settled) => {
      const settle = vi.fn(async () => undefined);
      const props = explorerProps({
        onBeginChanges: vi.fn(async () => ({ settle, release: vi.fn() })),
      });
      render(<Explorer {...props} />);
      await renameTo("notes.md", "ideas");
      const undo = await noticeWithUndo(props, "Renamed notes to ideas");
      bridge.undoHistoryOperation.mockResolvedValueOnce({ ok: false, reason, refusal });
      settle.mockClear();
      act(() => undo());
      await waitFor(() => expect(settle).toHaveBeenCalledOnce());
      expect(settle).toHaveBeenCalledWith(settled);
      expect(props.onError).toHaveBeenCalledWith(
        expect.stringMatching(/^dohc could not undo the rename\./),
        expect.anything(),
        expect.any(Function),
      );
    },
  );
});

// The shell holds notices and Undo to their workspace; the shell's own
// tests cover that.
describe("a workspace switch", () => {
  it("closes a menu left open, so it cannot act in workspace B", async () => {
    const props = explorerProps();
    const view = render(<Explorer {...props} />);
    fireEvent.contextMenu(row("notes.md"));
    await screen.findByRole("menu", { name: "notes.md" });
    view.rerender(<Explorer {...props} workspaceId="workspace-b" />);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
