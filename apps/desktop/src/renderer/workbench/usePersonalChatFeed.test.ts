// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatFeedItemRecord, ChatReactionRecord } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { emptyChatViewCache, type ChatViewCache } from "./chatViewCache";
import { createReactionStore } from "./reactionStore";
import { mergeHead, usePersonalChatFeed, type PersonalFeed } from "./usePersonalChatFeed";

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
  it("keeps the pending like on a page that lands mid-write", async () => {
    const refresh = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({ items: [item("message-1")] })
      .mockImplementationOnce(() => refresh.promise);
    bridgeMock.setChatReaction.mockReturnValue(deferred<unknown>().promise);
    const { result, shown, like } = setup();
    await act(() => result.current.refreshPersonalFeed());

    await like();
    act(() => void result.current.refreshPersonalFeed());
    await act(async () => {
      refresh.resolve({
        items: [item("message-1", [row({ reactionId: "reaction-peer", authorId: "author-peer" })])],
      });
      await refresh.promise;
    });
    expect(shown().map((reaction) => [reaction.reactionId, reaction.authorDisplayName])).toEqual([
      ["reaction-peer", "Ice"],
      ["optimistic:message-1:👍:author-you", "Ice"],
    ]);
  });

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

  it("ingests a page the open Home no longer shows, and keeps each item to its own message", async () => {
    const page = deferred<unknown>();
    bridgeMock.listPersonalChatFeed.mockImplementationOnce(() => page.promise);
    const { result, store, liveToken } = setup();
    // A thread read that began before the page.
    const earlier = store.ticket();
    act(() => void result.current.refreshPersonalFeed());
    // The person left Home; the answer still says what the server holds.
    liveToken.current += 1;
    store.ingest([
      {
        threadId: "thread-1",
        reactions: [
          row({ reactionId: "reaction-other", messageId: "message-2", authorId: "author-peer" }),
        ],
        viewerAuthorId: "author-you",
        ticket: earlier,
      },
    ]);
    await act(async () => {
      page.resolve({ items: [item("message-1", [row()])] });
      await page.promise;
    });
    expect(result.current.personalFeed).toEqual([]);
    expect(store.view("thread-1", "message-1").reactions).toEqual([row()]);
    expect(store.view("thread-1", "message-2").reactions).toEqual([
      row({ reactionId: "reaction-other", messageId: "message-2", authorId: "author-peer" }),
    ]);
  });
});

describe("mergeHead", () => {
  it("lays new posts over the shown list and keeps the older pages and their cursor", () => {
    const merged = mergeHead(feed([10, 9, 8, 7, 6, 5], "c5"), feed([12, 11, 10, 9], "c9"));
    expect(ids(merged)).toEqual(["m12", "m11", "m10", "m9", "m8", "m7", "m6", "m5"]);
    expect(merged.nextCursor).toBe("c5");
  });

  it("drops a shown post the head no longer has, and places one that arrived in its range", () => {
    const merged = mergeHead(feed([10, 9, 7, 6, 5], "c5"), feed([10, 8, 7, 6], "c6"));
    expect(ids(merged)).toEqual(["m10", "m8", "m7", "m6", "m5"]);
    expect(merged.nextCursor).toBe("c5");
  });

  it("takes the head's cursor when nothing shown is older than the head", () => {
    const merged = mergeHead(feed([3, 2, 1]), feed([3, 2, 1], "c1"));
    expect(ids(merged)).toEqual(["m3", "m2", "m1"]);
    expect(merged.nextCursor).toBe("c1");
  });

  it("takes the head as the whole list when it is the whole feed", () => {
    const merged = mergeHead(feed([4, 3, 2, 1], "c1"), feed([5, 4]));
    expect(ids(merged)).toEqual(["m5", "m4"]);
    expect(merged.nextCursor).toBeUndefined();
  });

  it("takes the head as the whole list when more posts arrived than it holds", () => {
    const merged = mergeHead(feed([5, 4], "c4"), feed([9, 8, 7], "c7"));
    expect(ids(merged)).toEqual(["m9", "m8", "m7"]);
    expect(merged.nextCursor).toBe("c7");
  });

  it("orders posts from the same moment by id code point, as the engine does", () => {
    const wide = "m\u{1F600}";
    const narrow = "m\u{FF5E}";
    const shown = [item(wide, [], 5), item(narrow, [], 5), item("m4", [], 4)];
    const head = [item("m6", [], 6), item(wide, [], 5)];
    const merged = mergeHead(
      { items: shown, nextCursor: "c4" } as unknown as PersonalFeed,
      { items: head, nextCursor: "c5" } as unknown as PersonalFeed,
    );
    expect(ids(merged)).toEqual(["m6", wide, narrow, "m4"]);
  });
});

describe("usePersonalChatFeed keeps the reader's place", () => {
  it("keeps a Load older page when activity reads the head before it lands, and shows no pending state for the head", async () => {
    const older = deferred<unknown>();
    const head = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce(feed([4, 3], "c3"))
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => head.promise);
    const { result } = setup();
    expect(result.current.personalFeedLoading).toBe(true);
    await act(() => result.current.refreshPersonalFeed());
    expect(result.current.personalFeedLoading).toBe(false);

    act(() => void result.current.loadOlderPersonalFeed());
    expect(result.current.personalFeedOlderLoading).toBe(true);
    act(() => void result.current.refreshPersonalFeed());
    expect(result.current.personalFeedLoading).toBe(false);
    await act(async () => {
      head.resolve(feed([5, 4], "c4"));
      await head.promise;
    });
    expect(ids(result.current.personalFeed)).toEqual(["m5", "m4", "m3"]);
    expect(result.current.personalFeedNextCursor).toBe("c3");

    await act(async () => {
      older.resolve(feed([2, 1]));
      await older.promise;
    });
    expect(ids(result.current.personalFeed)).toEqual(["m5", "m4", "m3", "m2", "m1"]);
    expect(result.current.personalFeedNextCursor).toBeUndefined();
    expect(result.current.personalFeedOlderLoading).toBe(false);
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenNthCalledWith(2, {
      workspaceId: "workspace-a",
      cursor: "c3",
      limit: 30,
    });
  });

  it("keeps a Load older page that lands before a head read", async () => {
    const older = deferred<unknown>();
    const head = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce(feed([4, 3], "c3"))
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => head.promise);
    const { result } = setup();
    await act(() => result.current.refreshPersonalFeed());
    act(() => void result.current.loadOlderPersonalFeed());
    act(() => void result.current.refreshPersonalFeed());
    await act(async () => {
      older.resolve(feed([2, 1]));
      await older.promise;
    });
    await act(async () => {
      head.resolve(feed([5, 4], "c4"));
      await head.promise;
    });
    expect(ids(result.current.personalFeed)).toEqual(["m5", "m4", "m3", "m2", "m1"]);
    expect(result.current.personalFeedNextCursor).toBeUndefined();
  });

  it("opens from the last Home at once and lays the read over it", async () => {
    const cache = emptyChatViewCache("workspace-a");
    const reopened = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce(feed([2, 1], "c1"))
      .mockImplementationOnce(() => reopened.promise);
    const { result } = setup(cache);
    await act(() => result.current.refreshPersonalFeed());
    expect(ids(cache.home!)).toEqual(["m2", "m1"]);

    act(() => result.current.resetForWorkspace());
    expect(result.current.personalFeedLoading).toBe(true);
    act(() => result.current.prepareOpen());
    expect(result.current.personalFeedLoading).toBe(false);
    expect(ids(result.current.personalFeed)).toEqual(["m2", "m1"]);
    act(() => void result.current.refreshPersonalFeed());
    await act(async () => {
      reopened.resolve(feed([3, 2], "c2"));
      await reopened.promise;
    });
    expect(ids(result.current.personalFeed)).toEqual(["m3", "m2", "m1"]);
    expect(result.current.personalFeedNextCursor).toBe("c1");
    expect(ids(cache.home!)).toEqual(["m3", "m2"]);
  });

  it("never paints or keeps a read the person left", async () => {
    const cache = emptyChatViewCache("workspace-a");
    const left = deferred<unknown>();
    bridgeMock.listPersonalChatFeed.mockImplementationOnce(() => left.promise);
    const { result, liveToken } = setup(cache);
    act(() => void result.current.refreshPersonalFeed());
    liveToken.current += 1;
    await act(async () => {
      left.resolve(feed([1]));
      await left.promise;
    });
    expect(result.current.personalFeedLoading).toBe(true);
    expect(cache.home).toBeNull();
    expect(bridgeMock.markPersonalChatFeedSeen).not.toHaveBeenCalled();
  });

  it("lets go of a Load older when a head read moves the cursor", async () => {
    const older = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce(feed([2, 1], "c1"))
      .mockImplementationOnce(() => older.promise)
      .mockResolvedValueOnce(feed([4, 3, 2, 1]));
    const { result } = setup();
    await act(() => result.current.refreshPersonalFeed());
    act(() => void result.current.loadOlderPersonalFeed());
    expect(result.current.personalFeedOlderLoading).toBe(true);
    await act(() => result.current.refreshPersonalFeed());
    expect(result.current.personalFeedOlderLoading).toBe(false);
    expect(result.current.personalFeedNextCursor).toBeUndefined();
    await act(async () => {
      older.resolve(feed([0]));
      await older.promise;
    });
    expect(ids(result.current.personalFeed)).toEqual(["m4", "m3", "m2", "m1"]);
    expect(result.current.personalFeedOlderLoading).toBe(false);
  });

  it("says nothing of a Load older that fails after a head read moved the cursor", async () => {
    const older = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce(feed([2, 1], "c1"))
      .mockImplementationOnce(() => older.promise)
      .mockResolvedValueOnce(feed([4, 3, 2, 1]));
    const { result, onError } = setup();
    await act(() => result.current.refreshPersonalFeed());
    act(() => void result.current.loadOlderPersonalFeed());
    await act(() => result.current.refreshPersonalFeed());
    await act(async () => {
      older.reject(new Error("ECONNRESET"));
      await older.promise.catch(() => undefined);
    });
    expect(onError).not.toHaveBeenCalled();
    expect(ids(result.current.personalFeed)).toEqual(["m4", "m3", "m2", "m1"]);
  });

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

  it("lets go of a Load older when Home opens again, so its pending state never sticks", async () => {
    const cache = emptyChatViewCache("workspace-a");
    const older = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce(feed([2], "c2"))
      .mockImplementationOnce(() => older.promise);
    const { result } = setup(cache);
    await act(() => result.current.refreshPersonalFeed());
    act(() => void result.current.loadOlderPersonalFeed());
    act(() => result.current.prepareOpen());
    expect(result.current.personalFeedOlderLoading).toBe(false);
    await act(async () => {
      older.resolve(feed([1]));
      await older.promise;
    });
    expect(ids(result.current.personalFeed)).toEqual(["m2"]);
    expect(result.current.personalFeedOlderLoading).toBe(false);
  });

  it("drops what Home showed and its read in flight when the account changes", async () => {
    const before = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce(feed([2, 1]))
      .mockImplementationOnce(() => before.promise);
    const { result } = setup();
    await act(() => result.current.refreshPersonalFeed());
    act(() => void result.current.refreshPersonalFeed());
    act(() => result.current.resetForWorkspace());
    expect(result.current.personalFeedLoading).toBe(true);
    await act(async () => {
      before.resolve(feed([3, 2, 1]));
      await before.promise;
    });
    expect(result.current.personalFeedLoading).toBe(true);
    expect(result.current.personalFeed).toEqual([]);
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

  it("does nothing on Try again once the person moved on", async () => {
    bridgeMock.listPersonalChatFeed.mockRejectedValueOnce(new Error("ECONNRESET"));
    const { result, onError, liveToken } = setup();
    await act(() => result.current.refreshPersonalFeed());
    liveToken.current += 1;
    const retry = onError.mock.calls[0]![2] as () => void;
    await act(async () => retry());
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledOnce();
  });

  it("does nothing on Try again once a newer read replaced the failed one", async () => {
    bridgeMock.listPersonalChatFeed
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(feed([2], "c2"))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(feed([3, 2], "c3"));
    const { result, onError } = setup();
    await act(() => result.current.refreshPersonalFeed());
    await act(() => result.current.refreshPersonalFeed());
    await act(() => result.current.loadOlderPersonalFeed());
    await act(() => result.current.refreshPersonalFeed());
    expect(result.current.personalFeedNextCursor).toBe("c3");
    const retries = onError.mock.calls.map(([, , retry]) => retry as () => void);
    expect(retries).toHaveLength(2);
    for (const retry of retries) await act(async () => retry());
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(4);
  });

  it("reports again when Try again fails again, and stays quiet for reads it did not ask for", async () => {
    bridgeMock.listPersonalChatFeed.mockRejectedValue(new Error("ECONNRESET"));
    const { result, onError } = setup();
    await act(() => result.current.refreshPersonalFeed());
    await act(() => result.current.refreshPersonalFeed());
    expect(onError).toHaveBeenCalledOnce();

    await act(async () => (onError.mock.calls[0]![2] as () => void)());
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    await act(async () => result.current.personalFeedFailed!.retry());
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(3));
  });

  it("offers Try again for a failed Load older, which reads the same page again", async () => {
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce(feed([2], "c2"))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(feed([1]));
    const { result, onError } = setup();
    await act(() => result.current.refreshPersonalFeed());
    await act(() => result.current.loadOlderPersonalFeed());
    expect(result.current.personalFeedOlderLoading).toBe(false);
    expect(result.current.personalFeedNextCursor).toBe("c2");
    expect(onError.mock.calls[0]![0]).toBe("dohc could not load Posts.");
    const retry = onError.mock.calls[0]![2] as () => void;
    await act(async () => retry());
    await waitFor(() => expect(ids(result.current.personalFeed)).toEqual(["m2", "m1"]));
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenLastCalledWith({
      workspaceId: "workspace-a",
      cursor: "c2",
      limit: 30,
    });
  });
});
