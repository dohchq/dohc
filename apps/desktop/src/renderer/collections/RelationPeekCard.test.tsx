// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionRecord, CollectionSchema } from "@dohc/workspace-contracts";
import { bridge } from "../bridge";
import { advanceReopenKey } from "../documentVersionKey";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { FIND_RECORD_PAGE } from "./findCollectionRecord";
import { clearRelationPeekCacheForTests, invalidateRelationPeekCache } from "./relationPeekCache";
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
});
