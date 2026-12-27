// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NOTICE_UNREAD_RETENTION_MS, type RelayNotice } from "@dohc/workspace-contracts/relay";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import { sharedViewAccessOperations } from "../../ipc/bridgeContract";
import { createNoticeStore } from "../../notices/noticeStore";
import { createTestScratch } from "../../workspaces/testTemp";
import { createSharedViewsIpcHarness } from "../../testing/sharedViewsIpcHarness";
import { deferred } from "../../testing/deferred";
import { probeShareViewLog } from "../../workspaces/shareViewInfo";
import { automationPressRelay } from "../../automations/relayedPresses";
import { useSentNotices } from "./useSentNotices";
import { useSharedViewAccess } from "./useSharedViewAccess";
import {
  createAutomationButtons,
  resetAutomationButtonsForTests,
} from "../collections/useAutomationButtons";

afterEach(() => {
  cleanup();
  resetAutomationButtonsForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function delivery() {
  let changed: (() => void) | undefined;
  const fetch = vi.fn(async () =>
    Response.json({ ok: true, notices: [], nextCursor: "1", hasMore: false, replace: true }),
  );
  const store = createNoticeStore({
    directory: await createTestScratch("shared-notices-"),
    installId: () => "recipient",
    onChanged: () => changed?.(),
    session: async () => ({
      account: {
        key: "recipient",
        userId: "recipient",
        relay: { baseUrl: "https://relay.example.test", token: "token", fetch },
      },
      isCurrent: () => true,
      reachFor: () => ({ shareId: "share" }),
    }),
  });
  const h = await createSharedViewsIpcHarness({
    syncNotices: (current) => store.sync(current),
  });
  vi.stubGlobal("dohcDesktop", {
    listNotices: () => store.list(),
    onNoticesChanged: (listener: () => void) => {
      changed = listener;
      return () => {
        changed = undefined;
      };
    },
  } as unknown as DohcDesktopBridge);
  const hook = renderHook(() => useSentNotices(true));
  await waitFor(() => expect(hook.result.current.settled).toBe(true));
  // Typed as the relay serves it, so a new contract field fails here, not in the store.
  const failed = {
    noticeId: "automation-press:failed",
    changeSeq: 1,
    workspaceId: null,
    recipientShareId: "share",
    kind: "automation-failed",
    senderKind: "automation",
    senderUserId: "owner",
    senderLabel: "Finish",
    title: "Finish did not finish",
    body: "The action failed.",
    target: { path: "docs", record: "docs/task.md", automation: "finish" },
    originInstallId: "owner",
    createdAtMs: Date.now(),
    readAtMs: null,
    dismissedAtMs: null,
    expiresAtMs: Date.now() + NOTICE_UNREAD_RETENTION_MS,
    removed: false,
  } satisfies RelayNotice;
  return { h, hook, fetch, failed };
}

async function pendingBurst() {
  const f = await delivery();
  const logFetch: typeof globalThis.fetch = async (input) =>
    Response.json({
      ops: [],
      nextCursor: Number(new URL(String(input)).searchParams.get("since")),
      hasMore: false,
    });
  f.h.probeLog.mockImplementation((input) =>
    probeShareViewLog({ ...input, relay: { ...input.relay, fetch: logFetch } }),
  );
  f.h.fetchInfo.mockResolvedValue({
    shareId: "share",
    granterUserId: "owner",
    granterEmail: "owner@test",
    genericChatWritable: false,
    selector: { paths: ["docs"], access: "edit", versionId: null },
  });
  f.h.reconcile.mockImplementation(async (_lease, _target, _mode, onPullCommitted) => {
    onPullCommitted?.({ cursor: 42, changes: [] });
    return {
      kind: "refresh",
      outcome: {
        ok: true,
        status: "unchanged",
        changedPaths: 0,
        excludedPaths: [],
        unjournalablePaths: [],
        refusedOps: 0,
        refusedDetail: null,
      },
    };
  });
  const routes = automationPressRelay({
    baseUrl: "https://relay.example.test",
    token: "token",
    fetch: async () =>
      Response.json({ ok: true, pressId: "press", state: "pending", createdAtMs: Date.now() }),
  });
  const bridge = window.dohcDesktop!;
  Object.assign(bridge, {
    checkSharedViewAccess: async () => ({ status: "current", access: "edit" }),
    onCloudSessionChanged: () => () => undefined,
    onAutomationRunSettled: () => () => undefined,
    onAutomationRunWaiting: () => () => undefined,
    onCollectionAutomationsChanged: () => () => undefined,
    pressAutomationButton: async () => {
      await routes.press(
        "share",
        {
          pressId: "press",
          automationId: "finish",
          collectionPath: "docs",
          definitionHash: "0123456789abcdef",
          recordId: "docs/task.md",
          confirmed: [],
        },
        { isCurrent: () => true, sync: f.h.syncNotices },
      );
      return { busy: false, relayed: true };
    },
  });
  const admission = { superseded: false };
  const opened = deferred();
  let pulled = deferred();
  renderHook(() =>
    useSharedViewAccess({
      workspaceId: "existing",
      admission,
      enabled: true,
      onVerified() {},
      endWait: () => undefined,
      followStatedLevel: async () => undefined,
      onPersistentFailure(error) {
        throw error;
      },
      pull: async (pressBurst) => {
        await f.h.invoke(sharedViewAccessOperations.refreshSharedView.channel, {
          workspaceId: "existing",
          trigger: pressBurst ? "press-burst" : "background",
        });
        opened.resolve();
        pulled.resolve();
        return "other" as const;
      },
    }),
  );
  await act(async () => opened.promise);
  expect(f.h.syncNotices).not.toHaveBeenCalled();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const buttons = createAutomationButtons({
    workspaceId: "existing",
    of: { collectionPath: "docs" },
  });
  await act(async () => buttons.press("Finish", { id: "docs/task.md", label: "task" }));
  expect(f.h.syncNotices).not.toHaveBeenCalled();
  const probe = async (delay: number) => {
    pulled = deferred();
    const previousProbes = f.h.probeLog.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(delay);
      expect(f.h.probeLog).toHaveBeenCalledTimes(previousProbes + 1);
      await pulled.promise;
    });
  };
  return { ...f, probe };
}

it("drops an unchanged burst's late Notice and toast after switching away", async () => {
  const f = await pendingBurst();
  const response = deferred<Response>();
  f.fetch.mockImplementationOnce(() => response.promise);
  await f.probe(2_000);
  expect(f.fetch).toHaveBeenCalledOnce();
  await act(async () => {
    f.h.retireRenderer();
    response.resolve(
      Response.json({
        ok: true,
        notices: [f.failed],
        nextCursor: "1",
        hasMore: false,
        replace: true,
      }),
    );
    await f.h.syncNotices.mock.results[0]!.value;
  });
  expect(f.hook.result.current.notices).toEqual([]);
  expect(f.hook.result.current.toast).toBeNull();
});
