// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatFeedItemRecord,
  ChatReactionRecord,
} from "../../../../desktop/src/ipc/bridgeContract";
import { deferred } from "../../../../desktop/src/testing/deferred";
import {
  emptyChatViewCache,
  type ChatViewCache,
  type PersonalFeed,
} from "../../../../desktop/src/renderer/workbench/chatViewCache";
import { createReactionStore } from "../../../../desktop/src/renderer/workbench/reactionStore";
import { mergeHead, usePersonalChatFeed } from "./usePersonalChatFeed";

const bridgeMock = {
  listPersonalChatFeed: vi.fn(),
  markPersonalChatFeedSeen: vi.fn(),
  setChatReaction: vi.fn(),
  listChatReactions: vi.fn(),
};

function row(overrides: Partial<ChatReactionRecord> = {}): ChatReactionRecord {
  return {
    reactionId: "reaction-mine",
    messageId: "message-1",
    threadId: "thread-1",
    emoji: "👍",
    authorId: "author-you",
    authorKind: "human",
    authorDisplayName: "Ice",
    ...overrides,
  };
}

// The fields the hook reads. Main's items carry more; the hook passes them through.
function item(id: string, reactions: ChatReactionRecord[] = [], at = 1) {
  return {
    message: {
      presentation: { group: "fixture", hue: null, self: false },
      id,
      threadId: "thread-1",
      authorKind: "human",
      authorDisplayName: "You",
      body: id,
      createdAtMs: at,
    },
    thread: { id: "thread-1", title: "Thread", createdAtMs: 1, updatedAtMs: 1 },
    reactions,
    viewerAuthorId: "author-you",
    matchedBy: ["channel"],
  };
}

function posts(...ats: number[]) {
  return ats.map((at) => item(`m${at}`, [], at)) as unknown as ChatFeedItemRecord[];
}

function feed(ats: number[], nextCursor?: string): PersonalFeed {
  return { items: posts(...ats), ...(nextCursor ? { nextCursor } : {}) };
}

function ids(shown: { items: ChatFeedItemRecord[] } | ChatFeedItemRecord[]) {
  return ("items" in shown ? shown.items : shown).map((entry) => entry.message.id);
}

// Home pages and the workspace's reaction store together, the way the
// Chats view renders an item: its page is ingested, its message is viewed.
function setup(viewCache: ChatViewCache | null = null) {
  const store = createReactionStore("workspace-a");
  const liveToken = { current: 0 };
  const onError = vi.fn();
  const hook = renderHook(() =>
    usePersonalChatFeed({
      workspaceId: "workspace-a",
      liveToken,
      reactions: store,
      viewCache,
      onError,
    }),
  );
  const shown = (index = 0) => {
    const entry = hook.result.current.personalFeed[index]!;
    return store.view(entry.thread.id, entry.message.id).reactions;
  };
  const like = () =>
    act(() =>
      store.toggle({
        threadId: "thread-1",
        messageId: "message-1",
        emoji: "👍",
        nextState: "added",
        viewerAuthorId: "author-you",
        viewerLabel: "Ice",
        onError,
      }),
    );
  return { ...hook, store, liveToken, onError, shown, like };
}

beforeEach(() => {
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.markPersonalChatFeedSeen.mockResolvedValue({});
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("usePersonalChatFeed with the reaction store", () => {
  it("does not let a page read before the write was acknowledged erase the like", async () => {
    const olderRead = deferred<unknown>();
    const write = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({ items: [item("message-1")] })
      .mockImplementationOnce(() => olderRead.promise);
    bridgeMock.setChatReaction.mockImplementationOnce(() => write.promise);
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [row()],
      viewerAuthorId: "author-you",
    });
    const { result, store, shown, like } = setup();
    await act(() => result.current.refreshPersonalFeed());
    act(() => void result.current.refreshPersonalFeed());

    await like();
    await act(async () => {
      write.resolve({});
      await write.promise;
    });
    await act(() => new Promise<void>((resolve) => store.whenIdle(resolve)));
    expect(shown()).toEqual([row()]);

    await act(async () => {
      olderRead.resolve({ items: [item("message-1")] });
      await olderRead.promise;
    });
    expect(result.current.personalFeed).toHaveLength(1);
    expect(shown()).toEqual([row()]);
  });
});

describe("mergeHead", () => {
  it("drops a shown post the head no longer has, and places one that arrived in its range", () => {
    const merged = mergeHead(feed([10, 9, 7, 6, 5], "c5"), feed([10, 8, 7, 6], "c6"));
    expect(ids(merged)).toEqual(["m10", "m8", "m7", "m6", "m5"]);
    expect(merged.nextCursor).toBe("c5");
  });
});

describe("usePersonalChatFeed keeps the reader's place", () => {
  it("keeps Home's rows through an account switch, drops its reads in flight, and reads nothing until it settles", async () => {
    const cache = emptyChatViewCache("workspace-a");
    const older = deferred<unknown>();
    const head = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce(feed([2, 1], "c1"))
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => head.promise)
      .mockResolvedValueOnce(feed([3, 2], "c2"));
    const { result } = setup(cache);
    await act(() => result.current.refreshPersonalFeed());
    act(() => void result.current.loadOlderPersonalFeed());
    act(() => void result.current.refreshPersonalFeed());
    act(() => result.current.holdForSession(true));
    expect(result.current.personalFeedOlderLoading).toBe(false);
    await act(async () => {
      older.resolve(feed([0]));
      head.resolve(feed([9, 8], "c8"));
      await Promise.all([older.promise, head.promise]);
    });
    await act(() => result.current.refreshPersonalFeed());
    await act(() => result.current.loadOlderPersonalFeed());
    expect(ids(result.current.personalFeed)).toEqual(["m2", "m1"]);
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(3);

    act(() => result.current.holdForSession(false));
    await act(() => result.current.refreshPersonalFeed());
    expect(ids(result.current.personalFeed)).toEqual(["m3", "m2", "m1"]);
    expect(ids(cache.home!)).toEqual(["m3", "m2"]);
  });

  it("offers Try again for a failed read, and Try again reads again", async () => {
    const failure = new Error("ECONNRESET");
    bridgeMock.listPersonalChatFeed.mockRejectedValueOnce(failure).mockResolvedValueOnce(feed([1]));
    const { result, onError } = setup();
    await act(() => result.current.refreshPersonalFeed());
    expect(result.current.personalFeedLoading).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      "dohc could not load Posts.",
      failure,
      expect.any(Function),
    );
    const retry = onError.mock.calls[0]![2] as () => void;
    await act(async () => retry());
    await waitFor(() => expect(ids(result.current.personalFeed)).toEqual(["m1"]));
  });
});
