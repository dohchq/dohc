// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudStopSyncResult, SyncStatusResult } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { useShellError } from "./useShellError";
import {
  collectionsWaitingMessage,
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

function pendingRetry() {
  let settle: {
    resolve: (status: SyncStatusResult) => void;
    reject: (error: unknown) => void;
  } | null = null;
  const retryCloudSync = vi.fn(
    (_id: string, _reason: "person") =>
      new Promise<SyncStatusResult>((resolve, reject) => {
        settle = { resolve, reject };
      }),
  );
  return {
    retryCloudSync,
    answer: (waiting: Waiting) =>
      settle?.resolve({ ...HEALTHY, ...(waiting ? { collectionsWaitingForSync: waiting } : {}) }),
    fail: (error: unknown) => settle?.reject(error),
  };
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

  it("replaces its row on each repeated deferral without another toast", () => {
    const view = renderNotice({ waiting: "sync" });
    act(() => view.result.current.errors.hideShellError(view.rows()[0]!.id));
    for (let pass = 0; pass < 3; pass += 1) {
      view.rerender({ workspaceId: "ws-a", waiting: "sync" });
    }
    expect(view.rows()).toHaveLength(1);
    expect(view.toasts()).toEqual([]);
  });

  it("keeps a dismissed wait dismissed through passes, and shows it again once the wait ended", () => {
    const view = renderNotice({ waiting: "sync" });
    act(() => {
      view.result.current.notice.noteDismissed();
      view.result.current.errors.dismissShellError(view.rows()[0]!.id);
    });
    for (let pass = 0; pass < 3; pass += 1) {
      view.rerender({ workspaceId: "ws-a", waiting: "sync" });
    }
    expect(view.rows()).toEqual([]);
    view.rerender({ workspaceId: "ws-a", waiting: null });
    view.rerender({ workspaceId: "ws-a", waiting: "sync" });
    expect(view.toasts()).toHaveLength(1);
    expect(view.rows()[0]!.message).toBe(collectionsWaitingMessage("sync"));
  });

  it("keeps a dismissed wait dismissed through signing in and out", () => {
    const view = renderNotice({ waiting: "sync" });
    act(() => {
      view.result.current.notice.noteDismissed();
      view.result.current.errors.dismissShellError(view.rows()[0]!.id);
    });
    // Signing in reloads the status, and the new sync engine's passes and
    // signing out report the same wait.
    for (const waiting of [undefined, "sync", "sync", undefined, "sync"] as const) {
      view.rerender({ workspaceId: "ws-a", waiting });
    }
    expect(view.rows()).toEqual([]);
    view.rerender({ workspaceId: "ws-a", waiting: null });
    view.rerender({ workspaceId: "ws-a", waiting: "sync" });
    expect(view.toasts()).toHaveLength(1);
  });

  it("warns while updates wait and reports a failed reopen as a failure", () => {
    const view = renderNotice({ waiting: "sync" });
    expect(view.rows()[0]!.tone).toBe("warning");
    view.rerender({ workspaceId: "ws-a", waiting: "reopen" });
    expect(view.rows()).toHaveLength(1);
    expect(view.rows()[0]!.message).toBe(collectionsWaitingMessage("reopen"));
    expect(view.rows()[0]!.tone).toBeUndefined();
  });

  it("files an ongoing wait without a toast when the shell remounts", () => {
    const first = renderNotice({ waiting: "sync" });
    act(() => first.result.current.errors.hideShellError(first.rows()[0]!.id));
    first.unmount();
    const second = renderNotice({ waiting: "sync" });
    expect(second.rows()).toHaveLength(1);
    expect(second.toasts()).toEqual([]);
  });

  it("waits through a loading status and ends only on a status with no wait", () => {
    const view = renderNotice({ waiting: "sync" });
    view.rerender({ workspaceId: "ws-a", waiting: undefined });
    expect(view.rows()).toHaveLength(1);
    view.rerender({ workspaceId: "ws-a", waiting: null });
    expect(view.rows()).toEqual([]);
  });

  it("keeps a dismissed row dismissed across a remount until the state changes", () => {
    const first = renderNotice({ waiting: "sync" });
    act(() => {
      first.result.current.notice.noteDismissed();
      first.result.current.errors.dismissShellError(first.rows()[0]!.id);
    });
    first.unmount();
    const second = renderNotice({ waiting: "sync" });
    expect(second.rows()).toEqual([]);
    second.rerender({ workspaceId: "ws-a", waiting: "reopen" });
    expect(second.toasts()).toHaveLength(1);
    expect(second.rows()[0]!.message).toBe(collectionsWaitingMessage("reopen"));
  });

  it("toasts again when the person asks and the updates still wait", async () => {
    const retry = pendingRetry();
    const view = renderNotice({ waiting: "sync" }, retry.retryCloudSync);
    act(() => view.result.current.errors.hideShellError(view.rows()[0]!.id));
    act(() => view.result.current.errors.retryShellError(view.rows()[0]!.id));
    await act(async () => retry.answer("sync"));
    await waitFor(() => expect(view.toasts()).toHaveLength(1));
  });

  it("names the reopen when retrying it fails, and its retry asks again", async () => {
    const retry = pendingRetry();
    const view = renderNotice({ waiting: "reopen" }, retry.retryCloudSync);
    expect(view.rows()[0]!.title).toBe("Collection updates are waiting");
    expect(view.rows()[0]!.message).toBe(
      "dohc paused sync but could not reopen this workspace. Updates will continue once it reopens.",
    );
    act(() => view.result.current.errors.retryShellError(view.rows()[0]!.id));
    await act(async () => retry.fail(new Error("open failed")));
    await waitFor(() =>
      expect(view.rows().map((row) => row.identity)).toContain("collections-waiting-retry"),
    );
    const failure = view.rows().find((row) => row.identity === "collections-waiting-retry")!;
    expect(failure.message).toContain("dohc could not reopen this workspace.");
    act(() => view.result.current.errors.retryShellError(failure.id));
    expect(retry.retryCloudSync).toHaveBeenCalledTimes(2);
  });

  it("pauses sync from the row, then clears it and says sync is paused", async () => {
    const pause = pendingPause();
    const view = renderNotice({ waiting: "sync" });
    const id = view.row()!.id;
    act(() => view.result.current.errors.hideShellError(id));

    act(() => view.result.current.errors.runShellErrorAction(id));
    expect(bridgeMock.cloudStopSync).toHaveBeenCalledOnce();
    expect(view.row()).toMatchObject({ id, retryBusy: true });
    expect(view.row()!.action).toMatchObject({ label: "Pausing…", busy: 0, stays: true });
    expect(view.toasts()).toEqual([]);
    act(() => view.result.current.errors.runShellErrorAction(id));
    act(() => view.result.current.errors.retryShellError(id));
    expect(bridgeMock.cloudStopSync).toHaveBeenCalledOnce();
    expect(view.retryCloudSync).not.toHaveBeenCalled();
    expect(view.row()!.id).toBe(id);

    await act(async () => pause.resolve(paused("ws-a", null)));
    expect(view.onPaused).toHaveBeenCalledOnce();
    expect(view.row()).toBeUndefined();
    const done = view.rows().find((error) => error.tone === "success")!;
    expect(done.message).toBe("Paused sync for this workspace.");
    expect(done.target).toEqual({ to: "sync-settings" });
    act(() => view.result.current.errors.runShellErrorAction(done.id));
    expect(view.openSyncSettings).toHaveBeenCalledOnce();
  });

  it("keeps the row when a pause fails, and a pause that then reopens badly drops that failure", async () => {
    const first = pendingPause();
    const view = renderNotice({ waiting: "sync" });
    act(() => view.result.current.errors.runShellErrorAction(view.row()!.id));
    await act(async () => first.reject(new Error("relay closed")));

    expect(view.row()!.action).toMatchObject({ label: "Pause sync" });
    expect(view.row()!.retryBusy).toBeUndefined();
    const failure = view.row("collections-waiting-pause")!;
    expect(failure.message).toContain("dohc could not pause sync for this workspace.");
    expect(view.onPaused).not.toHaveBeenCalled();

    const second = pendingPause();
    act(() => view.result.current.errors.retryShellError(failure.id));
    expect(bridgeMock.cloudStopSync).toHaveBeenCalledTimes(2);
    await act(async () => second.resolve(paused("ws-a", "reopen")));

    expect(view.onPaused).toHaveBeenCalledOnce();
    expect(view.row()!.message).toBe(collectionsWaitingMessage("reopen"));
    expect(view.row()!.action).toEqual({ label: "Sync settings", run: view.openSyncSettings });
    expect(view.row("collections-waiting-pause")).toBeUndefined();
    expect(view.rows().filter((error) => error.tone === "success")).toEqual([]);
  });

  it("keeps a failed pause through the wait ending, drops a failed retry, and a pause that works replaces it", async () => {
    const retry = pendingRetry();
    const first = pendingPause();
    const view = renderNotice({ waiting: "sync" }, retry.retryCloudSync);
    act(() => view.result.current.errors.runShellErrorAction(view.row()!.id));
    await act(async () => first.reject(new Error("relay closed")));
    act(() => view.result.current.errors.retryShellError(view.row()!.id));
    await act(async () => retry.fail(new Error("relay closed")));
    expect(view.row("collections-waiting-retry")!.message).toContain(
      "dohc could not retry sync for this workspace.",
    );
    const failure = view.row("collections-waiting-pause")!;
    expect(failure.message).toContain("dohc could not pause sync for this workspace.");

    view.rerender({ workspaceId: "ws-a", waiting: null });
    expect(view.rows().map((row) => row.id)).toEqual([failure.id]);

    const second = pendingPause();
    act(() => view.result.current.errors.retryShellError(failure.id));
    expect(view.row()).toBeUndefined();
    await act(async () => second.reject(new Error("relay closed")));
    expect(view.row()).toBeUndefined();

    const third = pendingPause();
    act(() =>
      view.result.current.errors.retryShellError(view.row("collections-waiting-pause")!.id),
    );
    await act(async () => third.resolve(paused("ws-a", null)));
    expect(view.rows().map((row) => [row.tone, row.message])).toEqual([
      ["success", "Paused sync for this workspace."],
    ]);
  });

  it("drops a failed pause once sync is paused another way", async () => {
    const first = pendingPause();
    const view = renderNotice({ waiting: "sync" });
    act(() => view.result.current.errors.runShellErrorAction(view.row()!.id));
    await act(async () => first.reject(new Error("relay closed")));
    expect(view.row("collections-waiting-pause")).toBeDefined();
    view.rerender({ workspaceId: "ws-a", waiting: null, paused: true });
    expect(view.rows()).toEqual([]);
  });

  it("keeps a row the person dismissed while pausing gone when the pause fails", async () => {
    const first = pendingPause();
    const view = renderNotice({ waiting: "sync" });
    const id = view.row()!.id;
    act(() => view.result.current.errors.runShellErrorAction(id));
    act(() => {
      view.result.current.errors.dismissShellError(id);
      view.result.current.notice.noteDismissed();
    });
    await act(async () => first.reject(new Error("relay closed")));
    expect(view.row()).toBeUndefined();
    const failure = view.row("collections-waiting-pause")!;

    const second = pendingPause();
    act(() => view.result.current.errors.retryShellError(failure.id));
    expect(bridgeMock.cloudStopSync).toHaveBeenCalledTimes(2);
    expect(view.row()).toBeUndefined();
    await act(async () => second.reject(new Error("relay closed")));
    expect(view.row()).toBeUndefined();
    expect(view.row("collections-waiting-pause")).toBeDefined();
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

  it("drops an answer that arrives after the workspace changed", async () => {
    const retry = pendingRetry();
    const view = renderNotice({ waiting: "sync" }, retry.retryCloudSync);
    act(() => view.result.current.errors.retryShellError(view.rows()[0]!.id));
    view.rerender({ workspaceId: "ws-b", waiting: null });
    await act(async () => retry.answer("sync"));
    expect(view.rows()).toEqual([]);
  });
});
