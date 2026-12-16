// @vitest-environment jsdom
// Conflict and compare IPC results are page-shaped. These pin the two
// surfaces' ends of that contract: the loaded window paints, "Show more
// files" fetches the next page with the continuation, and the count copy
// never states a number that could be under the truth.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceVersionConflict } from "../../ipc/bridgeContract";
import { ConflictReviewDialog, VersionMergeDialog } from "./WorkspaceVersions";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { beginCollectionLineageOperation } from "../collections/collectionLineageGate";
import {
  beginCollectionWriteOperation,
  collectionWriteFailures,
  collectionWritesPaused,
  enqueueCollectionFieldWrite,
  resetCollectionFieldWritesForTests,
} from "../collections/recordFieldWrites";

function conflict(id: string): WorkspaceVersionConflict {
  return {
    conflictId: id,
    path: `${id}.md`,
    sourceVersionId: "v-1",
    targetVersionId: "main",
    origin: "merge",
    contentKind: "text",
    currentText: "main side\n",
    incomingText: "feature side\n",
    baseText: null,
    waitingVersion: null,
  };
}

// findBy/waitFor deadlines are wall-clock, so a loaded machine can spend
// them before the event loop returns to the render. Every async path here is a
// mocked bridge call, so drive it to its end instead of waiting on a clock:
// this drains the pending answers and React's work, and every assertion after
// it is synchronous.
async function settle() {
  await act(async () => {});
}

type ActivityListener = (event: { workspaceId?: string; paths?: string[] }) => void;
const activityListeners = new Set<ActivityListener>();

const bridgeMock = {
  listWorkspaceVersions: vi.fn(),
  listWorkspaceVersionConflicts: vi.fn(),
  resolveWorkspaceVersionConflict: vi.fn(),
  compareWorkspaceVersions: vi.fn(),
  mergeWorkspaceVersion: vi.fn(),
  onWorkspaceActivity: vi.fn(),
};

beforeEach(() => {
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  activityListeners.clear();
  bridgeMock.onWorkspaceActivity.mockImplementation((listener: ActivityListener) => {
    activityListeners.add(listener);
    return () => activityListeners.delete(listener);
  });
  bridgeMock.listWorkspaceVersions.mockResolvedValue({
    versions: [
      { id: "main", name: "Main", kind: "main", createdAtMs: 0, canMergeIntoMain: false },
      { id: "v-1", name: "Feature", kind: "named", createdAtMs: 1, canMergeIntoMain: true },
    ],
    activeVersionId: "v-1",
  });
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  resetCollectionFieldWritesForTests();
  vi.unstubAllGlobals();
});

describe.each(["review", "merge"] as const)("%s conflict resolution write boundary", (surface) => {
  async function openSurface(
    beginLineageOperation: () => Promise<() => void>,
    changed: () => void,
    row = conflict("c-1"),
    onError = vi.fn(),
  ) {
    const conflicts = [row];
    bridgeMock.listWorkspaceVersionConflicts.mockResolvedValue({
      conflicts,
      nextAfterConflictId: null,
    });
    bridgeMock.mergeWorkspaceVersion.mockResolvedValue({
      mergedFileCount: 0,
      unchangedFileCount: 0,
      conflictCount: 1,
      replacedProtectedPaths: [],
      skippedProtectedPaths: [],
      conflicts,
      nextAfterConflictId: null,
    });
    // The initial merge's gate has already released when its conflict cards appear.
    const mergeBegin = vi
      .fn()
      .mockResolvedValueOnce(() => {})
      .mockImplementation(beginLineageOperation);
    const mergeChanged = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(changed);
    const view = render(
      surface === "review" ? (
        <WorkspaceSessionProvider workspaceId="ws-1">
          <ConflictReviewDialog
            workspaceId="ws-1"
            beginLineageOperation={beginLineageOperation}
            onWorkspaceStateChanged={changed}
            onClose={() => {}}
            onError={onError}
          />
        </WorkspaceSessionProvider>
      ) : (
        <VersionMergeDialog
          workspaceId="ws-1"
          source={{
            id: "v-1",
            name: "Feature",
            kind: "named",
            createdAtMs: 1,
            canMergeIntoMain: true,
          }}
          beginLineageOperation={mergeBegin}
          onWorkspaceStateChanged={mergeChanged}
          onMerged={() => {}}
          onAnsweredAway={() => {}}
          onConflictError={onError}
          onClose={() => {}}
        />
      ),
    );
    if (surface === "merge") fireEvent.click(screen.getByTestId("version-merge-confirm"));
    await settle();
    return view;
  }

  it("refuses resolution over retained input without advancing its lineage", async () => {
    const changed = vi.fn();
    await openSurface(() => beginCollectionLineageOperation("ws-1"), changed);
    const paused = beginCollectionWriteOperation("ws-1");
    enqueueCollectionFieldWrite("ws-1", "tasks", {
      recordId: "rec-1",
      recordPath: "tasks/one.md",
      field: "done",
      value: true,
    });
    paused.release();
    const failure = collectionWriteFailures()[0];
    fireEvent.click(screen.getByTestId("version-conflict-keep-current"));
    await settle();

    expect(bridgeMock.resolveWorkspaceVersionConflict).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(collectionWriteFailures()).toEqual([failure]);
    expect(screen.getByTestId("version-conflict-error").textContent).toContain(
      "Retry or discard it",
    );
    expect(collectionWritesPaused("ws-1")).toBe(false);
  });

  it("releases the pause and reopens the editors after a failed resolution", async () => {
    bridgeMock.resolveWorkspaceVersionConflict.mockRejectedValue(new Error("Resolution refused"));
    const changed = vi.fn(() => {
      expect(collectionWritesPaused("ws-1")).toBe(true);
    });
    await openSurface(() => beginCollectionLineageOperation("ws-1"), changed);
    fireEvent.click(screen.getByTestId("version-conflict-keep-current"));
    await settle();
    expect(screen.getByTestId("version-conflict-error").textContent).toBe("Resolution refused");
    // Main closed the open documents before the resolve failed.
    expect(changed).toHaveBeenCalledOnce();
    expect(collectionWritesPaused("ws-1")).toBe(false);
  });
});

describe("ConflictReviewDialog paging", () => {
  it("loads the next page with the continuation and appends it", async () => {
    bridgeMock.listWorkspaceVersionConflicts.mockImplementation(
      async (payload: { afterConflictId?: string }) =>
        payload.afterConflictId === undefined
          ? { conflicts: [conflict("c-1")], nextAfterConflictId: "c-1" }
          : { conflicts: [conflict("c-2")], nextAfterConflictId: null },
    );
    render(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <ConflictReviewDialog
          beginLineageOperation={async () => () => {}}
          workspaceId="ws-1"
          onWorkspaceStateChanged={() => {}}
          onClose={() => {}}
        />
      </WorkspaceSessionProvider>,
    );
    await settle();
    screen.getByText("More than one file has two copies.", { exact: false });
    expect(screen.getAllByTestId("version-conflict")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("conflict-list-show-more"));
    await settle();
    screen.getByText("2 files have two copies.", { exact: false });
    expect(screen.getAllByTestId("version-conflict")).toHaveLength(2);
    expect(screen.queryByTestId("conflict-list-show-more")).toBeNull();
    expect(bridgeMock.listWorkspaceVersionConflicts.mock.calls).toEqual([
      [{ workspaceId: "ws-1" }],
      [{ workspaceId: "ws-1", afterConflictId: "c-1" }],
    ]);
  });

  it("says what failed when the next page does not load, and keeps the retry", async () => {
    bridgeMock.listWorkspaceVersionConflicts.mockImplementation(
      async (payload: { afterConflictId?: string }) => {
        if (payload.afterConflictId === undefined) {
          return { conflicts: [conflict("c-1")], nextAfterConflictId: "c-1" };
        }
        throw new Error("daemon busy");
      },
    );
    render(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <ConflictReviewDialog
          beginLineageOperation={async () => () => {}}
          workspaceId="ws-1"
          onWorkspaceStateChanged={() => {}}
          onClose={() => {}}
        />
      </WorkspaceSessionProvider>,
    );
    await settle();
    fireEvent.click(screen.getByTestId("conflict-list-show-more"));
    await settle();
    screen.getByRole("alert");
    expect(screen.getAllByTestId("version-conflict")).toHaveLength(1);
    const showMore = screen.getByTestId("conflict-list-show-more") as HTMLButtonElement;
    expect(
      showMore.textContent,
      "clear loadingMore only in the success path -> the button reads 'Loading…', disabled, forever after a failed page and this assertion fails.",
    ).toBe("Show more files");
    expect(showMore.disabled).toBe(false);
  });
});

describe("ConflictReviewDialog read failure", () => {
  it("offers Try again, which reads the conflicts again", async () => {
    bridgeMock.listWorkspaceVersionConflicts
      .mockRejectedValueOnce(new Error("daemon busy"))
      .mockResolvedValue({ conflicts: [conflict("c-1")], nextAfterConflictId: null });
    render(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <ConflictReviewDialog
          beginLineageOperation={async () => () => {}}
          workspaceId="ws-1"
          onWorkspaceStateChanged={() => {}}
          onClose={() => {}}
        />
      </WorkspaceSessionProvider>,
    );
    await settle();
    expect(screen.queryByTestId("version-conflict")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.getAllByTestId("version-conflict")).toHaveLength(1);
    expect(bridgeMock.listWorkspaceVersionConflicts).toHaveBeenCalledTimes(2);
  });
});
