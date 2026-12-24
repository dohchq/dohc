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
import { STORAGE_READ_MS, useStorageUse, useWithStorageNotice } from "./useStorageUse";

const bridgeMock = {
  readServerAccountUsage: vi.fn<(payload: object) => Promise<CloudAccountUsageResult>>(),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const GB = 1024 ** 3;
const NONE: readonly StatusNotice[] = [];
const use = (storageBytes: number): CloudAccountUsage => ({
  planName: null,
  storageBytes,
  storageLimitBytes: 10 * GB,
  workspaces: 1,
  workspaceLimit: 3,
  publications: 0,
  publicationLimit: 3,
  billingUrl: null,
});
const answer = (usage: CloudAccountUsage) =>
  bridgeMock.readServerAccountUsage.mockResolvedValue({ status: "available", usage });
const synced = (lastSyncedAtMs: number) =>
  ({
    state: "synced",
    lastSyncedAtMs,
  }) as Partial<SyncStatusResult> as SyncStatusResult;

function renderStorage(initial: SyncStatusResult) {
  return renderHook(
    ({ status }: { status: SyncStatusResult }) => {
      const usage = useStorageUse("ws-1", status, "a");
      const rows = useWithStorageNotice(NONE, {
        workspaceId: "ws-1",
        usage,
        refused: false,
        onOpenSyncSettings: undefined,
      });
      return { usage, rows };
    },
    {
      initialProps: { status: initial },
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
  vi.restoreAllMocks();
});

describe("the storage warning", () => {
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
});
