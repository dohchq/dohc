// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginSearch } from "../workbench/search-model";
import type { WorkspaceSearchApi } from "../workbench/useWorkspaceSearch";
import {
  defaultWorkbenchState,
  type ViewId,
  type WorkbenchState,
} from "../workbench/workbenchState";
import { ShellSidePanel } from "./ShellSidePanel";

const search: WorkspaceSearchApi = {
  model: { ...beginSearch("search-1", ""), status: "idle" },
  criteria: {
    query: "",
    caseSensitive: false,
    wholeWord: false,
    regex: false,
    includeGlob: "",
    excludeGlob: "",
  },
  setCriteria: vi.fn(),
  run: vi.fn(),
  clear: vi.fn(),
};

// Stands in for the Explorer: its Search button and the tree Search replaces.
function sidebar(searchView: ReactNode | null, onToggleSearch: () => void) {
  return (
    <>
      <button type="button" data-testid="sidebar-search-toggle" onClick={onToggleSearch}>
        Search
      </button>
      <nav data-testid="file-tree" hidden={searchView !== null} />
      {searchView}
    </>
  );
}

function Harness(props: { initial?: Partial<WorkbenchState>; seen: WorkbenchState[] }) {
  const [wb, setWb] = useState<WorkbenchState>({ ...defaultWorkbenchState(), ...props.initial });
  props.seen.push(wb);
  return (
    <ShellSidePanel
      wb={wb}
      mutateWb={(update) => setWb((state) => update(state))}
      sidePanelTitle="Files"
      explorerView={sidebar}
      search={search}
      openSearchResult={vi.fn()}
      files={[]}
      listingVisibility={{ status: "ready", rules: [] }}
      openPathWithHeading={vi.fn()}
    />
  );
}

function shownView(seen: WorkbenchState[]): ViewId {
  return seen[seen.length - 1]!.activeView;
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => cleanup());

describe("ShellSidePanel", () => {
  it("shows Search in place of the tree and goes back by the toggle or Back to files", async () => {
    const user = userEvent.setup();
    const seen: WorkbenchState[] = [];
    render(<Harness seen={seen} />);

    expect(screen.getByTestId("file-tree").hidden).toBe(false);
    expect(screen.queryByTestId("search-view")).toBeNull();

    await user.click(screen.getByTestId("sidebar-search-toggle"));
    expect(shownView(seen)).toBe("search");
    expect(screen.getByTestId("search-view")).toBeTruthy();
    expect(screen.getByTestId("file-tree").hidden).toBe(true);

    await user.click(screen.getByTestId("search-back-to-files"));
    expect(shownView(seen)).toBe("explorer");
    expect(screen.queryByTestId("search-view")).toBeNull();
    expect(screen.getByTestId("file-tree").hidden).toBe(false);

    await user.click(screen.getByTestId("sidebar-search-toggle"));
    await user.click(screen.getByTestId("sidebar-search-toggle"));
    expect(shownView(seen)).toBe("explorer");
    expect(screen.queryByTestId("search-view")).toBeNull();
    // Search keeps the sidebar showing; only its toggle changes the view.
    expect(seen.every((state) => state.sidebarVisible)).toBe(true);
  });

  it("opens a saved Search view in Search", () => {
    render(<Harness seen={[]} initial={{ activeView: "search" }} />);
    expect(screen.getByTestId("search-view")).toBeTruthy();
    expect(screen.getByTestId("file-tree").hidden).toBe(true);
  });

  it("renders nothing inside a hidden panel and keeps the resize handle's width", () => {
    const seen: WorkbenchState[] = [];
    const { unmount } = render(<Harness seen={seen} initial={{ sidebarVisible: false }} />);
    expect(screen.getByTestId("side-panel").hidden).toBe(true);
    expect(screen.queryByTestId("file-tree")).toBeNull();
    unmount();

    render(<Harness seen={seen} initial={{ sidebarWidth: 400 }} />);
    fireEvent.keyDown(screen.getByTestId("sidebar-resize"), { key: "ArrowRight" });
    expect(seen[seen.length - 1]!.sidebarWidth).toBe(416);
  });
});
