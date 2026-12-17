// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  WorkspaceSearchPayload,
  WorkspaceSearchStartResult,
} from "../../../../desktop/src/ipc/bridgeContract";
import type { SearchResultsEvent } from "../../../../desktop/src/ipc/bridgeContract";
import {
  useWorkspaceSearch,
  type SearchRunOptions,
  type WorkspaceSearchApi,
} from "./useWorkspaceSearch";

let searchResultsListener: ((event: SearchResultsEvent) => void) | null = null;
const bridgeMock = {
  searchWorkspace:
    vi.fn<(payload: WorkspaceSearchPayload) => Promise<WorkspaceSearchStartResult>>(),
  cancelWorkspaceSearch: vi.fn(async () => undefined),
  onSearchResults: vi.fn((listener: (event: SearchResultsEvent) => void) => {
    searchResultsListener = listener;
    return () => {
      searchResultsListener = null;
    };
  }),
};

vi.mock("../../../../desktop/src/renderer/bridge", () => ({
  bridge: () => bridgeMock,
}));

const options: SearchRunOptions = {
  query: "needle",
  caseSensitive: false,
  wholeWord: false,
  regex: false,
};
const reportSearchError = vi.fn<(error: unknown, retry: () => void) => void>();
const clearSearchError = vi.fn<() => void>();

beforeEach(() => {
  vi.clearAllMocks();
  searchResultsListener = null;
  bridgeMock.searchWorkspace.mockReset();
  bridgeMock.searchWorkspace.mockResolvedValue({ status: "accepted" });
  bridgeMock.cancelWorkspaceSearch.mockResolvedValue(undefined);
  bridgeMock.onSearchResults.mockImplementation((listener) => {
    searchResultsListener = listener;
    return () => {
      searchResultsListener = null;
    };
  });
});

afterEach(() => cleanup());

describe("useWorkspaceSearch", () => {
  it("keeps an updating workspace search pending and retries it", async () => {
    vi.useFakeTimers();
    try {
      bridgeMock.searchWorkspace
        .mockResolvedValueOnce({
          status: "refused",
          code: "workspace-updating",
        })
        .mockResolvedValueOnce({ status: "accepted" });
      const view = renderHook(() =>
        useWorkspaceSearch("workspace-1", reportSearchError, clearSearchError),
      );

      await act(async () => {
        view.result.current.run(options);
        await Promise.resolve();
      });

      const firstPayload = bridgeMock.searchWorkspace.mock.calls[0]?.[0];
      expect(view.result.current.model).toMatchObject({
        searchId: firstPayload.searchId,
        status: "updating",
        totalMatches: 0,
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(bridgeMock.searchWorkspace).toHaveBeenCalledTimes(2);
      expect(bridgeMock.searchWorkspace.mock.calls[1]?.[0]).toEqual(firstPayload);
      expect(view.result.current.model.status).toBe("searching");

      act(() => {
        searchResultsListener?.({
          searchId: firstPayload.searchId,
          entries: [],
          done: true,
          limitHit: false,
        });
      });
      expect(view.result.current.model.status).toBe("complete");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a current invocation failure with a retry that starts the search again", async () => {
    const onError = vi.fn<(error: unknown, retry: () => void) => void>();
    bridgeMock.searchWorkspace
      .mockRejectedValueOnce(new Error("Workspace search stopped"))
      .mockResolvedValueOnce({ status: "accepted" });
    const view = renderHook(() => useWorkspaceSearch("workspace-1", onError, clearSearchError));

    await act(async () => {
      view.result.current.run(options);
      await Promise.resolve();
    });

    expect(view.result.current.model).toMatchObject({
      searchId: null,
      status: "idle",
      totalMatches: 0,
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toEqual(new Error("Workspace search stopped"));

    act(() => onError.mock.calls[0]?.[1]());

    expect(bridgeMock.searchWorkspace).toHaveBeenCalledTimes(2);
    expect(bridgeMock.searchWorkspace.mock.calls[1]?.[0]).toMatchObject({
      workspaceId: "workspace-1",
      query: "needle",
    });
    expect(bridgeMock.searchWorkspace.mock.calls[1]?.[0].searchId).not.toBe(
      bridgeMock.searchWorkspace.mock.calls[0]?.[0].searchId,
    );
    expect(view.result.current.model.status).toBe("searching");
  });

  it("never renders the previous workspace's query or results during replacement", () => {
    const snapshots: Array<Pick<WorkspaceSearchApi, "model" | "criteria">> = [];
    let search!: WorkspaceSearchApi;
    function Probe({ workspaceId }: { workspaceId: string }) {
      search = useWorkspaceSearch(workspaceId, reportSearchError, clearSearchError);
      snapshots.push({ model: search.model, criteria: search.criteria });
      return null;
    }
    const view = render(createElement(Probe, { workspaceId: "workspace-1" }));

    act(() => {
      search.setCriteria({ ...options, includeGlob: "", excludeGlob: "" });
      search.run(options);
    });
    const searchId = bridgeMock.searchWorkspace.mock.calls[0]?.[0].searchId;
    act(() => {
      searchResultsListener?.({
        searchId,
        entries: [
          {
            path: "old-workspace.md",
            line: 1,
            column: 1,
            preview: "needle",
            matchStart: 0,
            matchEnd: 6,
          },
        ],
        done: true,
        limitHit: false,
      });
    });

    snapshots.length = 0;
    view.rerender(createElement(Probe, { workspaceId: "workspace-2" }));

    expect(snapshots[0]?.model).toMatchObject({
      searchId: null,
      status: "idle",
      groups: [],
      totalMatches: 0,
    });
    expect(snapshots[0]?.criteria.query).toBe("");
  });
});
