// @vitest-environment jsdom
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ChatReactionRecord } from "../../ipc/bridgeContract";
import { deferred, type Deferred } from "../../testing/deferred";
import { createReactionStore, type ReactionStore } from "./reactionStore";

const bridgeMock = {
  setChatReaction: vi.fn(),
  listChatReactions: vi.fn(),
};

beforeEach(() => {
  bridgeMock.setChatReaction.mockReset();
  bridgeMock.listChatReactions.mockReset();
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const you = (overrides: Partial<ChatReactionRecord> = {}): ChatReactionRecord => ({
  reactionId: "r-you",
  messageId: "m1",
  threadId: "thread-1",
  emoji: "👍",
  authorId: "you@x",
  authorKind: "human",
  authorDisplayName: "You",
  ...overrides,
});
const peer = you({ reactionId: "r-peer", authorId: "peer@x", authorDisplayName: "Peer" });
const listing = (reactions: ChatReactionRecord[], viewerAuthorId = "you@x") => ({
  reactions,
  viewerAuthorId,
});
type Listing = ReturnType<typeof listing>;

function controlled<T>(method: Mock) {
  const calls: Deferred<T>[] = [];
  method.mockImplementation(() => {
    const next = deferred<T>();
    calls.push(next);
    return next.promise;
  });
  return calls;
}

function visit() {
  let open = true;
  const report = vi.fn();
  return {
    report,
    onError: (message: string, cause?: unknown) => {
      if (open) report(message, cause);
    },
    leave() {
      open = false;
    },
  };
}

function setup(initial: ChatReactionRecord[] = [], workspaceId = "ws") {
  const store = createReactionStore(workspaceId);
  let current = visit();
  const beginRead = (threadId = "thread-1") => {
    const ticket = store.ticket();
    return (reactions: ChatReactionRecord[], viewerAuthorId = "you@x") =>
      store.ingest([{ threadId, reactions, viewerAuthorId, ticket }]);
  };
  const read = (reactions: ChatReactionRecord[], viewerAuthorId = "you@x") =>
    beginRead()(reactions, viewerAuthorId);
  read(initial);
  return {
    store,
    beginRead,
    read,
    reopen(reactions: ChatReactionRecord[], viewerAuthorId = "you@x") {
      current.leave();
      current = visit();
      read(reactions, viewerAuthorId);
    },
    get visit() {
      return current;
    },
    get onError() {
      return current.report;
    },
    get reactions() {
      return store.view("thread-1").reactions;
    },
    get viewerAuthorId() {
      return store.view("thread-1").viewerAuthorId;
    },
    toggle(
      nextState: "added" | "removed",
      cell: { messageId: string; emoji: string } = { messageId: "m1", emoji: "👍" },
      viewerAuthorId = "you@x",
      threadId = "thread-1",
    ) {
      store.toggle({ threadId, ...cell, nextState, viewerAuthorId, onError: current.onError });
    },
    mineOn(emoji: string, messageId = "m1") {
      return store
        .view("thread-1")
        .reactions.some(
          (row) => row.messageId === messageId && row.emoji === emoji && row.authorId === "you@x",
        );
    },
  };
}

function isIdle(store: ReactionStore) {
  let idle = false;
  store.whenIdle(() => {
    idle = true;
  });
  return idle;
}

const settled = (store: ReactionStore) => waitFor(() => expect(isIdle(store)).toBe(true));

describe("reaction store: one chain per cell", () => {
  it("rolls a rejected write back to the prior cell state and keeps peers", async () => {
    const h = setup([peer]);
    bridgeMock.setChatReaction.mockRejectedValue(new TypeError("offline"));
    h.toggle("added");
    expect(h.mineOn("👍")).toBe(true);
    await waitFor(() => expect(h.onError).toHaveBeenCalledOnce());
    expect(h.onError).toHaveBeenCalledWith("Could not update that reaction.", expect.any(Error));
    expect(h.reactions).toEqual([peer]);
    expect(bridgeMock.listChatReactions).not.toHaveBeenCalled();
  });

  it("hands a refused write and a failed reload a Try again that repeats them", async () => {
    const store = createReactionStore("ws");
    bridgeMock.setChatReaction
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(undefined);
    bridgeMock.listChatReactions
      .mockRejectedValueOnce(new TypeError("wire"))
      .mockResolvedValueOnce(listing([you({ reactionId: "r-listed" })]));
    const onError = vi.fn();
    const toggle = { threadId: "thread-1", messageId: "m1", emoji: "👍", viewerAuthorId: "you@x" };
    store.toggle({ ...toggle, nextState: "added", viewerLabel: "You", onError });
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(store.view("thread-1").reactions).toEqual([]);

    onError.mock.calls[0]![2]();
    expect(store.view("thread-1").reactions).toEqual([
      expect.objectContaining({ authorId: "you@x", authorDisplayName: "You", emoji: "👍" }),
    ]);
    expect(bridgeMock.setChatReaction).toHaveBeenLastCalledWith({
      workspaceId: "ws",
      threadId: "thread-1",
      messageId: "m1",
      emoji: "👍",
      state: "added",
    });
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    expect(onError.mock.calls[1]![0]).toBe(
      "Your reaction was saved, but dohc could not reload reactions.",
    );
    onError.mock.calls[1]![2]();
    await waitFor(() =>
      expect(store.view("thread-1").reactions).toEqual([you({ reactionId: "r-listed" })]),
    );
    expect(bridgeMock.listChatReactions).toHaveBeenCalledTimes(2);
  });

  it("sends only the newest waiting intent", async () => {
    const h = setup();
    const writes = controlled<undefined>(bridgeMock.setChatReaction);
    bridgeMock.listChatReactions.mockResolvedValue(listing([you()]));
    h.toggle("added");
    h.toggle("removed");
    h.toggle("added");
    writes[0]!.resolve(undefined);
    await waitFor(() => expect(writes).toHaveLength(2));
    writes[1]!.resolve(undefined);
    await settled(h.store);
    expect(bridgeMock.setChatReaction.mock.calls.map(([payload]) => payload.state)).toEqual([
      "added",
      "added",
    ]);
    expect(h.mineOn("👍")).toBe(true);
  });
});

describe("reaction store: one confirmed state from every read", () => {
  it("does not let a read begun before a write erase it, before or after the write settles", async () => {
    const h = setup();
    const staleBeforeListing = h.beginRead();
    const staleAfterListing = h.beginRead();
    const write = deferred<undefined>();
    const list = deferred<Listing>();
    bridgeMock.setChatReaction.mockReturnValueOnce(write.promise);
    bridgeMock.listChatReactions.mockReturnValueOnce(list.promise);
    h.toggle("added");
    write.resolve(undefined);
    await waitFor(() => expect(bridgeMock.listChatReactions).toHaveBeenCalledOnce());
    staleBeforeListing([]);
    expect(h.mineOn("👍")).toBe(true);
    list.resolve(listing([you()]));
    await settled(h.store);
    staleAfterListing([]);
    expect(h.reactions).toEqual([you()]);
    h.read([]);
    expect(h.reactions).toEqual([]);
  });
});

describe("reaction store: visits and accounts", () => {
  it("reports an old visit's rejection only to that visit, and shows the new visit's read", async () => {
    const h = setup([you()]);
    const oldWrite = deferred<undefined>();
    bridgeMock.setChatReaction
      .mockReturnValueOnce(oldWrite.promise)
      .mockRejectedValueOnce(new TypeError("offline"));
    h.toggle("removed");
    const left = h.visit;
    const reopened = you({ reactionId: "r-reopened" });
    h.reopen([reopened]);
    h.toggle("removed");
    oldWrite.reject(new TypeError("offline"));
    await waitFor(() => expect(h.onError).toHaveBeenCalledOnce());
    expect(left.report).not.toHaveBeenCalled();
    expect(h.reactions).toEqual([reopened]);
  });

  it("does not use another account's same-cell row as evidence that an accepted writer is its alias", async () => {
    const currentRow = you({ reactionId: "r-current", messageId: "m2", authorId: "next-account" });
    const h = setup([you(), currentRow]);
    const writes = controlled<undefined>(bridgeMock.setChatReaction);
    const lists = controlled<Listing>(bridgeMock.listChatReactions);
    h.toggle("removed");
    h.toggle("added", { messageId: "m2", emoji: "👍" });
    writes[1]!.resolve(undefined);
    await waitFor(() => expect(lists).toHaveLength(1));
    expect(
      h.reactions
        .filter((row) => row.messageId === "m2")
        .map((row) => row.authorId)
        .sort(),
    ).toEqual(["next-account", "you@x"]);
    writes[0]!.resolve(undefined);
    await waitFor(() => expect(lists).toHaveLength(2));
    // A concurrent change removed the old account's add before this later
    // listing. The new account's row proves no alias, so nothing is renamed:
    // the read is simply newer than the add.
    lists[1]!.resolve(listing([currentRow], "next-account"));
    await waitFor(() => expect(h.viewerAuthorId).toBe("next-account"));
    expect(h.reactions).toEqual([currentRow]);
    lists[0]!.resolve(listing([currentRow, you({ messageId: "m2" })], "next-account"));
    await settled(h.store);
    expect(h.reactions).toEqual([currentRow]);
  });
});
