// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Explorer, type ExplorerProps } from "./Explorer";

afterEach(cleanup);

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

function row(path: string): HTMLElement | undefined {
  return screen.queryAllByTestId("tree-row").find((candidate) => candidate.dataset.path === path);
}

describe("Explorer reveal", () => {
  it("selects every imported path and focuses the first in the tree", () => {
    const onRevealed = vi.fn();
    render(
      <Explorer
        {...explorerProps({
          files: [
            { path: "trips/b.md", kind: "file" },
            { path: "trips/a.md", kind: "file" },
            { path: "trips/old.md", kind: "file" },
          ],
          folders: ["trips"],
          expandedFolders: ["trips"],
          revealPaths: ["trips/b.md", "trips/a.md"],
          onRevealed,
        })}
      />,
    );

    expect(row("trips/a.md")?.getAttribute("aria-selected")).toBe("true");
    expect(row("trips/b.md")?.getAttribute("aria-selected")).toBe("true");
    expect(row("trips/old.md")?.getAttribute("aria-selected")).toBe("false");
    expect(document.activeElement).toBe(row("trips/a.md"));
    expect(onRevealed).toHaveBeenCalledTimes(1);
  });
});
