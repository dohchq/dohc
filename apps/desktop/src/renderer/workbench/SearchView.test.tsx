// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REVEAL_MS } from "../ui/useShownAfter";
import { applyBatch, beginSearch, idleSearchModel, type SearchModel } from "./search-model";
import { type SearchNames, SearchView } from "./SearchView";
import type { SearchCriteria, WorkspaceSearchApi } from "./useWorkspaceSearch";

beforeEach(() => {
  // jsdom has no scrollIntoView; the list scrolls the selected row into view.
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => cleanup());

describe("SearchView", () => {
  it("keeps the live region mounted before search status changes", () => {
    const idleSearch: WorkspaceSearchApi = {
      model: { ...beginSearch("search-1", "needle"), status: "idle" },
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
    const { rerender } = render(<SearchView search={idleSearch} onOpenResult={vi.fn()} />);
    const liveRegion = screen.getByRole("status");
    expect(liveRegion.textContent).toBe("");

    rerender(
      <SearchView
        search={{
          ...idleSearch,
          model: { ...idleSearch.model, status: "searching" },
        }}
        onOpenResult={vi.fn()}
      />,
    );

    expect(screen.getByRole("status")).toBe(liveRegion);
    expect(liveRegion.textContent).toContain("Searching…");
  });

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

  it("names the query that found nothing, not the next one the input holds", () => {
    render(<SearchView search={emptySearch({ query: "agent" })} onOpenResult={vi.fn()} />);

    expect(screen.getByTestId("search-empty-state").textContent).toBe(
      'No files or chats match "agnet".',
    );
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("clears every toggle and filter that narrowed an empty search, and searches again", async () => {
    const search = emptySearch({ regex: true, includeGlob: "*.md" });
    render(<SearchView search={search} onOpenResult={vi.fn()} />);

    const clear = within(screen.getByTestId("search-empty-state")).getByRole("button", {
      name: "Clear filters",
    });
    clear.focus();
    await userEvent.setup().keyboard("{Enter}");

    const widened = {
      query: "agnet",
      caseSensitive: false,
      wholeWord: false,
      regex: false,
      includeGlob: "",
      excludeGlob: "",
    };
    expect(search.setCriteria).toHaveBeenCalledExactlyOnceWith(widened);
    expect(search.run).toHaveBeenCalledExactlyOnceWith({
      ...widened,
      includeGlob: undefined,
      excludeGlob: undefined,
    });
  });

  function LiveSearch(props: { criteria: SearchCriteria }) {
    const [model, setModel] = useState<SearchModel>({
      ...beginSearch("search-1", "agnet"),
      status: "complete",
    });
    const [criteria, setCriteria] = useState(props.criteria);
    return (
      <SearchView
        search={{
          model,
          criteria,
          setCriteria,
          run: (options) => setModel(beginSearch("search-2", options.query)),
          clear: () => setModel(idleSearchModel()),
        }}
        onOpenResult={vi.fn()}
      />
    );
  }

  it("keeps keyboard focus in Search when Clear filters searches again", async () => {
    render(
      <LiveSearch
        criteria={{
          query: "agnet",
          caseSensitive: true,
          wholeWord: false,
          regex: false,
          includeGlob: "",
          excludeGlob: "",
        }}
      />,
    );

    screen.getByRole("button", { name: "Clear filters" }).focus();
    await userEvent.setup().keyboard("{Enter}");

    expect(screen.queryByTestId("search-empty-state")).toBeNull();
    expect(screen.getByTestId("search-view").getAttribute("data-state")).toBe("searching");
    expect(document.activeElement).toBe(screen.getByTestId("search-input"));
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

  it("dims kept results and says Searching only once the wait shows", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <SearchView search={searchOver(found("s1", "kyoto", ["a.md"]))} onOpenResult={vi.fn()} />,
      );
      rerender(
        <SearchView search={searchOver(beginSearch("s2", "kyot"))} onOpenResult={vi.fn()} />,
      );
      act(() => vi.advanceTimersByTime(REVEAL_MS - 1));
      expect(screen.queryByTestId("search-spinner")).toBeNull();

      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByTestId("search-spinner").textContent).toBe("Searching…");
      expect(screen.getByTestId("search-results").className).toContain("opacity-60");
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces kept results at once when the next search finds nothing", () => {
    const { rerender } = render(
      <SearchView search={searchOver(found("s1", "kyoto", ["a.md"]))} onOpenResult={vi.fn()} />,
    );
    rerender(<SearchView search={searchOver(beginSearch("s2", "kyotq"))} onOpenResult={vi.fn()} />);
    rerender(<SearchView search={searchOver(found("s2", "kyotq", []))} onOpenResult={vi.fn()} />);

    expect(screen.queryByTestId("search-results")).toBeNull();
    expect(screen.getByTestId("search-empty-state").textContent).toContain('"kyotq"');
  });

  it("replaces kept results at once when the next search carries a notice", () => {
    const notice = "Search is paused because dohc could not apply the workspace policy.";
    const { rerender } = render(
      <SearchView search={searchOver(found("s1", "kyoto", ["a.md"]))} onOpenResult={vi.fn()} />,
    );
    rerender(
      <SearchView
        search={searchOver({ ...found("s2", "kyot", []), notice })}
        onOpenResult={vi.fn()}
      />,
    );

    expect(screen.queryAllByTestId("search-result-row")).toEqual([]);
    expect(screen.getByTestId("search-policy-notice").textContent).toBe(notice);
  });

  it("keeps a capped search's notice while its results stay on screen", () => {
    const { rerender } = render(
      <SearchView
        search={searchOver({ ...found("s1", "kyoto", ["a.md"]), limitHit: true })}
        onOpenResult={vi.fn()}
      />,
    );
    rerender(<SearchView search={searchOver(beginSearch("s2", "kyot"))} onOpenResult={vi.fn()} />);

    expect(screen.getByTestId("search-cap-notice")).toBeTruthy();
  });

  it("fills the selected row's match and tints the others", async () => {
    render(
      <SearchView
        search={searchOver(found("s1", "kyoto", ["a.md", "b.md"]))}
        onOpenResult={vi.fn()}
      />,
    );
    await userEvent.setup().type(screen.getByTestId("search-input"), "{ArrowDown}");

    const marks = screen
      .getAllByTestId("search-result-row")
      .map((row) => row.querySelector("mark"));
    expect(marks[0]?.className).toContain("bg-match text-bg");
    expect(marks[1]?.className).toContain("bg-match/22 text-ink");
  });

  it("goes back to the tree from its back button, and from Escape with no result selected", async () => {
    const onBack = vi.fn();
    const user = userEvent.setup();
    render(
      <SearchView
        search={searchOver(found("s1", "kyoto", ["a.md"]))}
        onOpenResult={vi.fn()}
        onBack={onBack}
      />,
    );
    const back = screen.getByTestId("search-back-to-files");
    expect(back.textContent).toBe("Back to files");
    await user.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);

    // Escape first lets go of a selected result, then leaves.
    await user.type(screen.getByTestId("search-input"), "{ArrowDown}{Escape}");
    expect(onBack).toHaveBeenCalledTimes(1);
    await user.type(screen.getByTestId("search-input"), "{Escape}");
    expect(onBack).toHaveBeenCalledTimes(2);
  });

  it("shows no back button where nothing hosts the tree", async () => {
    render(<SearchView search={searchOver(found("s1", "kyoto", []))} onOpenResult={vi.fn()} />);
    expect(screen.queryByTestId("search-back-to-files")).toBeNull();
    await userEvent.setup().type(screen.getByTestId("search-input"), "{Escape}");
  });

  const files = [
    "trips/kyoto.md",
    "archive/kyoto.md",
    "kyoto/notes.md",
    "private/kyoto-costs.md",
    "osaka.md",
  ].map((path) => ({ path, kind: "file" as const }));

  function namesFor(overrides: Partial<SearchNames> = {}): SearchNames {
    return {
      files,
      visibility: { status: "ready", rules: [{ path: "private/**", visibility: "hidden" }] },
      onOpen: vi.fn(),
      ...overrides,
    };
  }

  function nothingFound(criteria: Partial<SearchCriteria> = {}): WorkspaceSearchApi {
    return {
      ...searchOver(found("s1", "kyoto", [])),
      criteria: { ...emptySearch(criteria).criteria, query: "kyoto" },
    };
  }

  it("offers files named like the query when nothing matches", async () => {
    const names = namesFor();
    render(<SearchView search={nothingFound()} onOpenResult={vi.fn()} names={names} />);

    const rows = screen.getAllByTestId("search-name-suggestion");
    expect(rows.map((row) => row.textContent)).toEqual(["kyototrips", "kyotoarchive"]);
    await userEvent.setup().click(rows[1]);
    expect(names.onOpen).toHaveBeenCalledExactlyOnceWith("archive/kyoto.md");
  });

  it("names the folder of a same-named file, and nothing for one at the top", () => {
    const names = namesFor({
      files: ["kyoto.md", "trips/kyoto.md"].map((path) => ({ path, kind: "file" as const })),
    });
    render(<SearchView search={nothingFound()} onOpenResult={vi.fn()} names={names} />);

    const labels = screen
      .getAllByTestId("search-name-suggestion")
      .map((row) => [...row.querySelectorAll("span")].map((span) => span.textContent));
    expect(labels).toEqual([["kyoto"], ["kyoto", "trips"]]);
  });

  it("offers no names for a folder match, a hidden file, a filter, or an unread policy", () => {
    const cases: Array<[WorkspaceSearchApi, SearchNames]> = [
      [nothingFound(), namesFor({ files: files.filter((file) => file.path.startsWith("kyoto/")) })],
      [
        nothingFound(),
        namesFor({ files: files.filter((file) => file.path.startsWith("private/")) }),
      ],
      [nothingFound({ includeGlob: "*.md" }), namesFor()],
      [nothingFound(), namesFor({ visibility: { status: "degraded", rules: [] } })],
    ];
    for (const [search, names] of cases) {
      render(<SearchView search={search} onOpenResult={vi.fn()} names={names} />);
      expect(screen.queryByTestId("search-name-suggestions")).toBeNull();
      cleanup();
    }
  });
});
