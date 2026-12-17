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
});

describe("reaction store: visits and accounts", () => {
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
