// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudStopSyncResult, SyncStatusResult } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { useShellError } from "./useShellError";
import {
  forgetCollectionsWaitingNoticesForTests,
  useCollectionsWaitingNotice,
} from "./useCollectionsWaitingNotice";

const bridgeMock = vi.hoisted(() => ({ cloudStopSync: vi.fn() }));
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

afterEach(() => {
  cleanup();
  forgetCollectionsWaitingNoticesForTests();
  bridgeMock.cloudStopSync.mockReset();
});

type Waiting = SyncStatusResult["collectionsWaitingForSync"] | null;

const HEALTHY: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: null,
  historyRecordingUnavailable: false,
  historyShareView: false,
  liveSessionsGeneration: 0,
};

function paused(workspaceId: string, waiting: Waiting): CloudStopSyncResult {
  return {
    workspaceId,
    workspaceSynced: false,
    status: { ...HEALTHY, ...(waiting ? { collectionsWaitingForSync: waiting } : {}) },
  };
}

function pendingPause() {
  const pause = deferred<CloudStopSyncResult>();
  bridgeMock.cloudStopSync.mockReturnValueOnce(pause.promise);
  return pause;
}

type NoticeProps = { workspaceId: string; waiting: Waiting | undefined; paused?: boolean };

function renderNotice(
  initial: { workspaceId?: string; waiting: Waiting | undefined },
  retryCloudSync = vi.fn(
    async (_id: string, _reason: "person"): Promise<SyncStatusResult> => HEALTHY,
  ),
) {
  const openSyncSettings = vi.fn();
  const onPaused = vi.fn();
  const initialProps: NoticeProps = {
    workspaceId: initial.workspaceId ?? "ws-a",
    waiting: initial.waiting,
  };
  const view = renderHook(
    ({ workspaceId, waiting, paused = false }: NoticeProps) => {
      const errors = useShellError(workspaceId);
      const notice = useCollectionsWaitingNotice({
        workspaceId,
        waiting,
        paused,
        retryCloudSync,
        openSyncSettings,
        report: errors.reportCollectionsWaiting,
        reportFailure: errors.reportShellError,
        reportPaused: errors.showSuccessNotice,
        onPaused,
        clear: errors.clearCollectionsWaiting,
      });
      return { errors, notice };
    },
    { initialProps },
  );
  const rows = () => view.result.current.errors.shellErrors;
  const toasts = () => rows().filter((row) => !row.seen);
  const row = (identity?: string) =>
    rows().find((error) =>
      identity ? error.identity === identity : error.kind === "collections-waiting",
    );
  return { ...view, rows, row, toasts, retryCloudSync, openSyncSettings, onPaused };
}

describe("useCollectionsWaitingNotice", () => {
  it("toasts once, offers Try again and Pause sync, and leaves after sync finishes", async () => {
    const view = renderNotice({ waiting: "sync" });
    expect(view.toasts()).toHaveLength(1);
    const row = view.rows()[0]!;
    expect(row.title).toBe("Collection updates are waiting");
    expect(row.message).toBe(
      "Collection updates will continue once sync finishes. To work offline now, pause sync.",
    );
    expect(row.tone).toBe("warning");
    expect(row.kind).toBe("collections-waiting");
    expect(row.action).toMatchObject({ label: "Pause sync", stays: true });
    expect(row.target).toEqual({ to: "sync-settings" });
    act(() => view.result.current.errors.retryShellError(row.id));
    await waitFor(() => expect(view.retryCloudSync).toHaveBeenCalledWith("ws-a", "person"));
    expect(view.rows()).toEqual([]);
    view.rerender({ workspaceId: "ws-a", waiting: null });
    expect(view.rows()).toEqual([]);
  });

  it("drops a pause answer that arrives after the workspace changed", async () => {
    const pause = pendingPause();
    const view = renderNotice({ waiting: "sync" });
    act(() => view.result.current.errors.runShellErrorAction(view.row()!.id));
    view.rerender({ workspaceId: "ws-b", waiting: null });
    await act(async () => pause.resolve(paused("ws-a", null)));
    expect(view.onPaused).not.toHaveBeenCalled();
    expect(view.rows()).toEqual([]);
  });
});
