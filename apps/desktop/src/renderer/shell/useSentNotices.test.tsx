// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkNoticesPayload, NoticeRow } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { useSentNotices } from "./useSentNotices";

const ANA = "https://server.test#https://relay.test#ana";
const BEN = "https://server.test#https://relay.test#ben";

function notice(noticeId: string): NoticeRow {
  return {
    store: "account",
    noticeId,
    kind: "agent-run",
    workspaceId: "trip",
    recipientShareId: null,
    senderKind: "agent",
    senderLabel: "Ana",
    title: `Notice ${noticeId}`,
    body: "",
    target: {},
    createdAtMs: Date.now() - 1_000,
    readAtMs: null,
    postedHere: false,
  };
}

let account: string | null = ANA;
let listed: NoticeRow[] = [];
let emitChanged: (() => void) | null = null;
const bridge = {
  listNotices: vi.fn(async () => ({ account, notices: listed })),
  onNoticesChanged: vi.fn((listener: () => void) => {
    emitChanged = listener;
    return () => {
      emitChanged = null;
    };
  }),
  markNotices: vi.fn(async (_payload: MarkNoticesPayload) => undefined),
};

beforeEach(() => {
  account = ANA;
  listed = [];
  vi.stubGlobal("dohcDesktop", bridge);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  bridge.listNotices.mockImplementation(async () => ({ account, notices: listed }));
  bridge.markNotices.mockImplementation(async () => undefined);
});

async function arrive(next: NoticeRow[], nextAccount: string | null = account) {
  listed = next;
  account = nextAccount;
  await act(async () => emitChanged?.());
}

describe("sent notices in a window", () => {
  it("leaves an app that waits for a person to its own workspace's notices", async () => {
    const { result } = renderHook(() => useSentNotices(true));
    await waitFor(() => expect(result.current.settled).toBe(true));
    await arrive([{ ...notice("w"), store: "local", kind: "app-waits" }, notice("a")]);
    expect(result.current.notices.map(({ noticeId }) => noticeId)).toEqual(["a"]);
    expect(result.current.toast?.noticeId).toBe("a");
  });

  it("keeps marks, the toast, and what it has seen to the account whose list showed them", async () => {
    const { result } = renderHook(() => useSentNotices(true));
    await waitFor(() => expect(result.current.settled).toBe(true));
    await arrive([notice("a"), notice("b")]);
    expect(result.current.toast?.noticeId).toBe("a");
    const reading = deferred<undefined>();
    bridge.markNotices.mockImplementationOnce(() => reading.promise);
    let read: Promise<void> = Promise.resolve();
    act(() => {
      read = result.current.read([{ store: "account", noticeId: "b" }]);
    });

    await arrive([notice("c"), notice("b")], BEN);
    expect(result.current.notices.map((row) => [row.noticeId, row.readAtMs])).toEqual([
      ["c", null],
      ["b", null],
    ]);
    expect(result.current.toast).toBeNull();

    await act(async () => {
      reading.resolve(undefined);
      await read;
    });
    expect(bridge.markNotices).toHaveBeenCalledWith({
      account: ANA,
      mark: "read",
      notices: [{ store: "account", noticeId: "b" }],
    });
    await act(async () => result.current.dismiss([{ store: "account", noticeId: "c" }]));
    expect(bridge.markNotices).toHaveBeenLastCalledWith({
      account: BEN,
      mark: "dismissed",
      notices: [{ store: "account", noticeId: "c" }],
    });
  });
});
