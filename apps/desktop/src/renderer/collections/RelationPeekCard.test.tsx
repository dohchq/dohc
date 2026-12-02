// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionRecord, CollectionSchema } from "@dohc/workspace-contracts";
import type { WorkspaceActivityEvent } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { advanceReopenKey } from "../documentVersionKey";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { FIND_RECORD_LIMIT, FIND_RECORD_PAGE } from "./findCollectionRecord";
import {
  clearRelationPeekCacheForTests,
  invalidateRelationPeekCache,
  relationPeekGeneration,
} from "./relationPeekCache";
import { RelationPeekCard } from "./RelationPeekCard";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));

afterEach(() => {
  cleanup();
  clearRelationPeekCacheForTests();
  vi.useRealTimers();
  vi.clearAllMocks();
});

const SCHEMA: CollectionSchema = {
  name: "Projects",
  description: null,
  fields: [
    { name: "title", type: "text" },
    { name: "status", type: "select", options: ["Planned", "Active", "Done"] },
  ],
  views: [],
};

function makeRecord(index: number): CollectionRecord {
  const id = `rec_${index}`;
  return {
    id,
    path: `Projects/item-${index}.md`,
    conflicted: false,
    values: [
      {
        field: "title",
        value: `Project ${index}`,
        validation: { status: "valid" },
        resolvedRelations: [],
      },
      { field: "status", value: "Active", validation: { status: "valid" }, resolvedRelations: [] },
    ],
  };
}

function makePaginatedMock(total: number) {
  const records = Array.from({ length: total }, (_, index) => makeRecord(index));
  const queryCollectionRecords = vi.fn(
    async (params: {
      collectionPath: string;
      cursor?: { sortValues: unknown[]; recordPath: string; recordId: string };
      limit?: number;
    }) => {
      const start = params.cursor
        ? records.findIndex((entry) => entry.id === params.cursor!.recordId) + 1
        : 0;
      const limit = params.limit ?? FIND_RECORD_PAGE;
      const slice = records.slice(start, start + limit);
      const last = slice.at(-1);
      const hasMore = start + slice.length < total;
      return {
        records: slice,
        totalCount: total,
        nextCursor:
          hasMore && last ? { sortValues: [], recordPath: last.path, recordId: last.id } : null,
      };
    },
  );
  const getCollection = vi.fn(async () => ({
    path: "Projects",
    objectId: "col-projects",
    status: "valid",
    reasons: [],
    recordCount: total,
    schema: SCHEMA,
  }));
  const readWorkspaceText = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    text: `---\ntitle: Excerpt\n---\n\nBody for ${relativePath}.`,
    truncated: false,
  }));
  return { records, queryCollectionRecords, getCollection, readWorkspaceText };
}

function renderChip(props: {
  workspaceId?: string;
  recordId: string;
  label?: string;
  includeExcerpt?: boolean;
}) {
  const workspaceId = props.workspaceId ?? "ws-1";
  const target = {
    field: { name: "Project", type: "relation" as const, collection: "Projects", many: false },
    collectionPath: "Projects",
    recordId: props.recordId,
    label: props.label ?? props.recordId,
    missing: false,
  };
  return render(
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <RelationPeekCard
        workspaceId={workspaceId}
        target={target}
        includeExcerpt={props.includeExcerpt ?? false}
        renderChip={(aria) => (
          <button type="button" aria-describedby={aria["aria-describedby"]}>
            {target.label}
          </button>
        )}
      />
    </WorkspaceSessionProvider>,
  );
}

describe("RelationPeekCard caching, invalidation, and error handling", () => {
  it("scans a 5,000-record Collection once, hits cache on re-hover, reuses scan for excerpt, and probes known place after TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const mock = makePaginatedMock(FIND_RECORD_LIMIT);
    let activityHandler: ((event: WorkspaceActivityEvent) => void) | null = null;
    const onWorkspaceActivity = vi.fn((cb: (event: WorkspaceActivityEvent) => void) => {
      activityHandler = cb;
      return () => {
        activityHandler = null;
      };
    });
    vi.mocked(bridge).mockReturnValue({
      ...mock,
      onWorkspaceActivity,
    } as unknown as ReturnType<typeof bridge>);

    const lastId = `rec_${FIND_RECORD_LIMIT - 1}`;
    const view = renderChip({ recordId: lastId, label: "Last Project", includeExcerpt: false });
    const chip = view.getByRole("button", { name: "Last Project" });

    // First hover scans all 10 pages (5,000 records).
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("relation-peek-card"));
    await waitFor(() => expect(card.textContent).toContain(`Project ${FIND_RECORD_LIMIT - 1}`));
    expect(mock.queryCollectionRecords).toHaveBeenCalledTimes(FIND_RECORD_LIMIT / FIND_RECORD_PAGE);
    expect(mock.getCollection).toHaveBeenCalledTimes(1);
    expect(mock.readWorkspaceText).not.toHaveBeenCalled();

    // Re-hover hits cache with 0 extra scans or schema reads.
    fireEvent.blur(chip);
    mock.queryCollectionRecords.mockClear();
    mock.getCollection.mockClear();
    fireEvent.focus(chip);
    await waitFor(() =>
      expect(view.getByTestId("relation-peek-card").textContent).toContain(
        `Project ${FIND_RECORD_LIMIT - 1}`,
      ),
    );
    expect(mock.queryCollectionRecords).not.toHaveBeenCalled();
    expect(mock.getCollection).not.toHaveBeenCalled();

    // Switching to panel peek (includeExcerpt: true) reuses cached scan and only reads text once.
    fireEvent.blur(chip);
    view.rerender(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <RelationPeekCard
          workspaceId="ws-1"
          target={{
            field: { name: "Project", type: "relation", collection: "Projects", many: false },
            collectionPath: "Projects",
            recordId: lastId,
            label: "Last Project",
            missing: false,
          }}
          includeExcerpt
          renderChip={(aria) => (
            <button type="button" aria-describedby={aria["aria-describedby"]}>
              Last Project
            </button>
          )}
        />
      </WorkspaceSessionProvider>,
    );
    fireEvent.focus(view.getByRole("button", { name: "Last Project" }));
    await waitFor(() =>
      expect(view.getByTestId("relation-peek-card").textContent).toContain(
        `Body for Projects/item-${FIND_RECORD_LIMIT - 1}.md.`,
      ),
    );
    expect(mock.queryCollectionRecords).not.toHaveBeenCalled();
    expect(mock.readWorkspaceText).toHaveBeenCalledTimes(1);

    // After TTL expires, re-hover uses the cached RecordPlace cursor for a 1-record check instead of a 10-page rescan.
    fireEvent.blur(view.getByRole("button", { name: "Last Project" }));
    mock.queryCollectionRecords.mockClear();
    mock.readWorkspaceText.mockClear();
    vi.setSystemTime(Date.now() + 31_000);
    fireEvent.focus(view.getByRole("button", { name: "Last Project" }));
    await waitFor(() => expect(mock.queryCollectionRecords).toHaveBeenCalledTimes(1));
    expect(mock.queryCollectionRecords).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: 1,
        cursor: expect.objectContaining({ recordId: `rec_${FIND_RECORD_LIMIT - 2}` }),
      }),
    );

    // Workspace activity on the target Collection invalidates and refreshes open peek.
    expect(activityHandler).not.toBeNull();
    mock.queryCollectionRecords.mockClear();
    act(() => {
      activityHandler!({ workspaceId: "ws-1", paths: ["Projects/item-4999.md"] });
    });
    await waitFor(() =>
      expect(mock.queryCollectionRecords).toHaveBeenCalledTimes(
        FIND_RECORD_LIMIT / FIND_RECORD_PAGE,
      ),
    );
  });

  it("never refills the cache from a paused scan invalidated mid-flight and invalidates on version/workspace switch", async () => {
    let releasePage!: () => void;
    const mock = makePaginatedMock(10);
    let pauseFirst = true;
    const queryCollectionRecords = vi.fn(
      async (params: { collectionPath: string; offset?: number; limit?: number }) => {
        if (pauseFirst) {
          pauseFirst = false;
          await new Promise<void>((resolve) => {
            releasePage = resolve;
          });
        }
        return mock.queryCollectionRecords(params);
      },
    );
    vi.mocked(bridge).mockReturnValue({
      ...mock,
      queryCollectionRecords,
      onWorkspaceActivity: vi.fn(() => () => {}),
    } as unknown as ReturnType<typeof bridge>);

    const view = renderChip({ recordId: "rec_2", label: "Project 2" });
    const chip = view.getByRole("button", { name: "Project 2" });
    fireEvent.focus(chip);
    await waitFor(() => expect(releasePage).toBeDefined());

    // Invalidate while the first scan is paused; the newer generation starts and the stale reply cannot refill.
    act(() => {
      invalidateRelationPeekCache("ws-1", "Projects");
    });
    releasePage();
    await waitFor(() =>
      expect(view.getByTestId("relation-peek-card").textContent).toContain("Project 2"),
    );

    // Advancing the workspace reopen/version epoch clears cached entries.
    fireEvent.blur(chip);
    queryCollectionRecords.mockClear();
    act(() => {
      advanceReopenKey("ws-1");
    });
    fireEvent.focus(chip);
    await waitFor(() => expect(queryCollectionRecords).toHaveBeenCalledTimes(1));

    // Switching workspaces isolates cache sessions completely.
    fireEvent.blur(chip);
    queryCollectionRecords.mockClear();
    view.rerender(
      <WorkspaceSessionProvider workspaceId="ws-2">
        <RelationPeekCard
          workspaceId="ws-2"
          target={{
            field: { name: "Project", type: "relation", collection: "Projects", many: false },
            collectionPath: "Projects",
            recordId: "rec_2",
            label: "Project 2",
            missing: false,
          }}
          includeExcerpt={false}
          renderChip={(aria) => (
            <button type="button" aria-describedby={aria["aria-describedby"]}>
              Project 2
            </button>
          )}
        />
      </WorkspaceSessionProvider>,
    );
    fireEvent.focus(view.getByRole("button", { name: "Project 2" }));
    await waitFor(() => expect(queryCollectionRecords).toHaveBeenCalledTimes(1));
  });

  it("shows a keyboard-accessible Try again on transient read errors and keeps access refusals as Unavailable", async () => {
    const mock = makePaginatedMock(5);
    const getCollection = vi
      .fn()
      .mockRejectedValueOnce(new Error("The workspace engine is not running."))
      .mockImplementationOnce(mock.getCollection)
      .mockRejectedValueOnce(new Error("Outside shared scope."));
    vi.mocked(bridge).mockReturnValue({
      ...mock,
      getCollection,
      onWorkspaceActivity: vi.fn(() => () => {}),
    } as unknown as ReturnType<typeof bridge>);

    const view = renderChip({ recordId: "rec_1", label: "Project 1" });
    const chip = view.getByRole("button", { name: "Project 1" });
    fireEvent.focus(chip);

    const card = await waitFor(() => view.getByTestId("relation-peek-card"));
    await waitFor(() => expect(view.getByTestId("peek-read-error")).toBeTruthy());
    expect(card.getAttribute("role")).toBe("region");
    const retry = view.getByRole("button", { name: "Try again", hidden: true });
    retry.focus();
    fireEvent.click(retry);

    await waitFor(() => expect(card.textContent).toContain("Project 1"));
    expect(card.getAttribute("role")).toBe("tooltip");
    expect(document.activeElement).toBe(chip);

    // Permanent refusal never offers Try again and leaks zero record details.
    fireEvent.blur(chip);
    act(() => {
      invalidateRelationPeekCache("ws-1", "Projects");
    });
    fireEvent.focus(chip);
    const refusedCard = await waitFor(() => view.getByTestId("relation-peek-card"));
    await waitFor(() => expect(refusedCard.textContent).toContain("Unavailable"));
    expect(view.queryByRole("button", { name: "Try again", hidden: true })).toBeNull();
    expect(refusedCard.textContent).not.toContain("Project 1");
  });

  it("evicts least-recently-used entries past the 64-entry bound and caches limit results beyond 5,000 records", async () => {
    const mock = makePaginatedMock(70);
    vi.mocked(bridge).mockReturnValue({
      ...mock,
      onWorkspaceActivity: vi.fn(() => () => {}),
    } as unknown as ReturnType<typeof bridge>);

    const renderId = (recordId: string) => (
      <WorkspaceSessionProvider workspaceId="ws-lru">
        <RelationPeekCard
          workspaceId="ws-lru"
          target={{
            field: { name: "Project", type: "relation", collection: "Projects", many: false },
            collectionPath: "Projects",
            recordId,
            label: recordId,
            missing: false,
          }}
          includeExcerpt={false}
          renderChip={(aria) => (
            <button type="button" aria-describedby={aria["aria-describedby"]}>
              Chip
            </button>
          )}
        />
      </WorkspaceSessionProvider>
    );

    const view = render(renderId("rec_0"));
    for (let i = 0; i < 66; i++) {
      view.rerender(renderId(`rec_${i}`));
      const chip = view.getByRole("button", { name: "Chip" });
      fireEvent.focus(chip);
      await waitFor(() =>
        expect(view.getByTestId("relation-peek-card").textContent).toContain(`Project ${i}`),
      );
      fireEvent.blur(chip);
    }

    // rec_0 was evicted past the 64-entry cap, while rec_65 is still hot in cache.
    mock.queryCollectionRecords.mockClear();
    view.rerender(renderId("rec_65"));
    fireEvent.focus(view.getByRole("button", { name: "Chip" }));
    await waitFor(() =>
      expect(view.getByTestId("relation-peek-card").textContent).toContain("Project 65"),
    );
    expect(mock.queryCollectionRecords).not.toHaveBeenCalled();
    fireEvent.blur(view.getByRole("button", { name: "Chip" }));

    view.rerender(renderId("rec_0"));
    fireEvent.focus(view.getByRole("button", { name: "Chip" }));
    await waitFor(() => expect(mock.queryCollectionRecords).toHaveBeenCalledTimes(1));
  });

  it("catches workspace activity during the very first scan and strictly advances generation across collection and visibility invalidations", async () => {
    let activityHandler: ((event: WorkspaceActivityEvent) => void) | null = null;
    let releaseFirstScan!: () => void;
    let scanCount = 0;
    const mock = makePaginatedMock(3);
    const queryCollectionRecords = vi.fn(
      async (params: Parameters<typeof mock.queryCollectionRecords>[0]) => {
        scanCount += 1;
        if (scanCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstScan = resolve;
          });
        }
        return mock.queryCollectionRecords(params);
      },
    );
    vi.mocked(bridge).mockReturnValue({
      ...mock,
      queryCollectionRecords,
      onWorkspaceActivity: vi.fn((cb: (event: WorkspaceActivityEvent) => void) => {
        activityHandler = cb;
        return () => {
          activityHandler = null;
        };
      }),
    } as unknown as ReturnType<typeof bridge>);

    const view = renderChip({ recordId: "rec_1", label: "Project 1" });
    fireEvent.focus(view.getByRole("button", { name: "Project 1" }));
    await waitFor(() => expect(releaseFirstScan).toBeDefined());
    expect(activityHandler).not.toBeNull();

    // Edit arrives during the first scan before anything is cached.
    const genBefore = relationPeekGeneration("ws-1", "Projects");
    act(() => {
      activityHandler!({ workspaceId: "ws-1", paths: ["Projects/item-1.md"] });
    });
    const genAfterCol = relationPeekGeneration("ws-1", "Projects");
    expect(genAfterCol).toBeGreaterThan(genBefore);

    // Visibility policy change immediately after a per-collection invalidation strictly advances generation.
    act(() => {
      activityHandler!({ workspaceId: "ws-1", paths: [".dohc/visibility.toml"] });
    });
    const genAfterVis = relationPeekGeneration("ws-1", "Projects");
    expect(genAfterVis).toBeGreaterThan(genAfterCol);

    releaseFirstScan();
    await waitFor(() =>
      expect(view.getByTestId("relation-peek-card").textContent).toContain("Project 1"),
    );
    expect(queryCollectionRecords.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("does not extend TTL on cache hits and keeps the first record start cursor on expiry", async () => {
    let now = 1_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const mock = makePaginatedMock(10);
      vi.mocked(bridge).mockReturnValue({
        ...mock,
        onWorkspaceActivity: vi.fn(() => () => {}),
      } as unknown as ReturnType<typeof bridge>);

      const view = renderChip({ recordId: "rec_0", label: "Project 0" });
      const chip = view.getByRole("button", { name: "Project 0" });
      fireEvent.focus(chip);
      await waitFor(() =>
        expect(view.getByTestId("relation-peek-card").textContent).toContain("Project 0"),
      );
      expect(mock.queryCollectionRecords).toHaveBeenCalledTimes(1);
      fireEvent.blur(chip);

      // Reopen at 20s: pure cache hit must NOT renew the original 30s TTL.
      now = 21_000;
      fireEvent.focus(chip);
      await waitFor(() =>
        expect(view.getByTestId("relation-peek-card").textContent).toContain("Project 0"),
      );
      expect(mock.queryCollectionRecords).toHaveBeenCalledTimes(1);
      fireEvent.blur(chip);

      // At 32s (past original 30s TTL, only 11s after hit): entry expires and probes start cursor with limit: 1.
      now = 32_000;
      mock.queryCollectionRecords.mockClear();
      fireEvent.focus(chip);
      await waitFor(() => expect(mock.queryCollectionRecords).toHaveBeenCalledTimes(1));
      expect(mock.queryCollectionRecords).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        collectionPath: "Projects",
        resolveRelations: false,
        limit: 1,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });
});
