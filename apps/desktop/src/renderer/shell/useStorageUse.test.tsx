// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CloudAccountUsage,
  CloudAccountUsageResult,
  SyncStatusResult,
} from "../../ipc/bridgeContract";
import { forgetConditionsForTests } from "../../notices/conditions";
import type { StatusNotice } from "../workbench/NoticeCenter";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import {
  STORAGE_READ_MS,
  limitReachedWords,
  useStorageUse,
  useWithStorageNotice,
} from "./useStorageUse";

const bridgeMock = {
  readServerAccountUsage: vi.fn<(payload: object) => Promise<CloudAccountUsageResult>>(),
  openExternalUrl: vi.fn(async () => undefined),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const GB = 1024 ** 3;
const NONE: readonly StatusNotice[] = [];
const use = (storageBytes: number, more: Partial<CloudAccountUsage> = {}): CloudAccountUsage => ({
  planName: null,
  storageBytes,
  storageLimitBytes: 10 * GB,
  workspaces: 1,
  workspaceLimit: 3,
  publications: 0,
  publicationLimit: 3,
  billingUrl: null,
  ...more,
});
const answer = (usage: CloudAccountUsage) =>
  bridgeMock.readServerAccountUsage.mockResolvedValue({ status: "available", usage });
const synced = (lastSyncedAtMs: number, more: Partial<SyncStatusResult> = {}) =>
  ({ state: "synced", lastSyncedAtMs, syncFailure: null, ...more }) as SyncStatusResult;

function renderStorage(initial: SyncStatusResult | null) {
  return renderHook(
    ({ status, session = "a" }: { status: SyncStatusResult | null; session?: string | null }) => {
      const usage = useStorageUse("ws-1", status, session);
      const rows = useWithStorageNotice(NONE, {
        workspaceId: "ws-1",
        usage,
        refused: status?.syncFailure?.cause === "limit-reached",
        onOpenSyncSettings: undefined,
      });
      return { usage, rows };
    },
    {
      initialProps: { status: initial } as {
        status: SyncStatusResult | null;
        session?: string | null;
      },
      wrapper: ({ children }) => (
        <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>
      ),
    },
  );
}

beforeEach(() => {
  forgetConditionsForTests();
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the storage warning", () => {
  it("says nothing for a home that doesn't sync, or one with room", async () => {
    answer(use(5 * GB));
    const view = renderStorage(synced(1, { state: "not-connected", lastSyncedAtMs: null }));
    expect(bridgeMock.readServerAccountUsage).not.toHaveBeenCalled();
    view.rerender({ status: synced(1) });
    await waitFor(() => expect(view.result.current.usage).not.toBeNull());
    expect(view.result.current.rows).toEqual([]);
  });

  it("warns once when nearly full, again when full, and forgets once there is room", async () => {
    const clock = vi.spyOn(Date, "now");
    let now = 1_000_000;
    clock.mockImplementation(() => now);
    const next = (usage: CloudAccountUsage) => {
      answer(usage);
      now += STORAGE_READ_MS;
      view.rerender({ status: synced(now) });
    };
    answer(use(9.5 * GB));
    const view = renderStorage(synced(1));
    await waitFor(() => expect(view.result.current.rows).toHaveLength(1));
    expect(view.result.current.rows[0]).toMatchObject({
      title: "Your storage is almost full",
      body: "Your account uses 9.5 GB of 10 GB of storage. When it is full, new changes stop syncing. Your existing work stays readable and exportable.",
      toast: {},
    });

    act(() => void view.result.current.rows[0]!.onRead?.());
    expect(view.result.current.rows[0]!.toast).toBeUndefined();
    act(() => view.result.current.rows[0]!.onDismiss?.());
    expect(view.result.current.rows).toEqual([]);

    next(use(10 * GB));
    await waitFor(() => expect(view.result.current.rows).toHaveLength(1));
    expect(view.result.current.rows[0]).toMatchObject({ title: "Your storage is full", toast: {} });
    act(() => view.result.current.rows[0]!.onDismiss?.());

    next(use(2 * GB));
    await waitFor(() => expect(view.result.current.usage?.storageBytes).toBe(2 * GB));
    next(use(10 * GB));
    await waitFor(() => expect(view.result.current.rows).toHaveLength(1));
  });

  it("reads the figures at once when the server refuses, and leaves the row to the failure", async () => {
    answer(use(5 * GB));
    const view = renderStorage(synced(1));
    await waitFor(() => expect(view.result.current.usage).not.toBeNull());
    view.rerender({ status: synced(2) });
    expect(bridgeMock.readServerAccountUsage).toHaveBeenCalledTimes(1);

    answer(use(10 * GB));
    view.rerender({
      status: synced(2, {
        state: "sync-failed",
        syncFailure: { cause: "limit-reached", detail: "", sinceMs: 3, attempts: 1 },
      }),
    });
    await waitFor(() => expect(view.result.current.usage?.storageBytes).toBe(10 * GB));
    expect(view.result.current.rows).toEqual([]);
  });

  it("reads a sync that lands soon after another once the wait is over", async () => {
    vi.useFakeTimers();
    answer(use(5 * GB));
    const view = renderStorage(synced(1));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    answer(use(9.5 * GB));
    view.rerender({ status: synced(2) });
    await act(() => vi.advanceTimersByTimeAsync(STORAGE_READ_MS - 2000));
    expect(view.result.current.rows).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(view.result.current.rows).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(3 * STORAGE_READ_MS));
    expect(bridgeMock.readServerAccountUsage).toHaveBeenCalledTimes(2);
  });

  it("says nothing while paused or signed out, or with another account's figures", async () => {
    answer(use(10 * GB));
    const view = renderStorage(synced(1));
    await waitFor(() => expect(view.result.current.rows).toHaveLength(1));
    const syncPause = { atMs: 2, author: { kind: "person", personId: "p-1", self: true } } as const;
    view.rerender({ status: synced(1, { syncPause }) });
    expect(view.result.current.rows).toEqual([]);
    view.rerender({ status: synced(1), session: null });
    expect(view.result.current.rows).toEqual([]);

    const late = Promise.withResolvers<CloudAccountUsageResult>();
    bridgeMock.readServerAccountUsage.mockReturnValueOnce(late.promise);
    view.rerender({ status: synced(2), session: "b" });
    expect(view.result.current.usage).toBeNull();
    answer(use(1 * GB));
    view.rerender({ status: synced(2), session: "c" });
    await waitFor(() => expect(view.result.current.usage?.storageBytes).toBe(1 * GB));
    await act(async () => late.resolve({ status: "available", usage: use(10 * GB) }));
    expect(view.result.current.usage?.storageBytes).toBe(1 * GB);
  });

  const refusal = synced(1, {
    state: "sync-failed",
    lastSyncedAtMs: null,
    syncFailure: { cause: "limit-reached", detail: "", sinceMs: 3, attempts: 1 },
  });

  it("reads again after signing back in to the same account at the same limit", async () => {
    answer(use(10 * GB));
    const view = renderStorage(refusal);
    await waitFor(() => expect(view.result.current.usage).not.toBeNull());
    view.rerender({ status: refusal, session: null });
    expect(view.result.current.usage).toBeNull();
    view.rerender({ status: refusal, session: "a" });
    await waitFor(() => expect(view.result.current.usage?.storageBytes).toBe(10 * GB));
  });

  it("doesn't call storage full from the old figures once there is room", async () => {
    answer(use(10 * GB));
    const view = renderStorage(refusal);
    await waitFor(() => expect(view.result.current.usage).not.toBeNull());
    const fresh = Promise.withResolvers<CloudAccountUsageResult>();
    bridgeMock.readServerAccountUsage.mockReturnValue(fresh.promise);
    view.rerender({ status: synced(4) });
    expect(view.result.current.rows).toEqual([]);
    await act(async () => fresh.resolve({ status: "available", usage: use(1 * GB) }));
    expect(view.result.current.usage?.storageBytes).toBe(1 * GB);
    expect(view.result.current.rows).toEqual([]);
  });

  it("names storage for a refusal only when storage is the likely limit", () => {
    expect(limitReachedWords(use(10 * GB))).toBe("Your account uses 10 GB of 10 GB of storage.");
    expect(limitReachedWords(use(1 * GB))).toBeNull();
    expect(limitReachedWords(use(1 * GB, { storageLimitBytes: null }))).toBeNull();
    expect(limitReachedWords(null)).toBeNull();
  });
});
