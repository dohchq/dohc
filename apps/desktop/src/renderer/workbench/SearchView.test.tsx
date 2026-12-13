// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyBatch, beginSearch, type SearchModel } from "./search-model";
import { SearchView } from "./SearchView";
import type { WorkspaceSearchApi } from "./useWorkspaceSearch";

beforeEach(() => {
  // jsdom has no scrollIntoView; the list scrolls the selected row into view.
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => cleanup());

describe("SearchView", () => {
  it("shows workspace progress instead of an empty result while capture updates", () => {
    const search: WorkspaceSearchApi = {
      model: { ...beginSearch("search-1", "needle"), status: "updating" },
      criteria: {
        query: "needle",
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

    render(<SearchView search={search} onOpenResult={vi.fn()} />);

    expect(screen.getByTestId("search-view").getAttribute("data-state")).toBe("updating");
    expect(screen.getByTestId("search-spinner").textContent).toContain("Updating workspace…");
    expect(screen.getByRole("status").textContent).toContain("Updating workspace…");
    expect(screen.queryByTestId("search-empty-state")).toBeNull();
  });

  function emptySearch(criteria: Partial<WorkspaceSearchApi["criteria"]>): WorkspaceSearchApi {
    return {
      model: { ...beginSearch("search-1", "agnet"), status: "complete" },
      criteria: {
        query: "agnet",
        caseSensitive: false,
        wholeWord: false,
        regex: false,
        includeGlob: "",
        excludeGlob: "",
        ...criteria,
      },
      setCriteria: vi.fn(),
      run: vi.fn(),
      clear: vi.fn(),
    };
  }

  it("counts files and chat threads as what they are", () => {
    const hit = (path: string, surface?: "chat") => ({
      path,
      line: 1,
      column: 1,
      preview: "- needle",
      matchStart: 2,
      matchEnd: 8,
      surface,
      title: surface ? "Trip planning" : undefined,
    });
    const search = emptySearch({ query: "needle" });
    search.model = applyBatch(beginSearch("search-1", "needle"), {
      searchId: "search-1",
      entries: [hit("notes.md"), hit("notes.md"), hit("chat/a", "chat"), hit("chat/b", "chat")],
      done: true,
      limitHit: false,
    });
    render(<SearchView search={search} onOpenResult={vi.fn()} />);

    expect(screen.getByTestId("search-summary").textContent).toBe(
      "4 results in 1 file and 2 threads",
    );
    expect(screen.getAllByTestId("search-result-row")[0].textContent).toBe("needle");
  });

  const hit = (path: string, preview = "kyoto trip") => ({
    path,
    line: 1,
    column: 1,
    preview,
    matchStart: 0,
    matchEnd: 5,
  });

  function found(searchId: string, query: string, paths: string[], done = true): SearchModel {
    return applyBatch(beginSearch(searchId, query), {
      searchId,
      entries: paths.map((path) => hit(path)),
      done,
      limitHit: false,
    });
  }

  function searchOver(model: SearchModel): WorkspaceSearchApi {
    return { ...emptySearch({ query: model.query }), model };
  }

  it("keeps a filename selection on the same file across a refresh and drops it when it disappears", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const search = searchOver(found("s1", "volunteers", []));
    const view = (versions: string[]) => (
      <SearchView
        search={search}
        onOpenResult={vi.fn()}
        names={{
          files: versions.map((v) => ({
            path: `Volunteers for Saturday morning - ${v}.md`,
            kind: "file",
          })),
          visibility: { status: "ready", rules: [] },
          onOpen,
        }}
      />
    );
    const { rerender } = render(view(["12A", "12B"]));
    const input = screen.getByTestId("search-input");
    await user.type(input, "{ArrowDown}{ArrowDown}");
    rerender(view(["11", "12A", "12B"]));
    await user.keyboard("{Enter}");
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("Volunteers for Saturday morning - 12B.md");
    rerender(view(["11", "12A"]));
    await user.keyboard("{Enter}");
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(search.run).toHaveBeenCalledOnce();
  });

  it("keeps a search result's version visible and names its full path and count", () => {
    const path = "Events/Volunteers for Saturday morning - 12B.csv";
    render(<SearchView search={searchOver(found("s1", "kyoto", [path]))} onOpenResult={vi.fn()} />);
    const header = screen.getByRole("button", { name: path + ", 1 result" });
    expect(header.querySelector("[data-name-end]")?.textContent).toMatch(/12B[.]csv$/);
  });

  it("keeps the last results in place until the next search's first match", async () => {
    const onOpenResult = vi.fn();
    const { rerender } = render(
      <SearchView
        search={searchOver(found("s1", "kyoto", ["a.md", "b.md"]))}
        onOpenResult={onOpenResult}
      />,
    );
    await userEvent.setup().click(screen.getAllByTestId("search-group-toggle")[1]);

    rerender(
      <SearchView search={searchOver(beginSearch("s2", "kyot"))} onOpenResult={onOpenResult} />,
    );
    const list = screen.getByTestId("search-results");
    expect(list.getAttribute("aria-busy")).toBe("true");
    expect(list.className).not.toContain("opacity-60");
    expect(screen.getByTestId("search-summary").textContent).toBe("2 results in 2 files");
    expect(screen.getAllByTestId("search-group-toggle")[1].getAttribute("aria-expanded")).toBe(
      "false",
    );
    await userEvent.setup().type(screen.getByTestId("search-input"), "{ArrowDown}{Enter}");
    expect(onOpenResult).toHaveBeenCalledExactlyOnceWith("a.md", 1, 1, hit("a.md"));

    rerender(
      <SearchView
        search={searchOver(found("s2", "kyot", ["b.md", "c.md"], false))}
        onOpenResult={onOpenResult}
      />,
    );
    expect(screen.getByTestId("search-results").getAttribute("aria-busy")).toBeNull();
    expect(screen.getAllByTestId("search-result-group").map((group) => group.dataset.path)).toEqual(
      ["b.md", "c.md"],
    );
    expect(
      screen.getAllByTestId("search-group-toggle").map((toggle) => toggle.ariaExpanded),
    ).toEqual(["true", "true"]);
    expect(
      screen.getAllByTestId("search-result-row").filter((row) => row.dataset.selected),
    ).toEqual([]);
  });

  it("leaves Search on Escape once no result is selected", async () => {
    const onEscape = vi.fn();
    const user = userEvent.setup();
    render(
      <SearchView
        search={searchOver(found("s1", "kyoto", ["a.md"]))}
        onOpenResult={vi.fn()}
        onEscape={onEscape}
      />,
    );

    // Escape first lets go of a selected result, then leaves.
    await user.type(screen.getByTestId("search-input"), "{ArrowDown}{Escape}");
    expect(onEscape).toHaveBeenCalledTimes(0);
    await user.type(screen.getByTestId("search-input"), "{Escape}");
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});
