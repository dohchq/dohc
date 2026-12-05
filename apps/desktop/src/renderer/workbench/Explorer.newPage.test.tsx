// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Explorer, type ExplorerProps } from "./Explorer";
import { newPageTabPath } from "./workbenchState";

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const untitled = newPageTabPath("page-1", "");
const inTrips = newPageTabPath("page-2", "trips");

function open(activeTab: string | null, ...paths: string[]): Partial<ExplorerProps> {
  return {
    editorGroups: [{ id: "group-1", tabs: paths.map((path) => ({ path })), activeTab, size: 1 }],
  };
}

function explorerProps(overrides: Partial<ExplorerProps> = {}): ExplorerProps {
  return {
    workspaceId: "workspace-1",
    mode: "files",
    onModeChange: vi.fn(),
    listed: true,
    files: [
      { path: "notes.md", kind: "file" },
      { path: "trips/lisbon.md", kind: "file" },
    ],
    folders: ["trips"],
    editorGroups: [{ id: "group-1", tabs: [], activeTab: null, size: 1 }],
    activeEditorGroup: "group-1",
    dirtyPaths: new Set(),
    shareView: null,
    recoveryPaths: new Set(),
    expandedFolders: [],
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

function openEditorFilled(): boolean {
  const row = within(screen.getByTestId("open-editors-list"))
    .getAllByTestId("open-editor-row")
    .find((item) => item.dataset.active === "true");
  return row?.className.includes("bg-selected") ?? false;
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
    expect(openEditorFilled()).toBe(false);

    view.rerender(<Explorer {...props} tabLabels={new Map([[untitled, "Groceries"]])} />);
    expect(treeRows()[0]).toBe("new: Groceries");
  });

  it("shows under its folder while the folder is open, and gives up the fill to Open editors while it is shut", () => {
    const props = explorerProps(open(inTrips, inTrips));
    const view = render(<Explorer {...props} />);
    expect(treeRows()).toEqual(["trips", "notes.md"]);
    expect(openEditorFilled()).toBe(true);

    view.rerender(<Explorer {...props} expandedFolders={["trips"]} />);
    expect(treeRows()).toEqual(["trips", "new: Untitled", "trips/lisbon.md", "notes.md"]);
    expect(openEditorFilled()).toBe(false);
  });

  it("gives the fill to rows picked on purpose, keeping an edge", async () => {
    const user = userEvent.setup();
    render(<Explorer {...explorerProps(open(untitled, untitled))} />);
    const trips = screen.getAllByRole("treeitem").find((row) => row.dataset.path === "trips")!;
    await user.click(trips);
    expect(trips.className).toContain("bg-selected");
    expect(newPageRow(untitled).className).not.toContain("bg-selected");
    expect(newPageRow(untitled).firstElementChild?.className).toContain("w-0.5");
  });

  it("leaves the fill to the tree while the active file is renamed", async () => {
    render(<Explorer {...explorerProps(open("notes.md", "notes.md"))} />);
    const row = screen.getAllByRole("treeitem").find((item) => item.dataset.path === "notes.md")!;
    fireEvent.click(row);
    fireEvent.keyDown(row, { key: "F2" });
    await screen.findByTestId("tree-edit-input");
    expect(openEditorFilled()).toBe(false);
  });

  it("shows in an empty workspace in place of No files yet", () => {
    render(
      <Explorer {...explorerProps({ files: [], folders: [], ...open(untitled, untitled) })} />,
    );
    expect(treeRows()).toEqual(["new: Untitled"]);
    expect(screen.queryByText("No files yet.")).toBeNull();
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

  it("opens Files as it opens while Files is shut", async () => {
    const user = userEvent.setup();
    const props = explorerProps(open("notes.md", "notes.md"));
    const view = render(<Explorer {...props} />);
    const toggle = within(screen.getByTestId("explorer-files-header")).getByRole("button", {
      expanded: true,
    });
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    view.rerender(<Explorer {...props} {...open(untitled, "notes.md", untitled)} />);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(treeRows()[0]).toBe("new: Untitled");

    // Shut again, Files stays shut as the page is written, and its file's row
    // scrolls in when Files opens.
    await user.click(toggle);
    view.rerender(
      <Explorer
        {...props}
        {...open("groceries.md", "notes.md", "groceries.md")}
        bornPages={new Map([["groceries.md", { id: "page-1" }]])}
      />,
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const scrolled = vi.mocked(Element.prototype.scrollIntoView);
    scrolled.mockClear();
    await user.click(toggle);
    expect(scrolled.mock.contexts).toEqual([
      screen.getAllByRole("treeitem").find((row) => row.dataset.path === "groceries.md"),
    ]);
  });

  it("scrolls into view once as it opens", () => {
    const props = explorerProps(open("notes.md", "notes.md"));
    const view = render(<Explorer {...props} />);
    view.rerender(<Explorer {...props} {...open(untitled, "notes.md", untitled)} />);
    const scrolled = vi.mocked(Element.prototype.scrollIntoView);
    expect(scrolled.mock.contexts).toEqual([newPageRow(untitled)]);

    view.rerender(<Explorer {...props} {...open("notes.md", "notes.md", untitled)} />);
    view.rerender(<Explorer {...props} {...open(untitled, "notes.md", untitled)} />);
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it("opens Files on its folder when New page starts it there", async () => {
    const user = userEvent.setup();
    const onSetFolderExpanded = vi.fn();
    const onNewPage = vi.fn();
    render(
      <Explorer
        {...explorerProps({
          ...open("trips/lisbon.md", "trips/lisbon.md"),
          onSetFolderExpanded,
          onNewPage,
        })}
      />,
    );
    await user.click(
      within(screen.getByTestId("explorer-files-header")).getByRole("button", { name: "New page" }),
    );
    expect(onSetFolderExpanded).toHaveBeenCalledWith("trips", true);
    expect(onNewPage).toHaveBeenCalledWith("trips");
  });
});

describe("a new page written to its file", () => {
  function writtenAs(path: string, id = "page-1"): Partial<ExplorerProps> {
    return { ...open(path, "notes.md", path), bornPages: new Map([[path, { id }]]) };
  }

  it("scrolls in again for a later page written to the same name", () => {
    const props = explorerProps(open(untitled, "notes.md", untitled));
    const view = render(<Explorer {...props} />);
    view.rerender(<Explorer {...props} {...writtenAs("groceries.md")} />);
    view.rerender(<Explorer {...props} {...open("notes.md", "notes.md")} />);
    const again = newPageTabPath("page-3", "");
    view.rerender(<Explorer {...props} {...open(again, "notes.md", again)} />);
    const scrolled = vi.mocked(Element.prototype.scrollIntoView);
    scrolled.mockClear();

    view.rerender(<Explorer {...props} {...writtenAs("groceries.md", "page-3")} />);
    expect(scrolled.mock.contexts).toEqual([
      screen.getAllByRole("treeitem").find((row) => row.dataset.path === "groceries.md"),
    ]);
  });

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

  it("asks for no listing when the listing already has the file", () => {
    const onRefresh = vi.fn(() => 7);
    const files = [...explorerProps().files, { path: "groceries.md", kind: "file" as const }];
    const props = explorerProps({ files, onRefresh, ...open(untitled, untitled) });
    const view = render(<Explorer {...props} />);
    view.rerender(<Explorer {...props} {...writtenAs("groceries.md")} />);
    expect(onRefresh).not.toHaveBeenCalled();
    expect(treeRows()).toEqual(["trips", "groceries.md", "notes.md"]);
  });
});
