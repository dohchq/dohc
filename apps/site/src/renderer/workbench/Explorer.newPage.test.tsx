// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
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

const untitled = newPageTabPath("page-1", "");

function open(activeTab: string | null, ...paths: string[]): Partial<ExplorerProps> {
  return {
    editorGroups: [{ id: "group-1", tabs: paths.map((path) => ({ path })), activeTab, size: 1 }],
  };
}

function explorerProps(overrides: Partial<ExplorerProps> = {}): ExplorerProps {
  return {
    workspaceId: "workspace-1",
    listed: true,
    files: [
      { path: "notes.md", kind: "file" },
      { path: "trips/lisbon.md", kind: "file" },
    ],
    folders: ["trips"],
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
    onRefresh: vi.fn(() => 7),
    onError: vi.fn(),
    onNotice: vi.fn(),
    onNewCollection: vi.fn(),
    ...overrides,
  };
}

// The tree's rows in order, a new page by its title.
function treeRows(): string[] {
  const tree = screen.getByRole("tree", { name: "Workspace files" });
  return [...tree.querySelectorAll<HTMLElement>("[data-path], [data-new-page]")].map(
    (row) => row.dataset.path ?? `new: ${row.textContent}`,
  );
}

function newPageRow(tab: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-new-page="${tab}"]`);
  if (!row) throw new Error(`Missing new page row: ${tab}`);
  return row;
}

describe("an open new page in Files", () => {
  it("shows at the top with its title as typed, and holds the active fill", () => {
    const props = explorerProps(open(untitled, "notes.md", untitled));
    const view = render(<Explorer {...props} />);

    expect(treeRows()).toEqual(["new: Untitled", "trips", "notes.md"]);
    expect(newPageRow(untitled).className).toContain("bg-selected");
    expect(newPageRow(untitled).closest("li")?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getAllByRole("treeitem").map((row) => row.dataset.path)).toEqual([
      "trips",
      "notes.md",
    ]);

    view.rerender(<Explorer {...props} tabLabels={new Map([[untitled, "Groceries"]])} />);
    expect(treeRows()[0]).toBe("new: Groceries");
  });

  it("goes to its page on a click, taking focus out of the tree", async () => {
    const user = userEvent.setup();
    const onActivateTab = vi.fn();
    render(
      <>
        <Explorer
          {...explorerProps({ ...open("notes.md", "notes.md", untitled), onActivateTab })}
        />
        <section data-focus-surface="editor" data-active="true" tabIndex={-1} aria-label="Editor" />
      </>,
    );
    screen.getAllByRole("treeitem")[1]!.focus();
    await user.click(newPageRow(untitled));
    expect(onActivateTab).toHaveBeenCalledWith("group-1", untitled);
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Editor" }));
  });

  it("goes to the split that holds it, the active one first", async () => {
    const user = userEvent.setup();
    const onActivateTab = vi.fn();
    const group = (id: string, ...paths: string[]) => ({
      id,
      tabs: paths.map((path) => ({ path })),
      activeTab: paths[0]!,
      size: 1,
    });
    const view = render(
      <>
        <Explorer
          {...explorerProps({
            editorGroups: [group("group-1", "notes.md"), group("group-2", untitled)],
            onActivateTab,
          })}
        />
        <section
          data-focus-surface="editor"
          data-editor-group-id="group-1"
          data-active="true"
          tabIndex={-1}
          aria-label="Left"
        >
          <textarea aria-label="Left page" />
        </section>
        <section
          data-focus-surface="editor"
          data-editor-group-id="group-2"
          tabIndex={-1}
          aria-label="Right"
        />
      </>,
    );
    screen.getAllByRole("treeitem")[1]!.focus();
    await user.click(newPageRow(untitled));
    expect(onActivateTab).toHaveBeenLastCalledWith("group-2", untitled);
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Right" }));

    screen.getByRole("textbox", { name: "Left page" }).focus();
    await user.click(newPageRow(untitled));
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Right" }));

    view.rerender(
      <Explorer
        {...explorerProps({
          editorGroups: [group("group-1", untitled), group("group-2", "notes.md", untitled)],
          activeEditorGroup: "group-2",
          onActivateTab,
        })}
      />,
    );
    await user.click(newPageRow(untitled));
    expect(onActivateTab).toHaveBeenLastCalledWith("group-2", untitled);
  });
});

describe("a new page written to its file", () => {
  function writtenAs(path: string, id = "page-1"): Partial<ExplorerProps> {
    return { ...open(path, "notes.md", path), bornPages: new Map([[path, { id }]]) };
  }

  it("keeps a row from the moment its tab becomes the file's until a listing asked for after that", () => {
    const onRefresh = vi.fn(() => 7);
    const props = explorerProps({ ...open(untitled, "notes.md", untitled), onRefresh });
    const view = render(<Explorer {...props} />);
    expect(treeRows()).toEqual(["new: Untitled", "trips", "notes.md"]);

    view.rerender(<Explorer {...props} {...writtenAs("groceries.md")} />);
    expect(treeRows()).toEqual(["trips", "groceries.md", "notes.md"]);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts.at(-1)).toBe(
      screen.getAllByRole("treeitem").find((row) => row.dataset.path === "groceries.md"),
    );

    view.rerender(<Explorer {...props} {...writtenAs("groceries.md")} listingRequest={6} />);
    expect(treeRows()).toContain("groceries.md");
    view.rerender(<Explorer {...props} {...writtenAs("groceries.md")} listingRequest={7} />);
    expect(treeRows()).toEqual(["trips", "notes.md"]);
  });
});
