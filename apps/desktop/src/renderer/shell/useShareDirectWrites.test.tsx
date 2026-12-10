// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  DohcDesktopBridge,
  PushShareDirectWritesResult,
  ShareDirectWritesPushedEvent,
  ShareDirectWriteAnswerDelivery,
} from "../../ipc/bridgeContract";
import {
  useShareDirectWrites,
  type DirectWriteNotice,
  type ShareViewRefresh,
} from "./useShareDirectWrites";
import { deferred } from "../../testing/deferred";

let pushed:
  | ((event: ShareDirectWritesPushedEvent, delivery: ShareDirectWriteAnswerDelivery) => void)
  | null = null;
const delivery = {
  claim: vi.fn(async () => true),
  acknowledge: vi.fn(async () => true),
  release: vi.fn(async () => true),
};
const pushShareDirectWrites = vi.fn<(payload: { workspaceId: string }) => Promise<void>>();

beforeEach(() => {
  pushed = null;
  pushShareDirectWrites.mockReset();
  pushShareDirectWrites.mockResolvedValue(undefined);
  for (const method of Object.values(delivery)) {
    method.mockReset();
    method.mockResolvedValue(true);
  }
  window.dohcDesktop = {
    pushShareDirectWrites,
    onShareDirectWritesPushed: (
      listener: (
        event: ShareDirectWritesPushedEvent,
        delivery: ShareDirectWriteAnswerDelivery,
      ) => void,
    ) => {
      pushed = listener;
      return () => {
        pushed = null;
      };
    },
  } as unknown as DohcDesktopBridge;
});

afterEach(() => {
  cleanup();
  delete window.dohcDesktop;
});

async function setup(
  options: {
    enabled?: boolean;
    ready?: boolean;
    workspaceId?: string;
    opened?: PushShareDirectWritesResult;
    ended?: boolean;
    changed?: boolean;
    membership?: boolean;
  } = {},
) {
  const workspaceId = options.workspaceId ?? "share-view";
  if (options.opened) respond(options.opened);
  const notices: DirectWriteNotice[] = [];
  const refreshShareView = vi.fn(async (): Promise<ShareViewRefresh> =>
    options.ended ? "ended" : "current",
  );
  const checkShareAccess = vi.fn(async (): Promise<ShareViewRefresh> =>
    options.ended ? "ended" : options.changed ? "changed" : "current",
  );
  const sendShareChanges = vi.fn(async () => undefined);
  const hook = renderHook(() =>
    useShareDirectWrites({
      workspaceId,
      sharedView: true,
      membership: options.membership ?? false,
      workspaceName: "Lisbon trip",
      enabled: options.enabled ?? true,
      ready: options.ready ?? true,
      ownerName: "ana@example.com",
      refreshShareView,
      checkShareAccess,
      sendShareChanges,
      showNotice: (notice) => notices.push(notice),
    }),
  );
  await act(async () => {
    await Promise.resolve();
  });
  return { notices, refreshShareView, checkShareAccess, sendShareChanges, hook };
}

function respond(result: PushShareDirectWritesResult) {
  pushShareDirectWrites.mockImplementationOnce(async () => {
    pushed?.({ answerId: crypto.randomUUID(), workspaceId: "share-view", result }, delivery);
  });
}

async function answer(result: PushShareDirectWritesResult, workspaceId = "share-view") {
  await act(async () => {
    pushed?.({ answerId: crypto.randomUUID(), workspaceId, result }, delivery);
  });
}

it("keeps listening without pushing when the share view cannot write", async () => {
  await setup({ enabled: false });
  expect(pushed).not.toBeNull();
  expect(pushShareDirectWrites).not.toHaveBeenCalled();
});

it("refreshes after a stale write and offers each unsent write as a proposal, with the relay's reason", async () => {
  const { notices, refreshShareView, sendShareChanges } = await setup();
  await answer({
    status: "pushed",
    writes: [
      {
        result: "stale",
        paths: ["trip/packing/collection.yaml"],
        stalePath: "trip/packing/collection.yaml",
        recoveredDraftPath: null,
      },
      {
        result: "stale",
        paths: ["trip/ideas/collection.yaml", "trip/ideas/a.md"],
        stalePath: "trip/ideas",
        recoveredDraftPath: null,
      },
      {
        result: "refused",
        paths: ["trip/packing/automations.yaml"],
        reason: "trip/packing/automations.yaml changes an automation with a personal step.",
      },
    ],
  });
  expect(refreshShareView).toHaveBeenCalledTimes(1);
  expect(
    notices.map(({ kind, message, retry, send }) => ({ kind, message, retry, label: send?.label })),
  ).toEqual([
    {
      kind: "direct-write-stale",
      message:
        "The files packing/collection.yaml and 1 more changed before your update reached ana@example.com. Check the new version, or send yours as a proposal.",
      retry: expect.any(Function),
      label: "Send as proposal",
    },
    {
      kind: "direct-write-refused",
      message:
        "The server did not accept your change: trip/packing/automations.yaml changes an automation with a personal step. Send it as a proposal.",
      retry: expect.any(Function),
      label: "Send as proposal",
    },
  ]);
  notices[1]!.send?.run();
  expect(sendShareChanges).toHaveBeenCalledTimes(1);
});

it("sends nothing while another account is signed in, then sends once the joined account is back", async () => {
  const notices: DirectWriteNotice[] = [];
  const hook = renderHook(
    ({ otherAccount }: { otherAccount: boolean }) =>
      useShareDirectWrites({
        workspaceId: "share-view",
        sharedView: true,
        membership: true,
        workspaceName: "Lisbon trip",
        enabled: true,
        otherAccount,
        ready: true,
        ownerName: "ana",
        refreshShareView: async () => "current",
        checkShareAccess: async () => "current",
        sendShareChanges: vi.fn(async () => undefined),
        showNotice: (notice) => notices.push(notice),
      }),
    { initialProps: { otherAccount: true } },
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(pushShareDirectWrites).not.toHaveBeenCalled();
  hook.rerender({ otherAccount: false });
  await vi.waitFor(() =>
    expect(pushShareDirectWrites).toHaveBeenCalledExactlyOnceWith({ workspaceId: "share-view" }),
  );
  expect(notices).toEqual([]);
});

it("discards an unavailable push's pending refresh after A to B to A", async () => {
  const refresh = deferred<ShareViewRefresh>();
  respond({ status: "unavailable" });
  const showNotice = vi.fn();
  const hook = renderHook(
    ({ workspaceId }) =>
      useShareDirectWrites({
        sharedView: true,
        workspaceId,
        workspaceName: "Lisbon trip",
        enabled: true,
        ready: true,
        ownerName: "ana@example.com",
        refreshShareView: () => refresh.promise,
        checkShareAccess: () => refresh.promise,
        sendShareChanges: async () => undefined,
        showNotice,
      }),
    { initialProps: { workspaceId: "share-view" } },
  );
  await act(async () => {});
  hook.rerender({ workspaceId: "other" });
  hook.rerender({ workspaceId: "share-view" });
  await act(async () => {
    refresh.resolve("ended");
  });
  expect(showNotice).not.toHaveBeenCalled();
});
