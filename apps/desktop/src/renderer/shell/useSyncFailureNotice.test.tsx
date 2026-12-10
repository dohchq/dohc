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
  it("keeps a dismissed failure dismissed when the shell remounts, until it ends", () => {
    const first = renderNotice({ failure: unreachable(100, 2) });
    expect(first.toasts()).toHaveLength(1);
    act(() => {
      first.result.current.notice.noteDismissed();
      first.result.current.errors.dismissShellError(first.rows()[0]!.id);
    });
    first.unmount();

    const second = renderNotice({ failure: unreachable(100, 3) });
    expect(second.rows()).toEqual([]);
    second.rerender({ workspaceId: "ws-a", failure: null });
    second.rerender({ workspaceId: "ws-a", failure: unreachable(900, 1) });
    expect(second.rows()).toHaveLength(1);
  });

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

  it("never claims the changes are saved", () => {
    expect(syncFailureNotice(unreachable(1, 1))).toEqual({
      message: "dohc could not reach the server. Check your connection.",
    });
    expect(
      syncFailureNotice({ cause: "unknown", detail: "Error: disk full", sinceMs: 1, attempts: 1 }),
    ).toEqual({ message: "dohc could not sync this workspace. Try again." });
  });

  it("names a file whose permissions dohc could not read, with Try again", async () => {
    const detail = "Error: Could not update notes/trip.txt on disk: permissions-not-kept";
    const view = renderNotice({ failure: { cause: "unknown", detail, sinceMs: 1, attempts: 1 } });
    await waitFor(() => expect(view.toasts()).toHaveLength(1));
    expect(view.rows()).toHaveLength(1);
    expect(view.rows()[0]).toMatchObject({
      kind: "cloud-sync",
      title: "dohc could not sync this workspace",
      message:
        "dohc could not read the permissions of notes/trip.txt, so it left the file as it was.\nIn Properties › Security › Advanced, give your account Read permissions.",
      details: [["Detail", detail]],
    });
    expect(view.rows()[0]!.retry).toBeTypeOf("function");
  });
});
