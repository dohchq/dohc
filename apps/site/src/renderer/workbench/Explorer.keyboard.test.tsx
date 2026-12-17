// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Explorer, type ExplorerProps } from "./Explorer";
import { newPageTabPath } from "../../../../desktop/src/renderer/workbench/workbenchState";

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function explorerProps(overrides: Partial<ExplorerProps> = {}): ExplorerProps {
  return {
    workspaceId: "workspace-1",
    listed: true,
    files: [
      { path: "apps/reading-list/index.html", kind: "file" },
      { path: "notes.md", kind: "file" },
    ],
    folders: ["apps", "apps/reading-list"],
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

function Fixture(props: ExplorerProps) {
  return (
    <>
      <Explorer {...props} />
      <button>After tree</button>
    </>
  );
}

function row(path: string): HTMLElement {
  const result = screen.getAllByRole("treeitem").find((item) => item.dataset.path === path);
  if (!result) throw new Error(`Missing tree row: ${path}`);
  return result;
}

function expectTabStop(path: string) {
  expect(screen.getAllByRole("treeitem").filter((item) => item.tabIndex === 0)).toEqual([
    row(path),
  ]);
  for (const item of screen.getAllByRole("treeitem")) {
    expect(item.tabIndex).toBe(item.dataset.path === path ? 0 : -1);
  }
}

async function tabIntoTree(user: ReturnType<typeof userEvent.setup>, path: string) {
  const buttons = within(screen.getByTestId("explorer-files-header")).getAllByRole("button");
  buttons[buttons.length - 1]!.focus();
  await user.tab();
  expect(document.activeElement).toBe(row(path));
  expectTabStop(path);
}

describe("Explorer tree tab stop", () => {
  it("enters the first row without prior focus, moves with arrows, and leaves in one Tab", async () => {
    const user = userEvent.setup();
    render(<Fixture {...explorerProps()} />);

    expectTabStop("apps");
    await tabIntoTree(user, "apps");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("notes.md"));
    expectTabStop("notes.md");
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "After tree" }));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(row("notes.md"));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "New Collection" }));
  });

  it("falls back to the first visible row after the selected row is deleted", async () => {
    const user = userEvent.setup();
    const props = explorerProps();
    const view = render(<Fixture {...props} />);
    await user.click(row("notes.md"));

    view.rerender(
      <Fixture {...props} files={props.files.filter((file) => file.path !== "notes.md")} />,
    );

    expectTabStop("apps");
    await tabIntoTree(user, "apps");
    await user.keyboard("{ArrowRight}");
    expect(props.onSetFolderExpanded).toHaveBeenCalledWith("apps", true);
  });
});

describe("the open file's selection after a new page opens", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function openThenNewPage() {
    const deleteWorkspacePath = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("dohcDesktop", { platform: "win32", deleteWorkspacePath });
    const user = userEvent.setup();
    const props = explorerProps({ shareView: { granterEmail: "owner@example.test" } });
    const view = render(<Fixture {...props} />);
    await user.click(row("notes.md"));
    const groups = (activeTab: string) => [
      { id: "group-1", tabs: [{ path: activeTab }], activeTab, size: 1 },
    ];
    view.rerender(<Fixture {...props} editorGroups={groups("notes.md")} />);
    view.rerender(<Fixture {...props} editorGroups={groups(newPageTabPath("page-1", ""))} />);
    return { user, deleteWorkspacePath };
  }

  it("deletes the focused row, not the file that was open", async () => {
    const { user, deleteWorkspacePath } = await openThenNewPage();
    row("apps").focus();
    await user.keyboard("{Delete}");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(deleteWorkspacePath).toHaveBeenCalledTimes(1));
    expect(deleteWorkspacePath).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      relativePath: "apps",
    });
  });
});

// A share view's delete always asks first, so these tests use one.
describe("the delete dialog by keyboard", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function askToDelete() {
    const deleteWorkspacePath = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("dohcDesktop", { platform: "win32", deleteWorkspacePath });
    const user = userEvent.setup();
    render(<Fixture {...explorerProps({ shareView: { granterEmail: "owner@example.test" } })} />);
    await user.click(row("notes.md"));
    await user.keyboard("{Delete}");
    return { user, deleteWorkspacePath };
  }

  it("deletes with Delete then Enter", async () => {
    const { user, deleteWorkspacePath } = await askToDelete();
    expect(document.activeElement).toBe(screen.getByTestId("confirm-delete"));
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(deleteWorkspacePath).toHaveBeenCalledWith({
        workspaceId: "workspace-1",
        relativePath: "notes.md",
      }),
    );
    expect(screen.queryByTestId("delete-confirm")).toBeNull();
  });
});

describe("selecting several rows in Files", () => {
  afterEach(() => vi.unstubAllGlobals());

  const PATHS = ["a.md", "b.md", "c.md", "d.md"];
  const many = (overrides: Partial<ExplorerProps> = {}) =>
    explorerProps({
      files: PATHS.map((path) => ({ path, kind: "file" as const })),
      folders: [],
      editorGroups: [{ id: "group-1", tabs: [{ path: "a.md" }], activeTab: "a.md", size: 1 }],
      ...overrides,
    });
  const bar = () => screen.queryByTestId("explorer-selection-bar");

  it("drops a selected row someone else removes from the count and the delete", async () => {
    const deleteWorkspacePath = vi.fn(async (_input: { relativePath: string }) => undefined);
    vi.stubGlobal("dohcDesktop", { deleteWorkspacePath });
    const props = many();
    const view = render(<Fixture {...props} />);
    fireEvent.click(row("b.md"));
    fireEvent.click(row("c.md"), { ctrlKey: true });
    fireEvent.click(row("d.md"), { ctrlKey: true });
    expect(bar()?.textContent).toBe("3 selected");
    view.rerender(
      <Fixture {...props} files={props.files.filter((file) => file.path !== "c.md")} />,
    );
    expect(bar()?.textContent).toBe("2 selected");
    fireEvent.keyDown(row("d.md"), { key: "Delete" });
    expect(screen.queryByTestId("delete-confirm")).toBeNull();
    await waitFor(() =>
      expect(deleteWorkspacePath.mock.calls.map(([input]) => input.relativePath)).toEqual([
        "b.md",
        "d.md",
      ]),
    );
  });

  it("deletes the rest when some are refused, and reports the refusals once", async () => {
    const refusal = (path: string) =>
      new Error(
        `Error invoking remote method 'desktop:delete-workspace-path': LivePageOwnedError: dohc can't delete "${path}" while it has live editing on\nIn Live documents, stop live editing for this page, then delete it again.`,
      );
    const deleteWorkspacePath = vi.fn(async ({ relativePath }: { relativePath: string }) => {
      if (relativePath !== "c.md") throw refusal(relativePath);
    });
    vi.stubGlobal("dohcDesktop", { deleteWorkspacePath });
    const onError = vi.fn();
    const onPathsChanged = vi.fn();
    const user = userEvent.setup();
    render(<Fixture {...many({ onError, onPathsChanged })} />);
    await user.click(row("b.md"));
    await user.keyboard("{Shift>}{ArrowDown}{ArrowDown}{/Shift}{Delete}");

    await waitFor(() => expect(onPathsChanged).toHaveBeenCalledTimes(1));
    expect(deleteWorkspacePath).toHaveBeenCalledTimes(3);
    expect(onPathsChanged.mock.calls[0]![0]).toEqual([
      expect.objectContaining({ kind: "delete-file", path: "c.md" }),
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
    const [, , retry, changes, livePage] = onError.mock.calls[0]!;
    expect(livePage).toEqual({ paths: ["b.md", "d.md"], action: "delete" });
    // The shell takes the notice back once one of these changes happens.
    const refused = [
      expect.objectContaining({ kind: "delete-file", path: "b.md" }),
      expect.objectContaining({ kind: "delete-file", path: "d.md" }),
    ];
    expect(changes).toEqual(refused);

    deleteWorkspacePath.mockClear();
    retry();
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    expect(deleteWorkspacePath.mock.calls.map(([input]) => input.relativePath)).toEqual([
      "b.md",
      "d.md",
    ]);
    expect(onError.mock.calls[1]![3]).toEqual(refused);
  });

  it("asks once to delete the selection in a share view", async () => {
    const deleteWorkspacePath = vi.fn(async (_input: { relativePath: string }) => undefined);
    vi.stubGlobal("dohcDesktop", { deleteWorkspacePath });
    const user = userEvent.setup();
    render(<Fixture {...many({ shareView: { granterEmail: "owner@example.test" } })} />);
    await user.click(row("b.md"));
    await user.keyboard("{Shift>}{ArrowDown}{ArrowDown}{/Shift}{Delete}");
    const dialog = screen.getByTestId("delete-confirm");
    expect(within(dialog).getByRole("heading").textContent).toBe("Delete 3 items?");
    expect([...dialog.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "b.md",
      "c.md",
      "d.md",
    ]);
    expect(deleteWorkspacePath).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("confirm-delete"));
    await waitFor(() =>
      expect(deleteWorkspacePath.mock.calls.map(([input]) => input.relativePath)).toEqual([
        "b.md",
        "c.md",
        "d.md",
      ]),
    );
  });
});
