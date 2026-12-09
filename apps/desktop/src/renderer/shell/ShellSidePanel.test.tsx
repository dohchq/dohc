// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginSearch } from "../workbench/search-model";
import type { WorkspaceSearchApi } from "../workbench/useWorkspaceSearch";
import {
  defaultWorkbenchState,
  setView,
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

function Harness(props: { initial?: Partial<WorkbenchState>; seen: WorkbenchState[] }) {
  const [wb, setWb] = useState<WorkbenchState>({ ...defaultWorkbenchState(), ...props.initial });
  props.seen.push(wb);
  return (
    <>
      <button type="button" onClick={() => setWb((state) => setView(state, "explorer"))}>
        Rail Files
      </button>
      <button type="button" onClick={() => setWb((state) => setView(state, "search"))}>
        Rail Search
      </button>
      <button type="button" onClick={() => setWb((state) => setView(state, "chats"))}>
        Rail Chats
      </button>
      <button type="button" onClick={() => setWb((state) => setView(state, "history"))}>
        Rail History
      </button>
      <button type="button" onClick={() => setWb((state) => setView(state, "sharing"))}>
        Rail Sharing
      </button>
      <ShellSidePanel
        wb={wb}
        mutateWb={(update) => setWb((state) => update(state))}
        sidePanelTitle={wb.activeView === "explorer" ? "Workspace" : wb.activeView}
        explorerView={<nav tabIndex={-1} data-testid="file-tree" />}
        chatsView={<section data-testid="chats-panel" />}
        historyView={<section data-testid="history-panel" />}
        sharingView={<section data-testid="sharing-panel" />}
        search={search}
        openSearchResult={vi.fn()}
        files={[]}
        listingVisibility={{ status: "ready", rules: [] }}
        openPathWithHeading={vi.fn()}
      />
    </>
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
  it("switches between Files, Search, and Chats while keeping Files mounted", () => {
    const seen: WorkbenchState[] = [];
    render(<Harness seen={seen} />);

    const tree = screen.getByTestId("file-tree");
    expect(tree.closest("[hidden]")).toBeNull();
    expect(screen.queryByTestId("search-view")).toBeNull();
    expect(screen.queryByTestId("chats-panel")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Rail Search" }));
    expect(shownView(seen)).toBe("search");
    expect(screen.getByTestId("search-view")).toBeTruthy();
    expect(screen.getByTestId("file-tree")).toBe(tree);
    expect(tree.closest("[hidden]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Rail Chats" }));
    expect(shownView(seen)).toBe("chats");
    expect(screen.getByTestId("chats-panel")).toBeTruthy();
    expect(screen.queryByTestId("search-view")).toBeNull();
    expect(screen.getByTestId("file-tree")).toBe(tree);
    expect(tree.closest("[hidden]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Rail History" }));
    expect(shownView(seen)).toBe("history");
    expect(screen.getByTestId("history-panel")).toBeTruthy();
    expect(screen.queryByTestId("chats-panel")).toBeNull();
    expect(screen.getByTestId("file-tree")).toBe(tree);

    fireEvent.click(screen.getByRole("button", { name: "Rail Sharing" }));
    expect(shownView(seen)).toBe("sharing");
    expect(screen.getByTestId("sharing-panel")).toBeTruthy();
    expect(screen.queryByTestId("history-panel")).toBeNull();
    expect(screen.getByTestId("file-tree")).toBe(tree);

    fireEvent.click(screen.getByRole("button", { name: "Rail Files" }));
    expect(shownView(seen)).toBe("explorer");
    expect(screen.queryByTestId("sharing-panel")).toBeNull();
    expect(tree.closest("[hidden]")).toBeNull();
  });

  it("opens a saved Search or Chats view directly", () => {
    const { unmount } = render(<Harness seen={[]} initial={{ activeView: "search" }} />);
    expect(screen.getByTestId("search-view")).toBeTruthy();
    expect(screen.getByTestId("file-tree").closest("[hidden]")).not.toBeNull();
    unmount();

    render(<Harness seen={[]} initial={{ activeView: "chats" }} />);
    expect(screen.getByTestId("chats-panel")).toBeTruthy();
    expect(screen.getByTestId("file-tree").closest("[hidden]")).not.toBeNull();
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

  it("returns to Files and focuses the tree when Escape leaves empty Search", () => {
    const seen: WorkbenchState[] = [];
    render(<Harness seen={seen} />);

    fireEvent.click(screen.getByRole("button", { name: "Rail Search" }));
    const input = screen.getByTestId("search-input");
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(shownView(seen)).toBe("explorer");
    expect(screen.queryByTestId("search-view")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("file-tree"));
  });
});
