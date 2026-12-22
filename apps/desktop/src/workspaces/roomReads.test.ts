import type {
  ChatAgentReader,
  ChatMessage,
  LinkedChatStore,
} from "@dohc/workspace-contracts/engine";
import { describe, expect, it, vi } from "vitest";
import { readChat } from "@dohc/workspace-operations/chats";
import type { RoomWorkspace } from "./room";
import { ROOM_REQUEST_PAGES, roomRunReads } from "./roomReads";

const UNNAMED: ChatAgentReader = {
  kind: "unnamed",
  requesters: ["owner"],
  unattributedCounts: true,
};

const W = "home";
const STARTED = Date.UTC(2026, 11, 21, 8, 30);
const message = (id: string, threadId: string, authorUserId?: string, createdAtMs = 1) =>
  ({
    id,
    threadId,
    body: `body ${id}`,
    attachments: [],
    createdAtMs,
    author: { kind: "human", displayName: authorUserId ?? "local" },
    ...(authorUserId ? { authorUserId } : {}),
  }) as unknown as ChatMessage;
const messages: Record<string, ChatMessage[]> = {
  shop: [message("m1", "shop", "friend"), message("m2", "shop", "owner", 2)],
  fair: [message("f1", "fair", "friend"), message("f2", "fair", "owner")],
  other: [message("m3", "other", "friend")],
};
const channelOf: Record<string, string> = { shop: "c-shop", fair: "c-fair", other: "c-other" };
const thread = (id: string) => ({
  id,
  title: `first of ${id}`,
  createdAtMs: STARTED,
  channelId: channelOf[id] ?? "c-other",
});
const work = (messageId: string) => ({ status: "done", messageId });
const reaction = (messageId: string, authorId: string) => ({
  threadId: "shop",
  messageId,
  emoji: "👍",
  author: { authorId, kind: "human", displayName: authorId },
});
const row = (threadId: string, messageId: string) => ({ threadId, messageId });
const NOTE = "(only the owner's messages show while a Room's run works here)";
const HEADING = `2026-12-21 08:30:00 UTC ${NOTE}`;

// A local home, unless a test gives another.
const LOCAL = { roster: null } as unknown as RoomWorkspace;

function fixture(home: RoomWorkspace | null = LOCAL) {
  const store = {
    listChannels: vi.fn(async () => [
      {
        id: "c-shop",
        name: "Shop",
        kind: "channel",
        type: "chat",
        folderPath: "canvas-11111111-1111-4111-8111-111111111111",
        wireId: "wire-shop",
      },
      {
        id: "c-fair",
        name: "Fair",
        kind: "channel",
        type: "chat",
        folderPath: "canvas-22222222-2222-4222-8222-222222222222",
      },
      // A canvas's chat that isn't a Workspace Group yet, so not a Room.
      {
        id: "c-other",
        name: "Other",
        kind: "channel",
        type: "chat",
        folderPath: "canvas-33333333-3333-4333-8333-333333333333",
      },
    ]),
    getChannelWireId: async ({ channelId }: { channelId: string }) =>
      channelId === "c-fair" ? "wire-fair" : null,
    findThreadChannelId: vi.fn(async ({ threadId }: { threadId: string }) => channelOf[threadId]),
    getMessage: async ({ messageId }: { messageId: string }) =>
      Object.values(messages)
        .flat()
        .find((m) => m.id === messageId)!,
    listMessages: vi.fn(async ({ threadId }: { threadId: string }) => messages[threadId]!),
    listMessagesPage: async ({ threadId }: { threadId: string }) => ({
      messages: messages[threadId]!.slice(0, 1),
      nextAfterMessageOrder: 7,
    }),
    getThread: async ({ threadId }: { threadId: string }) => ({
      thread: thread(threadId),
      messageCount: messages[threadId]!.length,
      work: work("m1"),
    }),
    listThreads: async () => [thread("shop"), thread("other")],
    listChannelThreads: async ({ channelId }: { channelId: string }) => {
      const id = channelId === "c-shop" ? "shop" : "other";
      return [
        {
          thread: thread(id),
          messageCount: 2,
          lastReadSequence: 1,
          unreadCount: 1,
          openDecisionCount: 1,
          openingMessage: messages[id]![0],
          work: work("m1"),
        },
      ];
    },
    listThreadDecisions: async (_: string, threadId: string) =>
      threadId === "shop"
        ? [
            { threadId, messageId: "m1", state: "open" },
            {
              threadId,
              messageId: "m2",
              state: "resolved",
              resolvedByMessageId: "m1",
              chosenOption: "Thu",
            },
          ]
        : [],
    listThreadAttachments: async () => [row("shop", "m1"), row("shop", "m2")],
    listReactions: async () => [
      reaction("m1", "owner"),
      reaction("m2", "owner"),
      reaction("m2", "friend"),
    ],
    listAgentUnreadRequests: async () => [row("shop", "m1"), row("shop", "m2"), row("other", "m3")],
    listAgentRequestsPage: vi.fn(async (_: { after?: { messageId: string } }) => ({
      requests: [row("shop", "m1")],
      more: true,
    })),
    listMentionsForHandle: async () => [row("fair", "f1"), row("fair", "f2")],
    listAgentUnreadThreads: async () => [thread("fair")],
    listGroupStream: async ({ channelId }: { channelId: string }) => ({
      items: messages[channelId === "c-shop" ? "shop" : "other"]!.map((m) => ({
        message: m,
        reactions: [reaction(m.id, "friend")],
        post: {
          replyCount: 1,
          repliers: [{ author: m.author, authorUserId: "friend", lastReplyAtMs: 1 }],
          lastReplyAtMs: 5,
          openDecisionCount: 1,
          work: work("m1"),
          latestAgentReply: { id: "r", author: m.author, authorUserId: "friend", bodyExcerpt: "x" },
        },
      })),
      nextBefore: null,
      readPosition: null,
    }),
    getThreadProjection: async ({ threadId }: { threadId: string }) => ({
      path: "p.md",
      readOnly: true,
      threadId,
      text: messages[threadId]!.map((m) => m.body).join("\n"),
    }),
    close: async () => undefined,
  };
  const owner = (m: Pick<ChatMessage, "authorUserId">) => m.authorUserId === "owner";
  return {
    raw: store,
    ...roomRunReads(store as unknown as LinkedChatStore, W, owner, () => home),
  };
}

const at = (threadId: string) => ({ workspaceId: W, threadId });
const ids = (rows: { messageId: string }[]) => rows.map((r) => r.messageId);

describe("a Room run's chat reads", () => {
  it("reads only the owner's messages in its Room, and every message elsewhere", async () => {
    const { store } = fixture();
    expect((await store.listMessages(at("shop"))).map((m) => m.id)).toEqual(["m2"]);
    expect((await store.listMessages(at("other"))).map((m) => m.id)).toEqual(["m3"]);
    await expect(store.getMessage({ workspaceId: W, messageId: "m1" })).rejects.toThrow(
      "not found",
    );
    await expect(store.getMessage({ workspaceId: W, messageId: "m3" })).resolves.toMatchObject({
      id: "m3",
    });
    const projection = await store.getThreadProjection(at("shop"));
    expect(projection.text).toContain(`# Shop · ${HEADING}`);
    expect(projection.text).toContain("body m2");
    expect(projection.text).not.toContain("body m1");
  });

  it("still says where the next page starts when it leaves out a whole page", async () => {
    const { store } = fixture();
    expect(await store.listMessagesPage({ ...at("shop"), limit: 1 })).toEqual({
      messages: [],
      nextAfterMessageOrder: 7,
    });
  });

  it("reads on past request pages it leaves out whole, to the next request it keeps", async () => {
    const { raw, store } = fixture();
    // Three pages of the friend's requests, then one of the owner's.
    raw.listAgentRequestsPage.mockImplementation(async ({ after }) => {
      const page = after === undefined ? 0 : Number(after.messageId.slice(1));
      return page < 3
        ? { requests: [{ ...row("shop", "m1"), messageId: `p${page + 1}` }], more: true }
        : { requests: [row("shop", "m2")], more: false };
    });
    raw.listMessages.mockImplementation(async ({ threadId }) =>
      threadId === "shop"
        ? [...["p1", "p2", "p3"].map((id) => message(id, "shop", "friend")), messages.shop![1]!]
        : messages[threadId]!,
    );
    const reader = UNNAMED;
    expect(await store.listAgentRequestsPage({ workspaceId: W, reader })).toEqual({
      requests: [row("shop", "m2")],
      more: false,
    });
    expect(raw.listAgentRequestsPage).toHaveBeenCalledTimes(4);
  });

  it("stops after a bounded walk of request pages it leaves out, saying more follow", async () => {
    const { raw, store } = fixture();
    const reader = UNNAMED;
    expect(await store.listAgentRequestsPage({ workspaceId: W, reader })).toEqual({
      requests: [],
      more: true,
    });
    expect(raw.listAgentRequestsPage).toHaveBeenCalledTimes(ROOM_REQUEST_PAGES);
  });

  it("reads every Room in the home that way, also one whose channel lists no wire id", async () => {
    const { store } = fixture();
    expect((await store.listMessages(at("fair"))).map((m) => m.id)).toEqual(["f2"]);
    expect((await store.getThread(at("fair"))).thread.title).toBe(`Fair · ${HEADING}`);
    expect(ids(await store.listMentionsForHandle(W, "codex"))).toEqual(["f2"]);
    expect((await store.listAgentUnreadThreads(W, UNNAMED))[0]!.title).toBe(`Fair · ${HEADING}`);
  });

  it.each(["chat", "both", "posts"] as const)(
    "reads a received canvas's Room that way, a Group of type %s whose copy records no folder",
    async (type) => {
      const view = {
        shareView: {
          shareId: "share-canvas",
          grantedSelector: {
            paths: ["canvas-22222222-2222-4222-8222-222222222222"],
            versionId: null,
            access: "comment",
          },
        },
        roster: null,
      } as unknown as RoomWorkspace;
      const { raw, store, visible } = fixture(view);
      const listed = await raw.listChannels();
      raw.listChannels.mockResolvedValue(
        listed.map(({ folderPath: _, ...channel }) => ({ ...channel, type })) as typeof listed,
      );
      expect((await store.listMessages(at("fair"))).map((m) => m.id)).toEqual(["f2"]);
      expect((await store.getThread(at("fair"))).thread.title).toBe(`Fair · ${HEADING}`);
      expect(ids(await store.listMentionsForHandle(W, "codex"))).toEqual(["f2"]);
      expect(await visible("fair", "f1")).toBe(false);
      // A Group chat there whose wire id dohc can't find reads as the Room too.
      expect((await store.listMessages(at("other"))).map((m) => m.id)).toEqual([]);
    },
  );

  it("heads each Room thread with the Room's name and when it started, and says the thread is cut", async () => {
    const { store } = fixture();
    expect(await store.getThread(at("shop"))).toMatchObject({
      thread: { title: `Shop · ${HEADING}` },
      messageCount: 1,
    });
    expect((await store.getThread(at("other"))).thread.title).toBe("first of other");
    expect((await store.listThreads({ workspaceId: W })).map((t) => t.title)).toEqual([
      `Shop · ${HEADING}`,
      "first of other",
    ]);
  });

  it("heads Room threads started in the same second apart, in the order they started", async () => {
    const { raw, store } = fixture();
    const second = { ...thread("shop"), id: "shop-2" };
    const later = { ...thread("shop"), id: "shop-3", createdAtMs: STARTED + 1_000 };
    raw.listThreads = async () => [later, second, thread("shop"), thread("other")];
    expect((await store.listThreads({ workspaceId: W })).map((t) => t.title)).toEqual([
      `Shop · 2026-12-21 08:30:01 UTC ${NOTE}`,
      `Shop · 2026-12-21 08:30:00 UTC #2 ${NOTE}`,
      `Shop · ${HEADING}`,
      "first of other",
    ]);
  });

  it("counts a Room thread's unread messages from the owner's alone, and keeps only the owner's reactions on its opening message", async () => {
    const { raw, store } = fixture();
    const opening = {
      ...messages.shop![1]!,
      reactions: [reaction("m2", "owner"), reaction("m2", "friend")],
    };
    raw.listChannelThreads = async () => [
      {
        thread: thread("shop"),
        messageCount: 2,
        lastReadSequence: 1,
        unreadCount: 7,
        openDecisionCount: 0,
        openingMessage: opening as never,
        work: work("m2"),
      },
    ];
    const [summary] = await store.listChannelThreads({ workspaceId: W, channelId: "c-shop" });
    expect(summary).toMatchObject({ messageCount: 1, lastReadSequence: 0, unreadCount: 1 });
    expect(summary!.openingMessage!.reactions.map((r) => r.author.authorId)).toEqual(["owner"]);
  });

  it("keeps a Room post's decision without another person's answer to it", async () => {
    const { raw, store } = fixture();
    raw.listGroupStream = async () =>
      ({
        items: [
          {
            message: messages.shop![1]!,
            reactions: [],
            decision: {
              threadId: "shop",
              messageId: "m2",
              state: "resolved",
              resolvedByMessageId: "m1",
              chosenOption: "Thu",
            },
          },
        ],
        nextBefore: null,
        readPosition: null,
      }) as never;
    const stream = await store.listGroupStream({ workspaceId: W, channelId: "c-shop" });
    expect(stream.items[0]!.decision).toEqual({
      threadId: "shop",
      messageId: "m2",
      state: "resolved",
    });
  });

  it("counts a Room thread, its decisions, and its Work card from the owner's messages", async () => {
    const { store } = fixture();
    const [summary] = await store.listChannelThreads({ workspaceId: W, channelId: "c-shop" });
    expect(summary).toMatchObject({
      thread: { title: `Shop · ${HEADING}` },
      messageCount: 1,
      lastReadSequence: 0,
      unreadCount: 1,
      openDecisionCount: 0,
    });
    expect(summary).not.toHaveProperty("openingMessage");
    expect(summary).not.toHaveProperty("work");
    expect(await store.getThread(at("shop"))).not.toHaveProperty("work");
    expect(await store.listThreadDecisions(W, "shop")).toEqual([
      { threadId: "shop", messageId: "m2", state: "resolved" },
    ]);
    expect(ids(await store.listThreadAttachments(W, "shop"))).toEqual(["m2"]);
  });

  it("leaves out reactions by others and on others' messages", async () => {
    const { store } = fixture();
    expect(
      (await store.listReactions(at("shop"))).map((r) => [r.messageId, r.author.authorId]),
    ).toEqual([["m2", "owner"]]);
  });

  it("leaves out requests and mentions in others' Room messages", async () => {
    const { store } = fixture();
    expect(ids(await store.listAgentUnreadRequests(W, UNNAMED))).toEqual(["m2", "m3"]);
  });

  it("leaves others' posts, repliers, replies and reactions out of the Room's stream", async () => {
    const { store } = fixture();
    const stream = await store.listGroupStream({ workspaceId: W, channelId: "c-shop" });
    expect(stream.items.map((item) => item.message.id)).toEqual(["m2"]);
    const [item] = stream.items;
    expect(item!.reactions).toEqual([]);
    expect(item!.post).toEqual({ replyCount: 0, openDecisionCount: 0, repliers: [] });
    const other = await store.listGroupStream({ workspaceId: W, channelId: "c-other" });
    expect(other.items[0]!.post?.repliers).toHaveLength(1);
  });

  it("tells whether a row may be read, for reads that don't go through the store", async () => {
    const { visible, heading } = fixture();
    expect(await visible("shop", "m1")).toBe(false);
    expect(await visible("shop", "m2")).toBe(true);
    expect(await visible("shop")).toBe(false);
    expect(await visible("other", "m3")).toBe(true);
    expect(await heading("other")).toBeNull();
    expect(await heading("shop")).toBe(`Shop · ${HEADING}`);
  });

  it("looks up each thread's Room once per request", async () => {
    const { raw, store } = fixture();
    raw.listAgentUnreadRequests = async () =>
      Array.from({ length: 500 }, (_, order) => row("shop", order % 2 ? "m1" : "m2"));
    expect(await store.listAgentUnreadRequests(W, UNNAMED)).toHaveLength(250);
    expect(raw.listChannels).toHaveBeenCalledTimes(1);
    expect(raw.findThreadChannelId).toHaveBeenCalledTimes(1);
    expect(raw.listMessages).toHaveBeenCalledTimes(1);
  });

  it("reads a Room thread among 500 with one look at each thread's Room and one read of its messages", async () => {
    const { raw } = fixture();
    const long = Array.from({ length: 4_000 }, (_, order) =>
      message(`s${order}`, "shop", order % 2 ? "friend" : "owner", order),
    );
    const threads = [thread("shop"), ...Array.from({ length: 499 }, (_, n) => thread(`t${n}`))];
    raw.listThreads = async () => threads;
    raw.listMessages.mockImplementation(async ({ threadId }) =>
      threadId === "shop" ? long : messages[threadId]!,
    );
    // As cliServer reads a thread, by id, and as it reads one the id read can't give.
    for (const exact of [true, false]) {
      raw.listChannels.mockClear();
      raw.findThreadChannelId.mockClear();
      raw.listMessages.mockClear();
      const reads = roomRunReads(
        raw as unknown as LinkedChatStore,
        W,
        (m) => m.authorUserId === "owner",
        () => null,
      );
      const getThread: LinkedChatStore["getThread"] = exact
        ? (input) => reads.store.getThread(input)
        : async () => Promise.reject(new Error("gone"));
      const read = await readChat(
        {
          workspaceId: W,
          store: reads.store,
          filePath: async () => null,
          dispatch: async () => null,
          errorDetail: "full",
          exact: { getThread, getMessage: reads.store.getMessage },
        } as unknown as Parameters<typeof readChat>[0],
        { threadId: "shop" } as Parameters<typeof readChat>[1],
      );
      expect(read).toMatchObject({ ok: true });
      expect((read as { messages: unknown[] }).messages).toHaveLength(2_000);
      expect(raw.listChannels).toHaveBeenCalledTimes(1);
      expect(raw.findThreadChannelId).not.toHaveBeenCalled();
      expect(raw.listMessages).toHaveBeenCalledTimes(1);
    }
  });

  it("passes every other call to the store", async () => {
    const { store } = fixture();
    await expect(store.listChannels({ workspaceId: W })).resolves.toHaveLength(3);
  });
});
