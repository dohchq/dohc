// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import { useShellError } from "./useShellError";
import { forgetSyncFailureNoticesForTests, useSyncFailureNotice } from "./useSyncFailureNotice";

afterEach(() => {
  cleanup();
  forgetSyncFailureNoticesForTests();
});

type Failure = NonNullable<SyncStatusResult["syncFailure"]>;

const HEALTHY: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: null,
  historyRecordingUnavailable: false,
  historyShareView: false,
  liveSessionsGeneration: 0,
};

function unreachable(sinceMs: number, attempts: number): Failure {
  return {
    cause: "server-unreachable",
    detail: `RelayUnreachableError: attempt ${attempts}`,
    sinceMs,
    attempts,
  };
}

function renderNotice(
  initial: Failure,
  retryCloudSync = vi.fn(
    async (_id: string, _reason: "person" | "reconnect"): Promise<SyncStatusResult> => HEALTHY,
  ),
) {
  const view = renderHook(
    ({ failure }: { failure: Failure }) => {
      const errors = useShellError("ws-a");
      const notice = useSyncFailureNotice({
        workspaceId: "ws-a",
        failure,
        retryCloudSync,
        report: errors.reportSyncFailure,
        clear: errors.clearSyncFailure,
      });
      return { errors, notice };
    },
    { initialProps: { failure: initial } },
  );
  const rows = () => view.result.current.errors.shellErrors;
  const toasts = () => rows().filter((row) => !row.seen);
  return { ...view, rows, toasts };
}

describe("useSyncFailureNotice", () => {
  it("toasts when a retry the person asked for fails, and clears when it works", async () => {
    const retryCloudSync = vi
      .fn(async (_id: string): Promise<SyncStatusResult> => HEALTHY)
      .mockImplementationOnce(async () => ({
        ...HEALTHY,
        state: "sync-failed",
        syncFailure: unreachable(100, 2),
      }));
    const view = renderNotice(unreachable(100, 1), retryCloudSync);
    act(() => view.result.current.errors.hideShellError(view.rows()[0]!.id));
    expect(view.toasts()).toEqual([]);

    act(() => view.result.current.errors.retryShellError(view.rows()[0]!.id));
    await waitFor(() => expect(view.toasts()).toHaveLength(1));
    expect(retryCloudSync).toHaveBeenCalledWith("ws-a", "person");

    act(() => view.result.current.errors.retryShellError(view.rows()[0]!.id));
    await waitFor(() => expect(retryCloudSync).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.rows()).toEqual([]));
  });

  it("says a limit was reached once, even after the outage before it was dismissed", () => {
    const view = renderNotice(unreachable(100, 1));
    const show = (failure: Failure) => view.rerender({ failure });
    const dismiss = () =>
      act(() => {
        view.result.current.notice.noteDismissed();
        view.result.current.errors.clearSyncFailure();
      });
    const refused = (attempts: number): Failure => ({
      cause: "limit-reached",
      detail: "RelayLimitReachedError: The server refused this at a limit.",
      sinceMs: 100,
      attempts,
    });
    dismiss();
    show(unreachable(100, 2));
    expect(view.rows()).toEqual([]);
    show(refused(3));
    expect(view.toasts()).toHaveLength(1);
    expect(view.rows()[0]).toMatchObject({ target: { to: "sync-settings" } });
    dismiss();
    show(refused(4));
    expect(view.rows()).toEqual([]);
  });

  it("names each file to close, even after the notice before it was dismissed", () => {
    const view = renderNotice(unreachable(100, 1));
    const words = (path: string) =>
      `dohc could not sync this workspace because another program has ${path} open. Close the file there. dohc will keep trying to sync.`;
    const blockedBy = (path: string, attempts: number) =>
      view.rerender({
        failure: { cause: "files-blocked", detail: words(path), sinceMs: 100, attempts },
      });
    const dismiss = () =>
      act(() => {
        view.result.current.errors.clearSyncFailure();
        view.result.current.notice.noteDismissed();
      });
    dismiss();
    blockedBy("a.png", 2);
    expect(view.toasts()).toEqual([expect.objectContaining({ message: words("a.png") })]);
    dismiss();
    blockedBy("a.png", 3);
    expect(view.rows()).toEqual([]);
    blockedBy("b.png", 4);
    expect(view.toasts()).toEqual([expect.objectContaining({ message: words("b.png") })]);
  });
});
