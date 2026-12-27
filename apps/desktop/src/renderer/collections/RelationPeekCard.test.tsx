// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionRecord, CollectionSchema } from "@dohc/workspace-contracts";
import { bridge } from "../bridge";
import { advanceReopenKey } from "../documentVersionKey";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { deferred } from "../../testing/deferred";
import type { WorkspaceActivityEvent } from "../../ipc/bridgeContract";
import { clearRelationPeekCacheForTests } from "./relationPeekCache";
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

function makeRecord(index: number, title = `Project ${index}`): CollectionRecord {
  const id = `rec_${index}`;
  return {
    id,
    path: `Projects/item-${index}.md`,
    conflicted: false,
    values: [
      {
        field: "title",
        value: title,
        validation: { status: "valid" },
        resolvedRelations: [],
      },
      { field: "status", value: "Active", validation: { status: "valid" }, resolvedRelations: [] },
    ],
  };
}

function peek(workspaceId: string) {
  const target = {
    field: { name: "Project", type: "relation" as const, collection: "Projects", many: false },
    collectionPath: "Projects",
    recordId: "rec_2",
    label: "Project 2",
    missing: false,
  };
  return (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <RelationPeekCard
        workspaceId={workspaceId}
        target={target}
        includeExcerpt={false}
        renderChip={(aria) => (
          <button type="button" aria-describedby={aria["aria-describedby"]}>
            {target.label}
          </button>
        )}
      />
    </WorkspaceSessionProvider>
  );
}

describe("RelationPeekCard cache", () => {
  it("ignores stale scans and refreshes on file, version or workspace changes", async () => {
    const first = deferred();
    let activity!: (event: WorkspaceActivityEvent) => void;
    const records = Array.from({ length: 10 }, (_, index) => makeRecord(index));
    const page = { records, totalCount: records.length, nextCursor: null };
    const queryCollectionRecords = vi
      .fn(async () => page)
      .mockImplementationOnce(async () => {
        await first.promise;
        return { records: [makeRecord(2, "Old project")], totalCount: 1, nextCursor: null };
      });
    vi.mocked(bridge).mockReturnValue({
      getCollection: async () => ({
        path: "Projects",
        objectId: "col-projects",
        status: "valid",
        reasons: [],
        recordCount: records.length,
        schema: SCHEMA,
      }),
      queryCollectionRecords,
      onWorkspaceActivity: (listener: typeof activity) => {
        activity = listener;
        return () => {};
      },
    } as unknown as ReturnType<typeof bridge>);

    const view = render(peek("ws-1"));
    const chip = view.getByRole("button", { name: "Project 2" });
    fireEvent.focus(chip);
    await waitFor(() => expect(queryCollectionRecords).toHaveBeenCalledOnce());

    // The file changes while the first scan is paused.
    act(() => {
      activity({ workspaceId: "ws-1", paths: ["Projects/item-2.md"] });
    });
    await waitFor(() => expect(queryCollectionRecords).toHaveBeenCalledTimes(2));
    await act(async () => first.resolve());
    await waitFor(() =>
      expect(view.getByTestId("relation-peek-card").textContent).toContain("Project 2"),
    );

    // Reopening uses the new result even after the old scan finishes.
    fireEvent.blur(chip);
    fireEvent.focus(chip);
    await waitFor(() =>
      expect(view.getByTestId("relation-peek-card").textContent).toContain("Project 2"),
    );
    expect(queryCollectionRecords).toHaveBeenCalledTimes(2);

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
    view.rerender(peek("ws-2"));
    fireEvent.focus(view.getByRole("button", { name: "Project 2" }));
    await waitFor(() => expect(queryCollectionRecords).toHaveBeenCalledTimes(1));
  });
});
