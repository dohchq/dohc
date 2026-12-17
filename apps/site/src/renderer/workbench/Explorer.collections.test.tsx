// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExplorerMenuEntry } from "../../../../desktop/src/ipc/bridgeContract";
import { Explorer, type ExplorerProps } from "./Explorer";

afterEach(cleanup);

function explorerProps(overrides: Partial<ExplorerProps> = {}): ExplorerProps {
  return {
    workspaceId: "workspace-1",
    listed: true,
    files: [
      { path: "notes.md", kind: "file" },
      { path: "tasks/one.md", kind: "file" },
      { path: "archive/old.md", kind: "file" },
    ],
    folders: ["tasks", "archive"],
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
    collectionFolders: new Set(["tasks"]),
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

function explorerMenu() {
  return vi.fn(async (_input: unknown): Promise<ExplorerMenuEntry[]> => [
    { kind: "item", label: "Rename", id: "rename" },
  ]);
}

function treeRow(path: string): HTMLElement {
  const row = screen
    .getAllByTestId("tree-row")
    .find((candidate) => candidate.dataset.path === path);
  if (!row) throw new Error(`no tree row for ${path}`);
  return row;
}

describe("Explorer collection folders", () => {
  it("names why a Collection can't open, and shows the files to fix in the tree", async () => {
    const onOpenDataCollection = vi.fn();
    const readExplorerMenu = explorerMenu();
    vi.stubGlobal("dohcDesktop", { readExplorerMenu });
    const tableId = "00000000-0000-4000-8000-000000000002";
    const props = explorerProps({
      folders: ["tasks", "archive", "copy", "rooms"],
      files: [
        { path: "notes.md", kind: "file" },
        { path: "copy/dataset.json", kind: "file" },
        { path: "rooms/dataset.json", kind: "file" },
      ],
      onOpenDataCollection,
      dataCollections: [
        {
          datasetId: "d1",
          datasetPath: null,
          datasetAddressStatus: "unreadable",
          datasetPaths: ["guests/dataset.json"],
          tableId,
          name: "Guests",
        },
        {
          datasetId: "d2",
          datasetPath: null,
          datasetAddressStatus: "ambiguous",
          datasetPaths: ["copy/dataset.json", "rooms/dataset.json"],
          tableId,
          name: "Rooms",
        },
        {
          datasetId: "d3",
          datasetPath: null,
          datasetAddressStatus: "missing",
          tableId,
          name: "Volunteers",
        },
      ],
    });
    const view = render(<Explorer {...props} />);
    try {
      const unreadable = screen.getByRole("button", {
        description:
          "dohc cannot read this Collection's dataset.json. Fix the file, or restore it from History.",
      });
      expect(unreadable.textContent).toContain("Cannot read dataset.json");
      expect(unreadable.hasAttribute("aria-disabled")).toBe(false);
      fireEvent.click(unreadable);
      expect(onOpenDataCollection).not.toHaveBeenCalled();
      expect(props.onSetFolderExpanded).toHaveBeenCalledWith("guests", true);

      const share = screen.getByRole("button", {
        description:
          "This share does not include the Collection's dataset.json. Ask the owner to include it.",
      });
      expect(share.textContent).toContain("Not in this share");
      expect(share.getAttribute("aria-disabled")).toBe("true");
      vi.mocked(props.onSetFolderExpanded).mockClear();
      fireEvent.click(share);
      fireEvent.contextMenu(share);
      await act(async () => {});
      expect(props.onSetFolderExpanded).not.toHaveBeenCalled();
      expect(screen.queryByRole("menu")).toBeNull();

      const ambiguous = screen.getByRole("button", {
        description:
          "Several dataset.json files name this Collection. Keep one and remove the others.",
      });
      expect(ambiguous.textContent).toContain("2 dataset.json files");
      fireEvent.contextMenu(ambiguous);
      await act(async () => {});
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      fireEvent.click(screen.getByRole("menuitem", { name: "Show in workspace" }));
      expect(readExplorerMenu).not.toHaveBeenCalled();
      expect(props.onSetFolderExpanded).toHaveBeenCalledWith("copy", true);
      expect(props.onSetFolderExpanded).toHaveBeenCalledWith("rooms", true);
      view.rerender(<Explorer {...props} expandedFolders={["copy", "rooms"]} />);
      expect(treeRow("copy/dataset.json").getAttribute("aria-selected")).toBe("true");
      expect(treeRow("rooms/dataset.json").getAttribute("aria-selected")).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("opens no menu from the Menu key or Shift+F10 on a Collection a share leaves out", async () => {
    const readExplorerMenu = explorerMenu();
    vi.stubGlobal("dohcDesktop", { readExplorerMenu });
    render(
      <Explorer
        {...explorerProps({
          dataCollections: [
            {
              datasetId: "d3",
              datasetPath: null,
              datasetAddressStatus: "missing",
              tableId: "00000000-0000-4000-8000-000000000002",
              name: "Volunteers",
            },
          ],
        })}
      />,
    );
    try {
      const share = screen.getByRole("button", {
        description:
          "This share does not include the Collection's dataset.json. Ask the owner to include it.",
      });
      for (const key of [{ key: "ContextMenu" }, { key: "F10", shiftKey: true }]) {
        share.focus();
        fireEvent.keyDown(share, key);
        fireEvent.contextMenu(share);
        await act(async () => {});
        expect(screen.queryByRole("menu")).toBeNull();
        expect(document.activeElement).toBe(share);
      }
      expect(readExplorerMenu).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

function expectTooltip(trigger: HTMLElement, words: string) {
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(trigger.tabIndex).toBe(0);
  expect(trigger.tagName).not.toBe("BUTTON");
  fireEvent.focus(trigger);
  expect(screen.getByRole("tooltip").textContent).toBe(words);
  expect(trigger.getAttribute("aria-describedby")).toBe(screen.getByRole("tooltip").id);
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.blur(trigger);
  fireEvent.mouseEnter(trigger.closest("p")!);
  expect(screen.getByRole("tooltip").textContent).toBe(words);
  fireEvent.mouseLeave(trigger.closest("p")!);
  expect(screen.queryByRole("tooltip")).toBeNull();
}

describe("Collections this computer cannot use", () => {
  it("says where they are in a few words, and offers to keep Collections no computer keeps here", () => {
    const onKeepCollections = vi.fn(),
      onRetryCollections = vi.fn();
    const words =
      "dohc doesn't know which computer keeps this workspace's Collections. To keep them on this computer, choose Use this computer in dohc.";
    const { rerender } = render(
      <Explorer
        {...explorerProps({
          collectionsRefusal: { kind: "unclaimed", words },
          onKeepCollections,
          onRetryCollections,
          dataCollections: [],
          onRestoreCollection: vi.fn(),
        })}
      />,
    );
    const section = screen.getByRole("region", { name: "Collections" });
    expect(within(section).getByTestId("collections-refusal").textContent).toBe(
      "Choose which computer keeps these CollectionsUse this computer",
    );
    expect(screen.queryByRole("button", { name: "Collections actions" })).toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "Use this computer" }));
    expect(onKeepCollections).toHaveBeenCalledOnce();
    expect(within(section).queryByRole("button", { name: "Try again" })).toBeNull();
    const elsewhere =
      "These Collections are on Laptop. Open this workspace there to use them, or to move them to a server.";
    rerender(
      <Explorer
        {...explorerProps({
          collectionsRefusal: { kind: "elsewhere", words: elsewhere, computer: "Laptop" },
          onKeepCollections,
          onRetryCollections,
        })}
      />,
    );
    expectTooltip(screen.getByText("On Laptop"), elsewhere);
    rerender(
      <Explorer
        {...explorerProps({
          collectionsRefusal: { kind: "elsewhere", words: elsewhere, computer: null },
          onKeepCollections,
          onRetryCollections,
        })}
      />,
    );
    expect(screen.getByTestId("collections-refusal").textContent).toBe(
      `${elsewhere}Use this computerTry again`,
    );
    expect(screen.getByText(elsewhere).tabIndex).toBe(-1);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetryCollections).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Use this computer" }));
    expect(onKeepCollections).toHaveBeenCalledTimes(2);
    // Keeping them here would make a second store, and nothing here changes
    // until the person opens the workspace on the other computer.
    const joined =
      "Another computer keeps this workspace's Collections. Open this workspace there to use them.";
    rerender(
      <Explorer
        {...explorerProps({
          collectionsRefusal: { kind: "joined", words: joined },
          onKeepCollections,
          onRetryCollections,
        })}
      />,
    );
    expect(within(screen.getByTestId("collections-refusal")).queryByRole("button")).toBeNull();
    expectTooltip(screen.getByText("On another computer"), joined);
    rerender(
      <Explorer
        {...explorerProps({
          collectionsRefusal: { kind: "replaced", words: "Another copy replaced it." },
          onKeepCollections,
          onRetryCollections,
        })}
      />,
    );
    expect(screen.getByTestId("collections-refusal").textContent).toContain(
      "Another copy replaced it.",
    );
    expect(screen.queryByRole("button", { name: "Use this computer" })).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
