// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { KeptTyping } from "../../ipc/bridgeContract";
import { KEPT_TYPING_LIST, useKeptTyping } from "./useKeptTyping";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const kept: KeptTyping = {
  workspaceId: "left",
  recordId: "a".repeat(64),
  path: "plan.md",
  text: "typed",
};

function keptTypingBridge() {
  let changed = () => {};
  const listKeptTyping = vi.fn<() => Promise<KeptTyping[]>>();
  vi.stubGlobal("dohcDesktop", {
    listKeptTyping,
    onNoticesChanged: (listener: () => void) => {
      changed = listener;
      return () => undefined;
    },
  });
  const notices = { reportFailure: vi.fn(), clearIdentity: vi.fn() };
  return { listKeptTyping, notices, changed: () => changed() };
}

it("keeps the last list when a read fails, files a row that tries again, and clears it once a read answers", async () => {
  const { listKeptTyping, notices, changed } = keptTypingBridge();
  listKeptTyping.mockResolvedValueOnce([kept]);
  const { result } = renderHook(() => useKeptTyping(notices));
  expect(result.current.settled).toBe(false);
  await act(async () => undefined);
  expect([result.current.keptTyping, result.current.settled]).toEqual([[kept], true]);
  expect(notices.reportFailure).not.toHaveBeenCalled();

  const unreadable = new Error("list unreadable");
  listKeptTyping.mockRejectedValueOnce(unreadable);
  await act(async () => changed());
  expect(result.current.keptTyping).toEqual([kept]);
  expect(notices.reportFailure).toHaveBeenCalledExactlyOnceWith({
    message:
      "dohc could not read typing kept from workspaces no longer in your list. list unreadable",
    cause: unreadable,
    retry: result.current.retry,
    retryStays: true,
    repeat: true,
    identity: KEPT_TYPING_LIST,
  });

  notices.clearIdentity.mockClear();
  listKeptTyping.mockResolvedValueOnce([]);
  await act(async () => result.current.retry());
  expect([result.current.keptTyping, result.current.failure]).toEqual([[], null]);
  expect(notices.clearIdentity).toHaveBeenCalledExactlyOnceWith(KEPT_TYPING_LIST);
});

it("settles a first read that fails, so Notices can say so", async () => {
  const { listKeptTyping, notices } = keptTypingBridge();
  listKeptTyping.mockRejectedValueOnce(new Error("list unreadable"));
  const { result } = renderHook(() => useKeptTyping(notices));
  await act(async () => undefined);
  expect(result.current.settled).toBe(true);
  expect(result.current.failure).not.toBeNull();
});

it("ignores a read that fails after a newer one answered", async () => {
  const { listKeptTyping, notices, changed } = keptTypingBridge();
  const stale = Promise.withResolvers<KeptTyping[]>();
  listKeptTyping.mockReturnValueOnce(stale.promise).mockResolvedValueOnce([kept]);
  const { result } = renderHook(() => useKeptTyping(notices));
  await act(async () => changed());
  expect(result.current.keptTyping).toEqual([kept]);
  await act(async () => {
    stale.reject(new Error("list unreadable"));
    await stale.promise.catch(() => undefined);
  });
  expect([result.current.keptTyping, result.current.failure]).toEqual([[kept], null]);
  expect(notices.reportFailure).not.toHaveBeenCalled();
});
