// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import { useShellError } from "./useShellError";
import {
  forgetSyncFailureNoticesForTests,
  syncFailureNotice,
  useSyncFailureNotice,
} from "./useSyncFailureNotice";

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
  initial: { workspaceId?: string; failure: Failure | null | undefined },
  retryCloudSync = vi.fn(
    async (_id: string, _reason: "person" | "reconnect"): Promise<SyncStatusResult> => HEALTHY,
  ),
) {
  const view = renderHook(
    ({ workspaceId, failure }: { workspaceId: string; failure: Failure | null | undefined }) => {
      const errors = useShellError(workspaceId);
      const notice = useSyncFailureNotice({
        workspaceId,
        failure,
        retryCloudSync,
        report: errors.reportSyncFailure,
        clear: errors.clearSyncFailure,
      });
      return { errors, notice };
    },
    { initialProps: { workspaceId: initial.workspaceId ?? "ws-a", failure: initial.failure } },
  );
  const rows = () => view.result.current.errors.shellErrors;
  const toasts = () => rows().filter((row) => !row.seen);
  return { ...view, rows, toasts, retryCloudSync };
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
    const view = renderNotice({ failure: unreachable(100, 1) }, retryCloudSync);
    act(() => view.result.current.errors.hideShellError(view.rows()[0]!.id));
    expect(view.toasts()).toEqual([]);

    act(() => view.result.current.errors.retryShellError(view.rows()[0]!.id));
    await waitFor(() => expect(view.toasts()).toHaveLength(1));
    expect(retryCloudSync).toHaveBeenCalledWith("ws-a", "person");

    act(() => view.result.current.errors.retryShellError(view.rows()[0]!.id));
    await waitFor(() => expect(retryCloudSync).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.rows()).toEqual([]));
  });

  it("checks the server on coming back online, whether or not a sync failed", () => {
    const view = renderNotice({ failure: null });
    act(() => void window.dispatchEvent(new Event("online")));
    expect(view.retryCloudSync.mock.calls).toEqual([["ws-a", "reconnect"]]);

    view.rerender({ workspaceId: "ws-a", failure: unreachable(100, 1) });
    act(() => void window.dispatchEvent(new Event("online")));
    expect(view.retryCloudSync).toHaveBeenCalledTimes(2);
    expect(view.retryCloudSync).toHaveBeenLastCalledWith("ws-a", "reconnect");
  });

  it("never claims the changes are saved", () => {
    expect(syncFailureNotice(unreachable(1, 1))).toEqual({
      message: "dohc could not reach the server. Check your connection.",
    });
    expect(
      syncFailureNotice({ cause: "unknown", detail: "Error: disk full", sinceMs: 1, attempts: 1 }),
    ).toEqual({ message: "dohc could not sync this workspace. Try again." });
    expect(
      syncFailureNotice({
        cause: "workspace-unavailable",
        detail: "RelayWorkspaceUnavailableError: Relay workspace is unavailable.",
        sinceMs: 1,
        attempts: 1,
      }),
    ).toEqual({
      message:
        "This server doesn't have this workspace for your account. dohc will keep trying to sync.",
    });
  });

  it("names a limit the server refused at, with its figures once they arrive", () => {
    const refused: Failure = {
      cause: "limit-reached",
      detail: "RelayLimitReachedError: The server refused this at a limit.",
      sinceMs: 1,
      attempts: 1,
    };
    const words =
      "dohc can't send new changes because this account or home reached a limit on the server. Changes from your other devices still arrive. Your existing work stays readable and exportable.";
    expect(syncFailureNotice(refused)).toEqual({
      title: "Server limit reached",
      message: words,
      opensSettings: true,
    });
    expect(syncFailureNotice(refused, "Your account uses 5 GB of 5 GB of storage.")).toEqual({
      title: "Server limit reached",
      message: `Your account uses 5 GB of 5 GB of storage. ${words}`,
      opensSettings: true,
    });
  });

  it("says a limit was reached once, even after the outage before it was dismissed", () => {
    const view = renderNotice({ failure: unreachable(100, 1) });
    const show = (failure: Failure) => view.rerender({ workspaceId: "ws-a", failure });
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

  it("says the server came back without the home once, even after the outage was dismissed", () => {
    const view = renderNotice({ failure: unreachable(100, 1) });
    const show = (failure: Failure) => view.rerender({ workspaceId: "ws-a", failure });
    const dismiss = () =>
      act(() => {
        view.result.current.notice.noteDismissed();
        view.result.current.errors.clearSyncFailure();
      });
    const missing = (attempts: number): Failure => ({
      cause: "workspace-unavailable",
      detail: "RelayWorkspaceUnavailableError: Relay workspace is unavailable.",
      sinceMs: 100,
      attempts,
    });
    dismiss();
    show(missing(2));
    expect(view.toasts()).toHaveLength(1);
    expect(view.rows()[0]!.message).toMatch(/doesn't have this workspace/);
    dismiss();
    show(missing(3));
    show(unreachable(100, 4));
    show(missing(5));
    expect(view.rows()).toEqual([]);
  });

  it("stays dismissed after Try again found the home missing", async () => {
    const missing = (attempts: number): Failure => ({
      cause: "workspace-unavailable",
      detail: "RelayWorkspaceUnavailableError: Relay workspace is unavailable.",
      sinceMs: 100,
      attempts,
    });
    const view = renderNotice(
      { failure: unreachable(100, 1) },
      vi.fn(async () => ({
        ...HEALTHY,
        state: "sync-failed" as const,
        syncFailure: missing(2),
      })),
    );
    act(() => view.result.current.errors.retryShellError(view.rows()[0]!.id));
    await waitFor(() => expect(view.toasts()).toHaveLength(1));
    act(() => {
      view.result.current.notice.noteDismissed();
      view.result.current.errors.clearSyncFailure();
    });
    view.rerender({ workspaceId: "ws-a", failure: missing(3) });
    expect(view.rows()).toEqual([]);
  });

  it("lists an unreachable server without a toast, and toasts if a different failure follows", () => {
    const view = renderNotice({ failure: unreachable(100, 1) });
    expect(view.rows()).toHaveLength(1);
    expect(view.toasts()).toEqual([]);

    const busy = { cause: "server-busy", detail: "RelayBusyError", sinceMs: 100, attempts: 2 };
    view.rerender({ workspaceId: "ws-a", failure: busy as Failure });
    expect(view.rows()[0]!.message).toMatch(/busy/i);
    expect(view.toasts()).toEqual([]);

    view.rerender({
      workspaceId: "ws-a",
      failure: { cause: "unknown", detail: "Error: disk full", sinceMs: 100, attempts: 3 },
    });
    expect(view.toasts()).toHaveLength(1);
  });
});
