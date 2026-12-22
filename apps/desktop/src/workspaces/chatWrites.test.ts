import { testAgent } from "../testing/agentSettings";
import { testRoomHome } from "./testRoomHome";
import { describe, expect, it, vi } from "vitest";
import { parseActorKey } from "@dohc/workspace-contracts/actor-identity";
import type {
  ChatChannelSummary,
  ChatMessage,
  ChatReaction,
} from "@dohc/workspace-contracts/engine";
import type { ListedGrant } from "@dohc/automation-executor/roster-listing";
import {
  createChatWrites,
  deriveChatActorKey,
  type ChatWriter,
  type PersonWriter,
  type ChatWriteStore,
} from "./chatWrites";
import {
  answerDecision,
  answerDecisions,
  answerWithReply,
} from "@dohc/workspace-operations/chat-writes";
import type { CloudCredentials } from "./cloudCredentialStore";
import { RoomUncheckedError, type LinkedRoom } from "./linkedRoom";
import { createLinkedRoomSync, type LinkedRoomRelay } from "./linkedRoomPosts";
import {
  SharedChannelPushError,
  type PushSharedChannelResult,
  type RoomPushMode,
} from "@dohc/workspace-contracts/relay";
import type { JoinedSharedChannel, RegistryEntry } from "./registryStore";
import { deferred, type Deferred } from "../testing/deferred";
import { createShareRosters } from "../automations/shareRoster";
import type { RosterAnswer } from "@dohc/automation-executor/roster-listing";

const PERSON: PersonWriter = { via: "renderer" };
const AGENT: PersonWriter = { via: "cli", actor: "agent" };
const signedIn = (userId: string): CloudCredentials => ({
  serverUrl: "https://cloud.test",
  relayUrl: "https://relay.test",
  userId,
  email: `${userId}@test.invalid`,
  token: `token-${userId}`,
});
const joined: JoinedSharedChannel = {
  shareId: "share",
  channelWireId: "wire",
  access: "read-write",
  granterEmail: null,
  relayUrl: "https://relay.test",
  recipientUserId: "user-1",
};

type Pause = "channel" | "wire" | "warm" | "attachments" | "reactions";

function fixture() {
  const events: string[] = [];
  const holds = new Map<Pause, { entered: Deferred; held: Deferred }>();
  async function reach(point: Pause) {
    events.push(point);
    const hold = holds.get(point);
    if (!hold) return;
    holds.delete(point);
    hold.entered.resolve();
    await hold.held.promise;
  }
  const row: Pick<
    RegistryEntry,
    "remote" | "pausedRemote" | "shareView" | "sharedChannels" | "shareRoster"
  > = {
    remote: { serverUrl: "https://cloud.test", ownerUserId: "user-1" },
  };
  const reactions: ChatReaction[] = [];
  const channel: ChatChannelSummary = {
    id: "channel",
    workspaceId: "workspace",
    name: "Trip",
    slug: "trip",
    kind: "channel",
    type: "both",
    purpose: "",
    folderPath: "Trip",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadCount: 1,
    unreadCount: 0,
  };
  const message = ({
    automation: _automation,
    authorActorKey,
    ...input
  }: Parameters<ChatWriteStore["sendMessage"]>[0]): ChatMessage => ({
    ...input,
    ...(authorActorKey !== null ? { authorActorKey } : {}),
    id: "message",
    createdAtMs: 2,
    attachments: (input.attachments ?? []).map((attachment, index) => ({
      ...attachment,
      attachmentId: `attachment-${index}`,
      threadId: input.threadId,
      messageId: "message",
      targetKind: "file",
      createdAtMs: 2,
    })),
  });
  const store = {
    getMessage: vi.fn<ChatWriteStore["getMessage"]>(async () => {
      throw Error("missing message");
    }),
    listChannelThreads: vi.fn<ChatWriteStore["listChannelThreads"]>(async () => []),
    getThread: vi.fn<ChatWriteStore["getThread"]>(async (input) => ({
      thread: {
        id: input.threadId,
        workspaceId: input.workspaceId,
        title: "",
        createdAtMs: 1,
        updatedAtMs: 1,
        lane: "posts",
      },
      channel: null,
      messageCount: 0,
    })),
    listMessagesPage: vi.fn<ChatWriteStore["listMessagesPage"]>(async () => ({
      messages: [],
      nextAfterMessageOrder: 0,
    })),
    findThreadChannelId: vi.fn(async (): Promise<string | null> => {
      await reach("channel");
      return "channel";
    }),
    getChannelWireId: vi.fn(async (): Promise<string | null> => {
      await reach("wire");
      return "wire";
    }),
    listChannels: vi.fn(async (): Promise<ChatChannelSummary[]> => [channel]),
    createThread: vi.fn<ChatWriteStore["createThread"]>(async (input) => ({
      id: "file-thread",
      workspaceId: input.workspaceId,
      title: input.title ?? "New chat",
      createdAtMs: 1,
      updatedAtMs: 1,
      linkedFile: { ...input.linkedFile, linkedAtMs: 1 },
    })),
    sendMessage: vi.fn<ChatWriteStore["sendMessage"]>(async (input) => {
      events.push("write");
      return message(input);
    }),
    startChannelThread: vi.fn<ChatWriteStore["startChannelThread"]>(async (input) => {
      events.push("write");
      return {
        thread: {
          id: "thread",
          workspaceId: input.workspaceId,
          title: "",
          createdAtMs: 1,
          updatedAtMs: 1,
        },
        message: message({ ...input, threadId: "thread" }),
      };
    }),
    resolveChatDecision: vi.fn<ChatWriteStore["resolveChatDecision"]>(async (input) => {
      events.push("resolve");
      return { ...input, state: "resolved", atMs: 3 };
    }),
    listThreadDecisions: vi.fn<ChatWriteStore["listThreadDecisions"]>(
      async (workspaceId, threadId) => [
        {
          workspaceId,
          threadId,
          messageId: "question",
          state: "open",
          atMs: 1,
          options: ["Monday", "Tuesday"],
        },
      ],
    ),
    listReactions: vi.fn<ChatWriteStore["listReactions"]>(async () => {
      await reach("reactions");
      return [...reactions];
    }),
    setReaction: vi.fn<ChatWriteStore["setReaction"]>(async (input) => {
      events.push(`react:${input.author.authorId}:${input.state}`);
      const { authorId, kind, agentId = "" } = input.author;
      const reaction = {
        ...input,
        reactionId: `${authorId}:${kind}:${agentId}:${input.emoji}`,
        atMs: 4,
      };
      const index = reactions.findIndex((entry) => entry.reactionId === reaction.reactionId);
      if (index >= 0) reactions.splice(index, 1);
      if (input.state === "added") reactions.push(reaction);
      return reaction;
    }),
  };
  let credentials: CloudCredentials | null = signedIn("user-1");
  // The credential cache bumps its generation whenever it replaces a session.
  let generation = 1;
  const session: { key: string | null; changing: boolean } = { key: "user-1", changing: false };
  let displayName = "Sam";
  const warmCredentials = vi.fn(async () => {
    await reach("warm");
  });
  const effects = {
    projectChatBookmarks: vi.fn(),
    queueCloudSync: vi.fn(),
    syncSharedChannelsForChatTarget: vi.fn(async () => undefined),
    pushShareViewChat: vi.fn(async () => undefined),
    sendRoomPosts: vi.fn(
      async (_workspaceId: string, _mode: RoomPushMode): Promise<unknown> => undefined,
    ),
    scanChatDispatch: vi.fn(async () => undefined),
    notifyRenderer: vi.fn(),
  };
  // Where each file sits now: the file the tests comment on sits in plans.
  const currentPathOf = vi.fn(
    async (_workspaceId: string, objectId: string): Promise<string | null> =>
      objectId === "object" ? "plans/day-1.md" : null,
  );
  // How a Room's home reads, as the roster manager would give it.
  const rooms = {
    home: testRoomHome,
    list: async (_workspaceId: string, _signal?: AbortSignal): Promise<{ kind: string } | void> =>
      undefined,
  };
  const room: { now: LinkedRoom | null | Error } = { now: null };
  const linkedRoomFor = vi.fn(async () => {
    if (room.now instanceof Error) throw room.now;
    return room.now;
  });
  const roomPostQueued = vi.fn();
  const writes = createChatWrites({
    linkedRoomFor,
    roomPostQueued,
    readRoomAgents: async () => [
      { id: "codex", ...testAgent({ launch: { tool: "codex", executable: "/bin/codex" } }) },
      { id: "default", ...testAgent({ enabled: false }) },
    ],
    currentPathOf,
    findWorkspace: () => row,
    roomHome: () => rooms.home(row),
    listRoomShares: (workspaceId, signal) => rooms.list(workspaceId, signal),
    warmCredentials,
    currentCredentials: () => credentials,
    currentCredentialGeneration: () => generation,
    currentSessionKey: () => session.key,
    sessionChanging: () => session.changing,
    localUserDisplayName: () => displayName,
    agentDisplayName: async (agentId?: string) =>
      agentId === "codex" ? "Codex" : agentId === "terminal" ? "Terminal" : "Nova",
    // The person's agents: Nova, the default, and Codex, which dohc starts,
    // and Terminal and Scout, which they run.
    agentIdsToWake: async (
      body: string,
      dmAgentId: string | null,
      answeredAgentIds: readonly string[],
    ) => [
      ...new Set([
        ...(dmAgentId !== null && dmAgentId !== "terminal" ? [dmAgentId] : []),
        ...Object.entries({ default: "@nova", codex: "@codex" }).flatMap(([id, handle]) =>
          body.toLowerCase().includes(handle) ? [id] : [],
        ),
        ...answeredAgentIds.filter((id) => id === "default" || id === "codex"),
      ]),
    ],
    localInstallationId: () => "local-id",
    async betweenDispatchScans(_workspaceId, write) {
      events.push("hold");
      try {
        return await write();
      } finally {
        events.push("release");
      }
    },
    ...effects,
  });
  const place = { workspaceId: "workspace", store };
  const attachments = vi.fn(async () => {
    await reach("attachments");
    return [{ objectId: "object", pathHint: "notes.md" }];
  });
  return {
    room,
    linkedRoomFor,
    roomPostQueued,
    events,
    row,
    rooms,
    reactions,
    store,
    warmCredentials,
    effects,
    writes,
    place,
    attachments,
    channel,
    currentPathOf,
    session,
    setDisplayName: (name: string) => {
      displayName = name;
    },
    setCredentials: (value: CloudCredentials | null) => {
      credentials = value;
      generation += 1;
    },
    holdAt(point: Pause) {
      const hold = { entered: deferred(), held: deferred() };
      holds.set(point, hold);
      return hold;
    },
    writeEach: {
      send: () =>
        writes.sendMessage(place, {
          writer: PERSON,
          threadId: "thread",
          body: "Hi",
          resolveAttachments: attachments,
        }),
      start: () =>
        writes.startThread(place, {
          writer: AGENT,
          channelId: "channel",
          body: "Hi",
          resolveAttachments: attachments,
        }),
      react: () =>
        writes.setReaction(place, {
          writer: PERSON,
          threadId: "thread",
          messageId: "message",
          emoji: "👍",
          state: "added",
        }),
      toggle: () =>
        writes.setReaction(place, {
          writer: PERSON,
          threadId: "thread",
          messageId: "message",
          emoji: "👍",
          state: "toggle",
        }),
      answer: () =>
        answerDecision(writes.host(place, { writer: PERSON, resolveAttachments: attachments }), {
          threadId: "thread",
          body: "Monday",
          resolves: { messageId: "question", chosenOption: "Monday" },
        }),
      answerWith: () =>
        answerWithReply(writes.host(place, { writer: PERSON }), {
          threadId: "thread",
          messageId: "question",
          replyId: "message",
          chosenOption: "Monday",
        }),
    },
  };
}

// `roomSetAside`: the refusal found the Room closed or read-only, so it asks
// the Room to set this person's older unsent posts aside.
function expectNothingWritten(test: ReturnType<typeof fixture>, roomSetAside = false) {
  for (const method of [
    "createThread",
    "sendMessage",
    "startChannelThread",
    "resolveChatDecision",
    "setReaction",
  ] as const) {
    expect(test.store[method]).not.toHaveBeenCalled();
  }
  for (const [name, effect] of Object.entries(test.effects)) {
    if (name === "sendRoomPosts" && roomSetAside) {
      expect(effect).toHaveBeenCalledExactlyOnceWith("workspace", "setAsideOnly");
    } else expect(effect).not.toHaveBeenCalled();
  }
}

describe("chat writes", () => {
  it.each([PERSON])("refuses invalid message bodies before any write for %j", async (writer) => {
    for (const [body, reason] of [
      ["界".repeat(30_000), "The message is longer than 64 KiB. Shorten it."],
      [" \r\n\uFEFF", "The message is empty. Enter a message."],
    ] as const) {
      const test = fixture();
      await expect(
        test.writes.sendMessage(test.place, {
          writer,
          threadId: "thread",
          body,
          resolveAttachments: test.attachments,
        }),
      ).rejects.toThrow(reason);
      await expect(
        test.writes.startThread(test.place, {
          writer,
          channelId: "channel",
          body,
          resolveAttachments: test.attachments,
        }),
      ).rejects.toThrow(reason);
      expect(test.attachments).not.toHaveBeenCalled();
      expectNothingWritten(test);
    }
  });

  it("writes a person's message under the verified identity and wakes dispatch", async () => {
    const test = fixture();
    const sent = await test.writes.sendMessage(test.place, {
      writer: PERSON,
      threadId: "thread",
      parentMessageId: "parent",
      body: "Hello",
      resolveAttachments: test.attachments,
    });
    expect(test.store.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace",
        threadId: "thread",
        parentMessageId: "parent",
        body: "Hello",
        author: { kind: "human", displayName: "Sam" },
        authorUserId: "user-1",
        attachments: [{ objectId: "object", pathHint: "notes.md" }],
      }),
    );
    expect(sent.id).toBe("message");
    expect(test.effects.scanChatDispatch).toHaveBeenCalledWith("workspace");
  });

  it("writes an app's message as the app, with the app origin, waking only its agent", async () => {
    const test = fixture();
    test.store.getChannelWireId.mockResolvedValue("channel_wire_agent_v1_codex");
    await test.writes.startThread(test.place, {
      writer: { via: "app", name: "workshop-island", agentId: "codex" },
      channelId: "channel",
      body: "@nova and @Codex, Tock is stuck on the bridge.",
      resolveAttachments: async () => [],
    });
    expect(test.store.startChannelThread).toHaveBeenCalledWith(
      expect.objectContaining({
        author: { kind: "human", displayName: "workshop-island" },
        origin: "app",
        wakeAgentIds: ["codex"],
      }),
    );
    expect(test.effects.scanChatDispatch).toHaveBeenCalledWith("workspace");
  });

  it("writes an automation's post under its own name, its person, its ids, and its chain depth", async () => {
    const test = fixture();
    const automation: ChatWriter = {
      via: "automation",
      automationId: "collection:Tasks#tell",
      name: "Tell the trip",
      depth: 2,
    };
    await test.writes.startThread(test.place, {
      writer: automation,
      channelId: "channel",
      lane: "posts",
      threadId: "thread-auto-1",
      body: "Done",
      messageId: "message-auto-1",
      idempotencyKey: "atc_1/h/0/post",
      resolveAttachments: async () => [],
    });
    expect(test.store.startChannelThread).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace",
        channelId: "channel",
        lane: "posts",
        threadId: "thread-auto-1",
        body: "Done",
        messageId: "message-auto-1",
        idempotencyKey: "atc_1/h/0/post",
        author: { kind: "automation", displayName: "Tell the trip" },
        authorOwnerDisplayName: "Sam",
        automation: { automationId: "collection:Tasks#tell", chainDepth: 2 },
        authorUserId: "user-1",
      }),
    );
    // Nothing on screen asked for it, so the windows hear of it.
    expect(test.effects.notifyRenderer).toHaveBeenCalledWith("workspace");
  });

  it("refuses a send in an ended joined channel before any row", async () => {
    const test = fixture();
    test.row.sharedChannels = [{ ...joined, ended: true }];
    await expect(test.writeEach.send()).rejects.toThrow("You can only read this.");
    expect(test.attachments).not.toHaveBeenCalled();
    expectNothingWritten(test);
  });

  it.each(["send", "file"] as const)(
    "refuses %s in a received share at View before any store read",
    async (kind) => {
      const test = fixture();
      test.row.shareView = {
        shareId: "share",
        granterEmail: "owner@test.invalid",
        genericChatWritable: true,
        grantedSelector: { paths: ["notes"], versionId: null, access: "view" },
      };
      const linkedFile = vi.fn(async () => ({ objectId: "object", pathHint: "notes.md" }));
      const write =
        kind === "file"
          ? test.writes.createFileThread(test.place, { title: "Notes", linkedFile })
          : test.writeEach[kind]();
      await expect(write).rejects.toThrow("Chats are read-only in this shared view.");
      expect(linkedFile).not.toHaveBeenCalled();
      expect(test.store.findThreadChannelId).not.toHaveBeenCalled();
      expect(test.warmCredentials).not.toHaveBeenCalled();
      expectNothingWritten(test);
    },
  );

  // A received canvas is a path share on the canvas's folder.
  describe("a received canvas", () => {
    const FILES_ONLY = "In a shared view you can comment on its files only.";
    function canvas(access: "view" | "comment" | "edit", versionId: string | null = null) {
      const test = fixture();
      delete test.row.remote;
      test.row.shareView = {
        shareId: "canvas-share",
        granterEmail: "owner@test.invalid",
        genericChatWritable: false,
        relayUrl: "https://relay.test",
        recipientUserId: "user-1",
        grantedSelector: { paths: ["plans"], versionId, access },
      };
      return test;
    }
    // A thread on plans/day-1.md, which the canvas holds.
    function onFile(test: ReturnType<typeof canvas>) {
      test.store.findThreadChannelId.mockResolvedValue(null);
      test.store.getThread.mockResolvedValue({
        thread: {
          id: "thread",
          workspaceId: "workspace",
          title: "Food",
          createdAtMs: 1,
          updatedAtMs: 1,
          linkedFile: { objectId: "object", pathHint: "plans/day-1.md", linkedAtMs: 1 },
        },
        channel: null,
        messageCount: 1,
      });
    }
    const linkedFile = async () => ({ objectId: "object", pathHint: "plans/day-1.md" });

    it.each(["comment", "edit"] as const)(
      "comments, replies and resolves on its files at %s as the account that received it",
      async (access) => {
        const test = canvas(access);
        onFile(test);
        await expect(test.writes.mayComment(test.place, "object")).resolves.toEqual({
          canComment: true,
        });
        await test.writes.createFileThread(test.place, { title: "Food", linkedFile });
        await test.writeEach.send();
        await test.writes.setReaction(test.place, {
          writer: PERSON,
          threadId: "thread",
          messageId: "message",
          emoji: "✅",
          state: "added",
        });
        expect(test.store.createThread).toHaveBeenCalledOnce();
        expect(test.store.sendMessage.mock.calls[0]?.[0].authorUserId).toBe("user-1");
        expect(test.store.setReaction.mock.calls[0]?.[0].author.authorId).toBe("user-1");
        await vi.waitFor(() =>
          expect(test.effects.pushShareViewChat).toHaveBeenCalledWith("workspace"),
        );
        expect(test.effects.queueCloudSync).not.toHaveBeenCalled();
      },
    );

    it("takes no post in a channel, whatever its level", async () => {
      const test = canvas("edit");
      // A thread start names its channel, so it refuses before any store read.
      await expect(test.writeEach.start()).rejects.toThrow(FILES_ONLY);
      expect(test.store.findThreadChannelId).not.toHaveBeenCalled();
      expect(test.warmCredentials).not.toHaveBeenCalled();
      // A thread in a Group the store holds takes the path share's level
      // nowhere: its Room has its own share.
      for (const kind of ["send", "react"] as const) {
        await expect(test.writeEach[kind]()).rejects.toThrow(FILES_ONLY);
      }
      expectNothingWritten(test);
    });

    it("takes no comment at View, through a version share, signed out or from another account", async () => {
      const as = (access: "view" | "comment", credentials: CloudCredentials | null) => {
        const test = canvas(access);
        test.setCredentials(credentials);
        return test;
      };
      for (const [test, refusal, admission] of [
        [canvas("view"), "Chats are read-only in this shared view.", { canComment: false }],
        [
          canvas("comment", "version-1"),
          "Chats are read-only in this shared view.",
          { canComment: false },
        ],
        // At View the banner already says why; signing in would not help.
        [as("view", null), "Chats are read-only in this shared view.", { canComment: false }],
        [
          as("comment", null),
          "This computer is signed in to a different",
          { canComment: false, blockedBy: "signed-out" },
        ],
        [
          as("comment", signedIn("user-2")),
          "This computer is signed in to a different",
          { canComment: false, blockedBy: "another-account" },
        ],
      ] as const) {
        onFile(test);
        await expect(test.writes.mayComment(test.place, "object")).resolves.toEqual(admission);
        await expect(
          test.writes.createFileThread(test.place, { title: "Food", linkedFile }),
        ).rejects.toThrow(refusal);
        await expect(test.writeEach.send()).rejects.toThrow(refusal);
        expectNothingWritten(test);
        expect(test.effects.pushShareViewChat).not.toHaveBeenCalled();
      }
    });
  });

  describe("a received canvas's Room", () => {
    const ROOM_CLOSED = "In a shared view you can comment on its files only.";
    const ROOM_READ_ONLY = "This Room is read-only for you now.";
    const ROOM_ENDED = "This Room isn't open to you now.";
    const ROOM_CHANGED = "This Room changed while you were posting. Try again.";
    const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
    const ROOM: LinkedRoom = {
      roomShareId: "room-share",
      fileShareId: "canvas-share",
      ownerWorkspaceId: `share-source:v1:${"a".repeat(64)}`,
      channelWireId: "wire",
      granterUserId: "owner",
      recipientUserId: "user-1",
      access: "read-write",
      grant: { grantId: "room-grant", generation: 1 },
    };
    function recipient(room: LinkedRoom | Error | null = ROOM) {
      const test = fixture();
      delete test.row.remote;
      test.row.shareView = {
        shareId: "canvas-share",
        granterUserId: "owner",
        granterEmail: null,
        genericChatWritable: false,
        relayUrl: "https://relay.test",
        recipientUserId: "user-1",
        grantedSelector: { paths: [CANVAS], versionId: null, access: "comment" },
      };
      test.room.now = room;
      test.channel.type = "chat";
      test.store.getThread.mockImplementation(async (input) => ({
        thread: {
          id: input.threadId,
          workspaceId: input.workspaceId,
          title: "",
          createdAtMs: 1,
          updatedAtMs: 1,
          lane: "chat",
        },
        channel: null,
        messageCount: 0,
      }));
      return test;
    }
    const post = (test: ReturnType<typeof fixture>, body = "Hi") =>
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body,
        resolveAttachments: test.attachments,
      });

    it("posts and starts threads there as the recipient, waking no agent", async () => {
      const test = recipient();
      await post(test, "@nova @codex can you check stock?");
      await test.writes.startThread(test.place, {
        writer: PERSON,
        channelId: "channel",
        lane: "chat",
        body: "@nova new thread",
        resolveAttachments: test.attachments,
      });
      for (const written of [
        test.store.sendMessage.mock.calls[0]![0],
        test.store.startChannelThread.mock.calls[0]![0],
      ]) {
        expect(written.authorUserId).toBe("user-1");
        expect(written).not.toHaveProperty("wakeAgentIds");
      }
      expect(test.effects.queueCloudSync).not.toHaveBeenCalled();
    });

    it("sends a post or reaction in the Room through the Room's own send, and no comment with it", async () => {
      const test = recipient();
      await post(test);
      await test.writeEach.react();
      await vi.waitFor(() => expect(test.effects.sendRoomPosts).toHaveBeenCalledTimes(2));
      expect(test.effects.sendRoomPosts).toHaveBeenNthCalledWith(1, "workspace", "send");
      // A reaction sends nothing while an older post is unsent.
      expect(test.effects.sendRoomPosts).toHaveBeenNthCalledWith(2, "workspace", "unlessPostsWait");
      expect(test.effects.pushShareViewChat).not.toHaveBeenCalled();
    });

    type Test = ReturnType<typeof fixture>;
    // The Room's own send on this device, over a push that does as the engine
    // does: it holds a reaction or an answer behind an unsent post.
    function liveRoom(test: Test) {
      const unsent = new Set<string>();
      const sent: string[] = [];
      let failNext = false;
      const push = vi.fn(
        async (input: {
          mode?: RoomPushMode;
          withhold?: true;
          posts?: string[];
        }): Promise<PushSharedChannelResult> => {
          // This device asks only about posts it hasn't seen sent.
          for (const id of input.posts ?? []) unsent.add(id);
          const sends =
            !input.withhold &&
            input.mode !== "setAsideOnly" &&
            !(input.mode === "unlessPostsWait" && unsent.size > 0);
          const states = (input.posts ?? []).map((messageId) => ({
            messageId,
            state: input.withhold
              ? ("withheld" as const)
              : sends && !failNext
                ? ("sent" as const)
                : ("unsent" as const),
          }));
          if (failNext) {
            failNext = false;
            throw new SharedChannelPushError(states, { cause: new Error("relay down") });
          }
          if (sends || input.withhold) {
            for (const id of unsent) if (sends) sent.push(id);
            unsent.clear();
          }
          return { pushed: sends ? states.length : 0, posts: states };
        },
      );
      const relay: LinkedRoomRelay = {
        resolve: () => test.linkedRoomFor(),
        client: { pullSharedChannel: vi.fn(), pushSharedChannel: push },
      };
      const rooms = createLinkedRoomSync({
        changed: () => undefined,
        reach: async (_view, send) => await send(relay),
      });
      test.roomPostQueued.mockImplementation((view: string, id: string, room: LinkedRoom) =>
        rooms.queued(view, id, room),
      );
      test.effects.sendRoomPosts.mockImplementation(rooms.send);
      // Settles once every send asked for so far has.
      const settled = () =>
        Promise.allSettled(test.effects.sendRoomPosts.mock.results.map((result) => result.value));
      return { rooms, push, sent: settled, delivered: sent, failNext: () => (failNext = true) };
    }

    it.each([
      ["a reaction", async () => undefined, (test: Test) => test.writeEach.react()],
      [
        "an answer with a reply that saved",
        // The reply was sent before the post that wasn't.
        async (test: Test) => void test.store.getMessage.mockResolvedValue(await post(test, "Mon")),
        (test: Test) => test.writeEach.answerWith(),
      ],
    ])("leaves a post that wasn't sent alone when %s sends", async (_what, before, write) => {
      const test = recipient();
      const { rooms, push, sent, delivered, failNext } = liveRoom(test);
      await before(test);
      await sent();
      failNext();
      const failed = await post(test);
      await sent();
      expect(rooms.delivery("workspace", failed.id)).toBe("not-sent");
      const deliveredBefore = delivered.length;
      push.mockClear();
      await write(test);
      await sent();
      expect(push).toHaveBeenCalledWith(expect.objectContaining({ mode: "unlessPostsWait" }));
      expect(delivered.slice(deliveredBefore)).toEqual([]);
      expect(rooms.delivery("workspace", failed.id)).toBe("not-sent");
    });

    it.each([
      ["read-only", { ...ROOM, access: "read-only" as const }],
      ["closed", null],
    ])("sets older posts aside for good when a post finds the Room %s", async (_why, now) => {
      for (const at of ["admission", "commit"]) {
        const test = recipient();
        const { rooms, push, sent, failNext } = liveRoom(test);
        failNext();
        const failed = await post(test);
        await sent();
        test.room.now = now;
        if (at === "commit") test.linkedRoomFor.mockResolvedValueOnce(ROOM);
        await expect(post(test)).rejects.toThrow(now ? ROOM_READ_ONLY : ROOM_ENDED);
        await sent();
        expect(push).toHaveBeenLastCalledWith({
          shareId: "room-share",
          channelWireId: "wire",
          mode: "setAsideOnly",
          withhold: true,
          posts: [failed.id],
        });
        expect(rooms.delivery("workspace", failed.id), at).toBe("withheld");
      }
    });

    it("keeps older posts to send again when a post can't check the Room", async () => {
      for (const at of ["admission", "commit"]) {
        const test = recipient();
        const { rooms, push, sent, failNext } = liveRoom(test);
        failNext();
        const failed = await post(test);
        await sent();
        push.mockClear();
        test.room.now = new RoomUncheckedError();
        if (at === "commit") test.linkedRoomFor.mockResolvedValueOnce(ROOM);
        await expect(post(test)).rejects.toThrow("can't reach the server");
        await sent();
        expect(push, at).not.toHaveBeenCalled();
        expect(rooms.delivery("workspace", failed.id), at).toBe("not-sent");
      }
    });

    it.each([
      ["read-only", { ...ROOM, access: "read-only" as const }, ROOM_READ_ONLY],
      ["closed", null, ROOM_ENDED],
      ["unchecked", new RoomUncheckedError(), "can't reach the server"],
    ])(
      "keeps the Room's own refusal on a canvas pinned at View when the Room is %s",
      async (_why, room, refusal) => {
        const test = recipient(room);
        test.row.shareView!.grantedSelector = { paths: [CANVAS], versionId: null, access: "view" };
        await expect(post(test)).rejects.toThrow(refusal);
        expectNothingWritten(test, !(room instanceof Error));
      },
    );

    it("leaves a post in the person's own home alone, waking its agent", async () => {
      const test = fixture();
      test.channel.type = "chat";
      test.room.now = ROOM;
      await test.writes.startThread(test.place, {
        writer: PERSON,
        channelId: "channel",
        lane: "chat",
        body: "Hello @codex",
        resolveAttachments: test.attachments,
      });
      expect(test.store.startChannelThread.mock.calls[0]?.[0].wakeAgentIds).toEqual(["codex"]);
      expect(test.linkedRoomFor).not.toHaveBeenCalled();
    });

    it("asks the relay on every post and again as it saves, and stops when the Room goes to View", async () => {
      const test = recipient();
      await post(test);
      expect(test.linkedRoomFor).toHaveBeenCalledTimes(2);
      test.room.now = { ...ROOM, access: "read-only" };
      await expect(post(test)).rejects.toThrow(ROOM_READ_ONLY);
      expect(test.linkedRoomFor).toHaveBeenCalledTimes(3);
      expect(test.store.sendMessage).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["the relay can't confirm the Room", null, ROOM_ENDED],
      ["the Room is read-only", { ...ROOM, access: "read-only" as const }, ROOM_READ_ONLY],
      ["the post is in another channel", { ...ROOM, channelWireId: "room-wire" }, ROOM_CLOSED],
      [
        "the server can't be reached to check it",
        new RoomUncheckedError(),
        "can't reach the server",
      ],
    ])("refuses a post when %s", async (_why, room, refusal) => {
      const test = recipient(room);
      await expect(post(test)).rejects.toThrow(refusal);
      expectNothingWritten(test, refusal === ROOM_ENDED || refusal === ROOM_READ_ONLY);
    });

    it.each([
      ["goes to View", { ...ROOM, access: "read-only" as const }, ROOM_READ_ONLY],
      [
        "is granted again",
        { ...ROOM, grant: { grantId: "room-grant", generation: 2 } },
        ROOM_CHANGED,
      ],
      ["ends", null, ROOM_ENDED],
      ["can't be checked", new RoomUncheckedError(), "can't reach the server"],
    ])(
      "refuses a post when the Room %s while the post is admitted",
      async (_why, later, refusal) => {
        const test = recipient(later);
        test.linkedRoomFor.mockResolvedValueOnce(ROOM);
        await expect(post(test)).rejects.toThrow(refusal);
        expectNothingWritten(test, refusal === ROOM_ENDED || refusal === ROOM_READ_ONLY);
      },
    );

    it("shows a saved Room post as waiting to send, under the Room it was admitted in", async () => {
      const test = recipient();
      const sent = await post(test);
      expect(test.roomPostQueued).toHaveBeenCalledWith("workspace", sent.id, ROOM);
      const started = await test.writes.startThread(test.place, {
        writer: PERSON,
        channelId: "channel",
        lane: "chat",
        body: "New",
        resolveAttachments: test.attachments,
      });
      expect(test.roomPostQueued).toHaveBeenLastCalledWith("workspace", started.message.id, ROOM);
    });

    it("asks the relay nothing for a comment on a file, which no Room holds", async () => {
      const test = recipient();
      test.store.findThreadChannelId.mockResolvedValue(null);
      await post(test).catch(() => undefined);
      expect(test.linkedRoomFor).not.toHaveBeenCalled();
    });

    it("asks the relay nothing for a share of a canvas and another path, which comes with no Room", async () => {
      const test = recipient();
      test.row.shareView!.grantedSelector = {
        paths: [CANVAS, "notes"],
        versionId: null,
        access: "comment",
      };
      await post(test).catch(() => undefined);
      expect(test.linkedRoomFor).not.toHaveBeenCalled();
    });

    it("posts with a file link in the Room at Comment while the canvas itself is at View", async () => {
      const test = recipient();
      test.row.shareView!.grantedSelector = {
        paths: [CANVAS],
        versionId: null,
        access: "view",
      };
      await expect(post(test, `See @[${CANVAS}/plan.md]`)).resolves.toMatchObject({
        body: `See @[${CANVAS}/plan.md]`,
      });
    });

    it.each([
      [
        "a post in a thread of the Room's posts lane",
        "posts" as const,
        "chat" as const,
        "channel" as const,
      ],
      [
        "a thread in a channel that isn't a chat",
        "chat" as const,
        "both" as const,
        "channel" as const,
      ],
      [
        "a thread in a direct message on the Room's wire",
        "chat" as const,
        "chat" as const,
        "dm" as const,
      ],
    ])("refuses %s, which isn't the Room's", async (_why, lane, type, kind) => {
      const test = recipient();
      test.channel.type = type;
      test.channel.kind = kind;
      test.store.getThread.mockImplementation(async (input) => ({
        thread: {
          id: input.threadId,
          workspaceId: input.workspaceId,
          title: "",
          createdAtMs: 1,
          updatedAtMs: 1,
          lane,
        },
        channel: null,
        messageCount: 0,
      }));
      await expect(post(test)).rejects.toThrow(ROOM_CLOSED);
      expectNothingWritten(test);
    });

    it("refuses starting a thread in the Room's posts lane", async () => {
      const test = recipient();
      await expect(
        test.writes.startThread(test.place, {
          writer: PERSON,
          channelId: "channel",
          lane: "posts",
          body: "New",
          resolveAttachments: test.attachments,
        }),
      ).rejects.toThrow(ROOM_CLOSED);
      expectNothingWritten(test);
      expect(test.linkedRoomFor).not.toHaveBeenCalled();
    });

    it("refuses a post from another account than the one that received it", async () => {
      const test = recipient();
      test.setCredentials(signedIn("user-2"));
      await expect(post(test)).rejects.toThrow();
      expectNothingWritten(test);
    });

    it.each([
      ["names the canvas", CANVAS],
      ["names no folder", undefined],
    ])(
      "refuses an agent on this computer there, whose post, reply, thread and reaction send nothing, when its channel %s",
      async (_folder, folderPath) => {
        const agentWrites = {
          post: (test: Test) =>
            test.writes.sendMessage(test.place, {
              writer: AGENT,
              threadId: "thread",
              body: "Done",
              resolveAttachments: test.attachments,
            }),
          reply: (test: Test) =>
            test.writes.sendMessage(test.place, {
              writer: AGENT,
              threadId: "thread",
              parentMessageId: "message",
              body: "Done",
              resolveAttachments: test.attachments,
            }),
          thread: (test: Test) =>
            test.writes.startThread(test.place, {
              writer: AGENT,
              channelId: "channel",
              lane: "chat",
              body: "Done",
              resolveAttachments: test.attachments,
            }),
          reaction: (test: Test) =>
            test.writes.setReaction(test.place, {
              writer: AGENT,
              threadId: "thread",
              messageId: "message",
              emoji: "👍",
              state: "added",
            }),
        };
        for (const [kind, write] of Object.entries(agentWrites)) {
          const test = recipient();
          const listed = vi.spyOn(test.rooms, "list");
          test.channel.folderPath = folderPath;
          // As this device's copy has it: the thread sits in the Room's channel.
          const thread = test.store.getThread.getMockImplementation()!;
          test.store.getThread.mockImplementation(async (input) => ({
            ...(await thread(input)),
            channel: test.channel,
          }));
          await expect(write(test), kind).rejects.toThrow(
            "Agent doesn't take part in shared Rooms.",
          );
          expectNothingWritten(test);
          // The Room's grant says it's shared, so no listing of this home's shares is asked.
          expect(listed, kind).not.toHaveBeenCalled();
        }
      },
    );

    it.each([
      ["whose channel this copy doesn't list", "unlisted"],
      ["in another channel", "other"],
    ] as const)(
      "refuses a person's and an agent's reply, new thread and reaction %s, writing nothing",
      async (_where, where) => {
        for (const [who, writer] of [
          ["person", PERSON],
          ["agent", AGENT],
        ] as const) {
          const writes = {
            reply: (test: Test) =>
              test.writes.sendMessage(test.place, {
                writer,
                threadId: "thread",
                parentMessageId: "message",
                body: "Done",
                resolveAttachments: test.attachments,
              }),
            thread: (test: Test) =>
              test.writes.startThread(test.place, {
                writer,
                channelId: "channel",
                lane: "chat",
                body: "Done",
                resolveAttachments: test.attachments,
              }),
            reaction: (test: Test) =>
              test.writes.setReaction(test.place, {
                writer,
                threadId: "thread",
                messageId: "message",
                emoji: "👍",
                state: "added",
              }),
          };
          for (const [kind, write] of Object.entries(writes)) {
            const test = recipient(
              where === "other" ? { ...ROOM, channelWireId: "room-wire" } : ROOM,
            );
            if (where === "unlisted") test.store.listChannels.mockResolvedValue([]);
            await expect(write(test), `${who} ${kind}`).rejects.toThrow(ROOM_CLOSED);
            expectNothingWritten(test);
          }
        }
      },
    );

    it("reacts there as the recipient, until the Room goes to View", async () => {
      const test = recipient();
      await test.writeEach.react();
      expect(test.store.setReaction.mock.calls[0]![0].author.authorId).toBe("user-1");
      test.room.now = { ...ROOM, access: "read-only" };
      await expect(test.writeEach.toggle()).rejects.toThrow(ROOM_READ_ONLY);
      expect(test.store.setReaction).toHaveBeenCalledTimes(1);
    });
  });

  describe("a joined workspace", () => {
    const JOINED_REACH = "In a joined workspace you can post in Groups and comment on files only.";
    function member(access: "view" | "comment" | "edit", extra: { ended?: true } = {}) {
      const test = fixture();
      delete test.row.remote;
      test.row.shareView = {
        shareId: "membership",
        granterEmail: null,
        genericChatWritable: false,
        relayUrl: "https://relay.test",
        recipientUserId: "user-1",
        grantedSelector: { paths: [], versionId: null, access, wholeWorkspace: true },
        ...extra,
      };
      return test;
    }

    it.each(["comment"] as const)(
      "posts, replies and reacts in a Group at %s as the account that joined",
      async (access) => {
        for (const kind of ["send", "start", "react", "answer"] as const) {
          const test = member(access);
          await test.writeEach[kind]();
          const written =
            kind === "send" || kind === "answer"
              ? test.store.sendMessage.mock.calls[0]?.[0]
              : kind === "start"
                ? test.store.startChannelThread.mock.calls[0]?.[0]
                : undefined;
          if (written) expect(written.authorUserId).toBe("user-1");
          else expect(test.store.setReaction.mock.calls[0]?.[0].author.authorId).toBe("user-1");
          await vi.waitFor(() =>
            expect(test.effects.pushShareViewChat).toHaveBeenCalledWith("workspace"),
          );
          expect(test.effects.queueCloudSync).not.toHaveBeenCalled();
        }
      },
    );

    it("keeps a member at View even where the relay names a read-write Room", async () => {
      const test = member("view");
      test.room.now = {
        roomShareId: "room-share",
        fileShareId: "canvas-share",
        ownerWorkspaceId: `share-source:v1:${"a".repeat(64)}`,
        channelWireId: "wire",
        granterUserId: "owner",
        recipientUserId: "user-1",
        access: "read-write",
        grant: { grantId: "room-grant", generation: 1 },
      };
      await expect(test.writeEach.send()).rejects.toThrow();
      expectNothingWritten(test);
    });

    it("refuses a post in General", async () => {
      const test = member("comment");
      test.store.getChannelWireId.mockResolvedValue("channel_wire_general_v1");
      for (const kind of ["send", "start", "react"] as const) {
        await expect(test.writeEach[kind]()).rejects.toThrow(JOINED_REACH);
      }
      expectNothingWritten(test);
    });

    // A file's thread: no channel, and the file it is about.
    function onFile(test: ReturnType<typeof member>, linked = true) {
      test.store.findThreadChannelId.mockResolvedValue(null);
      test.store.getThread.mockResolvedValue({
        thread: {
          id: "thread",
          workspaceId: "workspace",
          title: "Food",
          createdAtMs: 1,
          updatedAtMs: 1,
          ...(linked
            ? { linkedFile: { objectId: "object", pathHint: "plans/day-1.md", linkedAtMs: 1 } }
            : {}),
        },
        channel: null,
        messageCount: 1,
      });
    }

    // The relay lists each folder's and Group's level. A file's thread takes
    // the level at the file's current path, and a Group its own.
    it("takes a file comment's level from the folder the file sits in now", async () => {
      const reach = (plans: "view" | "comment", groups: "view" | "comment" = "comment") => ({
        signature: "r1",
        visibilitySignature: "v1",
        rootLevel: "comment",
        folders: [{ path: "plans", level: plans }],
        groupDefault: groups,
        groups: [],
      });
      const test = member("comment");
      Object.assign(test.row.shareView!, { reach: reach("view") });
      const linkedFile = async () => ({ objectId: "object", pathHint: "plans/day-1.md" });
      await expect(
        test.writes.createFileThread(test.place, { title: "Food", linkedFile }),
      ).rejects.toThrow("Only people who can comment post here.");
      onFile(test);
      await expect(test.writeEach.send()).rejects.toThrow(JOINED_REACH);
      expectNothingWritten(test);
      // The file moved out of plans, so the root's level applies.
      test.currentPathOf.mockResolvedValue("day-1.md");
      await test.writeEach.send();
      expect(test.store.sendMessage).toHaveBeenCalledOnce();

      const group = member("view");
      Object.assign(group.row.shareView!, { reach: reach("comment", "view") });
      await expect(group.writeEach.send()).rejects.toThrow(JOINED_REACH);
      onFile(group);
      await group.writeEach.send();
      expect(group.store.sendMessage).toHaveBeenCalledOnce();
    });

    // The level is read again where the row is written: a file that moved
    // into a View folder, or a Group lowered to View, while the write waited
    // for its attachments takes no comment, though another place still does.
    it.each(["the file moves into a View folder", "the Group is lowered to View"] as const)(
      "checks the level again at the write when %s during it",
      async (change) => {
        const test = member("comment");
        Object.assign(test.row.shareView!, {
          reach: {
            signature: "r1",
            visibilitySignature: "v1",
            rootLevel: "comment",
            folders: [{ path: "archive", level: "view" }],
            groupDefault: "comment",
            groups: [],
          },
        });
        if (change !== "the Group is lowered to View") onFile(test);
        const hold = test.holdAt("attachments");
        const sent = test.writeEach.send();
        await hold.entered.promise;
        if (change === "the file moves into a View folder")
          test.currentPathOf.mockResolvedValue("archive/day-1.md");
        if (change === "the Group is lowered to View") {
          const reach = test.row.shareView!.reach!;
          test.row.shareView = {
            ...test.row.shareView!,
            reach: { ...reach, groups: [{ channelWireId: "wire", level: "view" }] },
          };
        }
        hold.held.resolve();
        await expect(sent).rejects.toThrow(JOINED_REACH);
        expectNothingWritten(test);
      },
    );

    // A Group's rule sets its level for members: a View only Group takes no
    // post, while a Group with no rule still takes the member level.
    it("refuses a post in a Group whose rule is View only, and posts in another", async () => {
      const test = member("comment");
      Object.assign(test.row.shareView!, {
        reach: {
          signature: "r1",
          visibilitySignature: "v1",
          rootLevel: "comment",
          folders: [],
          groupDefault: "comment",
          groups: [{ channelWireId: "wire", level: "view" }],
        },
      });
      for (const kind of ["send", "start", "react", "answer"] as const) {
        await expect(test.writeEach[kind]()).rejects.toThrow(JOINED_REACH);
      }
      expectNothingWritten(test);
      test.store.getChannelWireId.mockResolvedValue("wire-team");
      await test.writeEach.send();
      expect(test.store.sendMessage).toHaveBeenCalledOnce();
    });

    it("refuses a file comment signed out or as another account", async () => {
      for (const credentials of [null, signedIn("user-2")]) {
        const test = member("comment");
        test.setCredentials(credentials);
        const linkedFile = vi.fn(async () => ({ objectId: "object", pathHint: "plans/day-1.md" }));
        await expect(
          test.writes.createFileThread(test.place, { title: "Food", linkedFile }),
        ).rejects.toThrow(
          "This computer is signed in to a different account than the one the owner invited.",
        );
        expect(linkedFile).not.toHaveBeenCalled();
        expectNothingWritten(test);
      }
    });

    it.each(["send", "file"] as const)(
      "refuses %s at View and after the membership ends",
      async (kind) => {
        for (const [test, refusal] of [
          [member("view"), "Only people who can comment post here."],
          [member("comment", { ended: true }), "Your membership ended."],
        ] as const) {
          const write =
            kind === "file"
              ? test.writes.createFileThread(test.place, {
                  title: "Notes",
                  linkedFile: async () => ({ objectId: "o", pathHint: "n.md" }),
                })
              : test.writeEach[kind]();
          await expect(write).rejects.toThrow(refusal);
          expect(test.store.findThreadChannelId).not.toHaveBeenCalled();
          expectNothingWritten(test);
        }
      },
    );
  });

  it.each(["send"] as const)(
    "requires the joined account to %s in a joined channel",
    async (kind) => {
      const test = fixture();
      test.row.sharedChannels = [joined];
      test.setCredentials(null);
      await expect(test.writeEach[kind]()).rejects.toThrow(
        "Sign in to your server to send a message here.",
      );
      expect(test.attachments).not.toHaveBeenCalled();
      expectNothingWritten(test);
      test.setCredentials(signedIn("user-2"));
      await expect(test.writeEach[kind]()).rejects.toThrow(
        "Sign in to the account that joined this.",
      );
      expectNothingWritten(test);
    },
  );

  describe("a change while a write awaits", () => {
    const changes = {
      "sign-out": {
        apply: (test: ReturnType<typeof fixture>) => test.setCredentials(null),
        refusal: "Sign in to your server to send a message here.",
      },
      "account switch": {
        apply: (test: ReturnType<typeof fixture>) => test.setCredentials(signedIn("user-2")),
        refusal: "Sign in to the account that joined this.",
      },
      "read-only downgrade": {
        apply: (test: ReturnType<typeof fixture>) => {
          test.row.sharedChannels = [{ ...joined, access: "read-only" }];
        },
        refusal: "You can only read this.",
      },
    };
    const cases = [
      ["send", "wire", "sign-out"],
      ["answer", "attachments", "account switch"],
      ["toggle", "reactions", "read-only downgrade"],
    ] as const;

    for (const [kind, point, change] of cases) {
      const { apply, refusal } = changes[change];
      it(`refuses ${kind} after a ${change} while it awaits ${point}`, async () => {
        const test = fixture();
        test.row.sharedChannels = [joined];
        const hold = test.holdAt(point);
        const outcome = test.writeEach[kind]().catch((error: unknown) => error);
        await hold.entered.promise;
        apply(test);
        hold.held.resolve();
        expect(await outcome).toMatchObject({ message: refusal });
        expectNothingWritten(test);
      });
    }

    it("enforces the grant when the target's own channel is joined mid-write", async () => {
      const test = fixture();
      test.attachments.mockImplementationOnce(async () => {
        test.row.sharedChannels = [{ ...joined, access: "read-only" }];
        return [];
      });
      await expect(test.writeEach.send()).rejects.toThrow("You can only read this.");
      expectNothingWritten(test);
    });

    it.each(["send"] as const)(
      "refuses %s when the same account's session is replaced during target resolution",
      async (kind) => {
        const test = fixture();
        test.row.sharedChannels = [joined];
        const hold = test.holdAt("wire");
        const outcome = test.writeEach[kind]().catch((error: unknown) => error);
        await hold.entered.promise;
        test.setCredentials(signedIn("user-1"));
        hold.held.resolve();
        expect(await outcome).toMatchObject({ message: "Your server session changed. Try again." });
        expectNothingWritten(test);
      },
    );

    const stamped = (test: ReturnType<typeof fixture>) =>
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "Hi",
        sessionKey: "user-1",
        resolveAttachments: test.attachments,
      });

    it("holds a send pressed under one session and admitted under another session", async () => {
      const test = fixture();
      test.session.key = "user-2";
      const outcome = stamped(test).catch((error: unknown) => error);
      expect(await outcome).toMatchObject({ code: "chat-session-held" });
      expectNothingWritten(test);
    });

    it("holds a send when a session change still open arrives while it awaits attachments", async () => {
      const test = fixture();
      const hold = test.holdAt("attachments");
      const outcome = stamped(test).catch((error: unknown) => error);
      await hold.entered.promise;
      test.session.changing = true;
      hold.held.resolve();
      expect(await outcome).toMatchObject({ code: "chat-session-held" });
      expectNothingWritten(test);
    });
  });

  it("writes a reply and its answer in one hold of dispatch scans, then wakes dispatch", async () => {
    const test = fixture();
    test.effects.scanChatDispatch.mockImplementation(async () => {
      test.events.push("scan");
    });
    const answered = await test.writeEach.answer();
    expect(test.events).toEqual([
      "warm",
      "channel",
      "wire",
      "attachments",
      "hold",
      "write",
      "resolve",
      "release",
      "scan",
    ]);
    expect(test.store.resolveChatDecision).toHaveBeenCalledWith({
      workspaceId: "workspace",
      threadId: "thread",
      messageId: "question",
      resolvedByMessageId: "message",
      chosenOption: "Monday",
    });
    expect(answered).toMatchObject({ message: { id: "message" }, decision: { state: "resolved" } });
  });

  it("refuses an answer's invalid choice after admission and before the reply or its attachments", async () => {
    const test = fixture();
    await expect(
      answerDecision(
        test.writes.host(test.place, { writer: PERSON, resolveAttachments: test.attachments }),
        {
          threadId: "thread",
          body: "Friday",
          resolves: { messageId: "question", chosenOption: "Friday" },
        },
      ),
    ).rejects.toThrow("Pick one of the poll's choices.");
    expect(test.warmCredentials).toHaveBeenCalled();
    expect(test.attachments).not.toHaveBeenCalled();
    expectNothingWritten(test);
  });

  describe("answering with a reply that saved", () => {
    // The reply as the store holds it, written through the module so it
    // carries the key the writer's session gives it.
    async function savedReply(test: ReturnType<typeof fixture>, writer: PersonWriter = PERSON) {
      const reply = await test.writes.sendMessage(test.place, {
        writer,
        threadId: "thread",
        body: "Monday",
        resolveAttachments: async () => [],
      });
      vi.clearAllMocks();
      test.events.length = 0;
      return reply;
    }

    it("marks the question answered with the writer's own reply and posts nothing", async () => {
      const test = fixture();
      const reply = await savedReply(test);
      test.store.getMessage.mockResolvedValue(reply);
      const answered = await test.writeEach.answerWith();
      expect(test.store.getMessage).toHaveBeenCalledWith({
        workspaceId: "workspace",
        messageId: "message",
      });
      expect(test.store.resolveChatDecision).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "question",
        resolvedByMessageId: "message",
        chosenOption: "Monday",
      });
      expect(answered).toMatchObject({
        state: "resolved",
        decision: { messageId: "question", state: "resolved", resolvedByMessageId: "message" },
      });
      expect(test.store.sendMessage).not.toHaveBeenCalled();
      expect(test.store.startChannelThread).not.toHaveBeenCalled();
      // The answer syncs. No new message means nothing to dispatch.
      expect(test.effects.queueCloudSync).toHaveBeenCalledWith("workspace");
      expect(test.effects.scanChatDispatch).not.toHaveBeenCalled();
      expect(test.effects.notifyRenderer).toHaveBeenCalledExactlyOnceWith("workspace");
    });

    it("refuses the writer's agent's reply, which has the agent's key", async () => {
      const test = fixture();
      const reply = await savedReply(test, AGENT);
      test.store.getMessage.mockResolvedValue(reply);
      await expect(test.writeEach.answerWith()).rejects.toThrow(
        "Only your own reply in this thread can answer its question.",
      );
      expectNothingWritten(test);
    });

    it("refuses a reply written under the session this one replaced", async () => {
      const test = fixture();
      const reply = await savedReply(test);
      test.setCredentials(signedIn("user-2"));
      test.store.getMessage.mockResolvedValue(reply);
      await expect(test.writeEach.answerWith()).rejects.toThrow(
        "Only your own reply in this thread can answer its question.",
      );
      expectNothingWritten(test);
    });
  });

  const groupGrant = (
    paths: string[],
    fileScope: "served" | "not-served" = "served",
    channelWireId = "wire",
  ): ListedGrant => ({
    granterUserId: "user-1",
    granterEmail: null,
    subjectName: null,
    sharerName: null,
    shareId: "share-trip",
    grantId: "grant-trip",
    generation: 1,
    status: "active",
    recipientUserId: "user-2",
    recipientEmail: null,
    selector: { kind: "group", channelWireId, paths, versionId: null },
    access: "read-write",
    fileScope,
  });
  const sharedRow = (test: ReturnType<typeof fixture>, grants: ListedGrant[]) => {
    test.row.shareRoster = {
      grants,
      links: [],
      formerGrants: [],
      endedGrants: [],
      version: 1,
      listedAtMs: 1,
    };
  };
  const roomFolder = "canvas-311cc01e-efad-4dd1-8f21-78ed4ec9492f";
  // Puts the fixture's Group and its thread in a canvas Room.
  const inRoom = (test: ReturnType<typeof fixture>) => {
    test.channel.type = "chat";
    test.channel.folderPath = roomFolder;
    test.store.getThread.mockImplementation(async (input) => ({
      thread: {
        id: input.threadId,
        workspaceId: input.workspaceId,
        title: "",
        createdAtMs: 1,
        updatedAtMs: 1,
        lane: "chat",
      },
      channel: test.channel,
      messageCount: 1,
    }));
  };

  it("wakes mentioned agents in a synced Group without allowing a room agent selection", async () => {
    const test = fixture();
    test.channel.type = "chat";
    const post = (targetAgentId?: string) =>
      test.writes.startThread(test.place, {
        writer: { via: "renderer", targetAgentId },
        channelId: "channel",
        lane: "chat",
        body: "Hello @codex",
        resolveAttachments: test.attachments,
      });
    await post();
    expect(test.store.startChannelThread.mock.calls[0]?.[0].wakeAgentIds).toEqual(["codex"]);
    sharedRow(test, []);
    await expect(post("codex")).rejects.toThrow("room");
    expect(test.store.startChannelThread).toHaveBeenCalledOnce();
  });

  it("routes a plain room message once, deduplicating mentions", async () => {
    const test = fixture();
    sharedRow(test, []);
    test.channel.type = "chat";
    test.channel.folderPath = roomFolder;
    const remember = vi.fn(async () => {});
    for (const body of ["Hello", "Hello @codex"]) {
      await test.writes.startThread(test.place, {
        writer: { via: "renderer", targetAgentId: "codex", modelTool: "codex" },
        channelId: "channel",
        lane: "chat",
        body,
        resolveAttachments: test.attachments,
        rememberAgentModel: remember,
      });
      expect(test.store.startChannelThread.mock.calls.at(-1)?.[0].wakeAgentIds).toEqual(["codex"]);
    }
    expect(remember.mock.calls).toEqual([["codex"], ["codex"]]);
  });

  it("checks the room, the current agent and its tool before dispatch", async () => {
    const test = fixture();
    sharedRow(test, []);
    const ask = (targetAgentId: string, modelTool?: "claude") =>
      test.writes.startThread(test.place, {
        writer: { via: "renderer", targetAgentId, modelTool },
        channelId: "channel",
        lane: "chat",
        body: "Hello",
        resolveAttachments: test.attachments,
      });
    test.channel.folderPath = roomFolder;
    await expect(ask("codex")).rejects.toThrow("room");
    test.channel.type = "chat";
    await expect(ask("default")).rejects.toThrow("enabled");
    await expect(ask("codex", "claude")).rejects.toThrow("tool");
    sharedRow(test, [groupGrant(["Trip"])]);
    await expect(ask("codex")).rejects.toThrow("canvas is shared");
    expect(test.store.startChannelThread).not.toHaveBeenCalled();
  });

  it("answers open polls once for their local agent only while the Room is private", async () => {
    const test = fixture();
    inRoom(test);
    sharedRow(test, []);
    const host = test.writes.host(test.place, {
      writer: PERSON,
      resolveAttachments: test.attachments,
    });
    const polls = ["one", "two"].map((messageId) => ({
      workspaceId: "workspace",
      threadId: "thread",
      messageId,
      state: "open" as const,
      atMs: 1,
      options: ["@Nova", "Tuesday"],
    }));
    test.store.listThreadDecisions.mockResolvedValue(polls);
    const question: ChatMessage = {
      workspaceId: "workspace",
      threadId: "thread",
      id: "one",
      body: "Which day?",
      author: { kind: "agent", displayName: "Codex" },
      authorAgentId: "codex",
      authorActorKey: "local",
      createdAtMs: 1,
      attachments: [],
    };
    test.store.getMessage.mockImplementation(async ({ messageId }) => ({
      ...question,
      id: messageId,
    }));
    const answer = () =>
      answerDecisions(host, {
        threadId: "thread",
        body: "@Nova",
        resolves: [{ messageId: "one", chosenOption: "@Nova" }, { messageId: "two" }],
      });
    await answer();
    sharedRow(test, [groupGrant([roomFolder])]);
    await answer();
    delete test.row.shareRoster;
    await answer();
    sharedRow(test, []);
    delete question.authorActorKey;
    await answer();
    question.authorActorKey = "local";
    test.store.getMessage.mockRejectedValueOnce(Error("gone")).mockRejectedValueOnce(Error("gone"));
    await answer();
    test.store.listThreadDecisions.mockResolvedValue(
      polls.map((poll) => ({ ...poll, state: "resolved" })),
    );
    await answer();
    expect(test.store.sendMessage.mock.calls.map(([input]) => input.wakeAgentIds)).toEqual([
      ["codex"],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("posts without waking any agent in a Room that anyone else may read", async () => {
    const test = fixture();
    inRoom(test);
    const wakes = () => [
      ...test.store.startChannelThread.mock.calls.map(([input]) => input.wakeAgentIds),
      ...test.store.sendMessage.mock.calls.map(([input]) => input.wakeAgentIds),
    ];
    const post = async () => {
      await test.writes.startThread(test.place, {
        writer: PERSON,
        channelId: "channel",
        lane: "chat",
        body: "Hello @codex",
        resolveAttachments: test.attachments,
      });
      await test.writes.sendMessage(test.place, {
        writer: { via: "app", name: "stock", agentId: "codex" },
        threadId: "thread",
        body: "Restock",
        resolveAttachments: async () => [],
      });
    };
    sharedRow(test, [groupGrant([roomFolder])]);
    await post();
    // A synced home that hasn't listed who reads the Room can't tell.
    delete test.row.shareRoster;
    await post();
    expect(wakes()).toEqual([undefined, undefined, undefined, undefined]);
    sharedRow(test, []);
    await post();
    expect(wakes()).toEqual([undefined, undefined, ["codex"], undefined, undefined, ["codex"]]);
  });

  it("waits for the home's share listing before deciding a Room post wakes its agent", async () => {
    const test = fixture();
    inRoom(test);
    sharedRow(test, []);
    const listed = test.rooms.home;
    // A listing is under way, so what the home last listed no longer holds.
    test.rooms.home = (row) => {
      const home = listed(row)!;
      return { ...home, roster: { ...home.roster!, freshness: "stale" } };
    };
    test.rooms.list = async () => {
      test.rooms.home = listed;
    };
    await test.writes.sendMessage(test.place, {
      writer: PERSON,
      threadId: "thread",
      body: "Hello @codex",
      resolveAttachments: test.attachments,
    });
    expect(test.store.sendMessage.mock.calls.map(([input]) => input.wakeAgentIds)).toEqual([
      ["codex"],
    ]);
  });

  // The home's own roster, as main gives it to chat writes. The relay answers
  // the first listing, and `list` answers the rest.
  const realRoster = (test: ReturnType<typeof fixture>, list: () => Promise<RosterAnswer>) => {
    let listings = 0;
    const rosters = createShareRosters({
      findWorkspace: () =>
        ({
          workspaceId: "workspace",
          rootPath: "/work",
          kind: "personal",
          mode: "local-first",
          ...test.row,
        }) as RegistryEntry,
      saveRoster: (_id, listing, pulledAfter, listedAtMs) => {
        test.row.shareRoster = {
          ...listing,
          version: 1,
          listedAtMs,
          ...(pulledAfter ? { pulledAfter: true } : {}),
        };
      },
      markRosterPulled: () => {
        test.row.shareRoster = { ...test.row.shareRoster!, pulledAfter: true };
      },
      listRoster: async () =>
        ++listings === 1
          ? {
              kind: "answered",
              listing: { grants: [], links: [], formerGrants: [], endedGrants: [] },
            }
          : list(),
      localUserId: async () => null,
      localPersonId: async () => null,
      syncHistory: async () => {
        throw new Error("The folder's sync record can't be read.");
      },
      logError: () => {},
    });
    test.rooms.home = (row) => row && { ...row, roster: rosters.observation("workspace") };
    test.rooms.list = (workspaceId, signal) => rosters.forRoom(workspaceId, signal);
    return rosters;
  };
  const wakesOf = (test: ReturnType<typeof fixture>) =>
    test.store.sendMessage.mock.calls.map(([input]) => input.wakeAgentIds);

  it("posts without asking the agent once a Room's sharing can't be checked in 15 s, saying why", async () => {
    vi.useFakeTimers();
    try {
      const test = fixture();
      inRoom(test);
      const rosters = realRoster(test, () => new Promise(() => {}));
      await rosters.requestRefresh("workspace");
      // A pull that may bring a share is still running, and the relay doesn't answer.
      const ended = rosters.pullStarting("workspace");
      const saved = vi.fn();
      let settled = false;
      void test.writes
        .sendMessage(test.place, {
          writer: PERSON,
          threadId: "thread",
          body: "Hello @codex",
          resolveAttachments: test.attachments,
          onSaved: saved,
        })
        .finally(() => {
          settled = true;
        });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(wakesOf(test)).toEqual([undefined]);
      expect(saved).toHaveBeenCalledWith(
        expect.objectContaining({
          notice:
            "Your agent wasn't asked, because dohc couldn't check whether this Room is shared. Ask again in a moment.",
        }),
      );
      // Nor does a post that names its agent ask it.
      const named = test.writes.sendMessage(test.place, {
        writer: { via: "renderer", targetAgentId: "codex" },
        threadId: "thread",
        body: "Take stock",
        resolveAttachments: test.attachments,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await named;
      expect(wakesOf(test)).toEqual([undefined, undefined]);
      ended();
    } finally {
      vi.useRealTimers();
    }
  });

  it("posts without asking the agent when the Room's share listing can't tell, saying why", async () => {
    const test = fixture();
    inRoom(test);
    // Each listing runs during a pull, so none can say who reads the Room.
    const rosters = realRoster(test, async () => {
      rosters.pullStarting("workspace")();
      return {
        kind: "answered",
        listing: { grants: [], links: [], formerGrants: [], endedGrants: [] },
      };
    });
    await rosters.requestRefresh("workspace");
    rosters.pullStarting("workspace")();
    const saved = vi.fn();
    await test.writes.sendMessage(test.place, {
      writer: PERSON,
      threadId: "thread",
      body: "Hello @codex",
      resolveAttachments: test.attachments,
      onSaved: saved,
    });
    expect(wakesOf(test)).toEqual([undefined]);
    expect(saved).toHaveBeenCalledWith(
      expect.objectContaining({ notice: expect.stringContaining("Your agent wasn't asked") }),
    );
  });

  it("ends a Room post's share check at once when the send is stopped", async () => {
    vi.useFakeTimers();
    try {
      const test = fixture();
      inRoom(test);
      const rosters = realRoster(test, () => new Promise(() => {}));
      await rosters.requestRefresh("workspace");
      rosters.pullStarting("workspace")();
      const stop = new AbortController();
      let outcome = "";
      void test.writes
        .sendMessage(test.place, {
          writer: PERSON,
          threadId: "thread",
          body: "Hello @codex",
          resolveAttachments: test.attachments,
          signal: stop.signal,
        })
        .then(
          () => (outcome = "sent"),
          () => (outcome = "stopped"),
        );
      await vi.advanceTimersByTimeAsync(1_000);
      stop.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toBe("stopped");
      expect(test.store.sendMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists a home's shares at most every 15 s for agent writes its listing can't let into a Room", async () => {
    vi.useFakeTimers();
    try {
      const test = fixture();
      inRoom(test);
      const list = vi.fn(async (): Promise<RosterAnswer> => ({
        kind: "answered",
        listing: { grants: null, problem: { kind: "unusable-listing" } },
      }));
      const rosters = realRoster(test, list);
      await rosters.requestRefresh("workspace");
      rosters.pullStarting("workspace")();
      const reply = () =>
        test.writes.sendMessage(test.place, {
          writer: AGENT,
          threadId: "thread",
          body: "Done",
          resolveAttachments: test.attachments,
        });
      for (let write = 0; write < 150; write++) {
        await expect(reply()).rejects.toThrow("dohc couldn't check");
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(list).toHaveBeenCalledOnce();
      expectNothingWritten(test);
      // The server answers again, and the first write 15 s on lists and posts.
      list.mockImplementation(async () => ({
        kind: "answered",
        listing: { grants: [], links: [], formerGrants: [], endedGrants: [] },
      }));
      await expect(reply()).resolves.toBeDefined();
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wakes a Room's agent in a home that doesn't sync, even when its folder's sync record can't be read", async () => {
    const test = fixture();
    inRoom(test);
    delete test.row.remote;
    realRoster(test, async () => {
      throw new Error("A home that doesn't sync lists no shares.");
    });
    await test.writes.sendMessage(test.place, {
      writer: PERSON,
      threadId: "thread",
      body: "Hello @codex",
      resolveAttachments: test.attachments,
    });
    expect(wakesOf(test)).toEqual([["codex"]]);
  });

  it("refuses a Room post that would wake an agent once the Room is shared, and wakes none on retry", async () => {
    const test = fixture();
    inRoom(test);
    sharedRow(test, []);
    // The canvas is shared after the post is prepared and before it's written.
    let reads = 0;
    test.rooms.home = (row) => {
      reads += 1;
      if (reads === 2) sharedRow(test, [groupGrant([roomFolder])]);
      return testRoomHome(row);
    };
    const send = () =>
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "Hello @codex",
        resolveAttachments: test.attachments,
      });
    await expect(send()).rejects.toThrow("canvas is shared");
    expect(test.store.sendMessage).not.toHaveBeenCalled();
    await send();
    expect(test.store.sendMessage.mock.calls.map(([input]) => input.wakeAgentIds)).toEqual([
      undefined,
    ]);
  });

  const SHARE_REFUSAL =
    "This Group's share doesn't include Budget/plan.md. Remove the link or share the file first.";

  it("refuses a file link the Group's share does not cover, and posts a covered one", async () => {
    const test = fixture();
    sharedRow(test, [groupGrant(["Trip"])]);
    await expect(
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "See @[Budget/plan.md]",
        resolveAttachments: test.attachments,
      }),
    ).rejects.toThrow(SHARE_REFUSAL);
    await expect(
      test.writes.startThread(test.place, {
        writer: AGENT,
        channelId: "channel",
        title: "Plan @[Budget/plan.md]",
        body: "Hi",
        resolveAttachments: test.attachments,
      }),
    ).rejects.toThrow(SHARE_REFUSAL);
    await expect(
      answerDecision(
        test.writes.host(test.place, { writer: PERSON, resolveAttachments: test.attachments }),
        {
          threadId: "thread",
          body: "Monday @[Budget/plan.md]",
          resolves: { messageId: "question", chosenOption: "Monday" },
        },
      ),
    ).rejects.toThrow(SHARE_REFUSAL);
    expectNothingWritten(test);
    expect(test.attachments).not.toHaveBeenCalled();
    await expect(
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "See @[Trip/plan.md] and `@[Budget/plan.md]`",
        resolveAttachments: test.attachments,
      }),
    ).resolves.toMatchObject({ body: "See @[Trip/plan.md] and `@[Budget/plan.md]`" });
  });

  it("refuses a file link outside a joined Group's folder, and posts one inside it", async () => {
    const test = fixture();
    test.row.sharedChannels = [joined];
    await expect(
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "See @[Budget/plan.md]",
        resolveAttachments: test.attachments,
      }),
    ).rejects.toThrow(SHARE_REFUSAL);
    expectNothingWritten(test);
    await expect(
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "See @[Trip/plan.md]",
        resolveAttachments: test.attachments,
      }),
    ).resolves.toMatchObject({ body: "See @[Trip/plan.md]" });
  });

  it("refuses a file chat when its workspace becomes a shared view while the file resolves", async () => {
    const test = fixture();
    await expect(
      test.writes.createFileThread(test.place, {
        title: "Notes",
        linkedFile: async () => {
          test.row.shareView = {
            shareId: "share",
            granterEmail: null,
            genericChatWritable: true,
            grantedSelector: { paths: ["notes"], versionId: null, access: "edit" },
          };
          return { objectId: "object", pathHint: "notes.md" };
        },
      }),
    ).rejects.toThrow("Chats are read-only in this shared view.");
    expectNothingWritten(test);
  });
});

describe("ActorKey local admission", () => {
  it("counts as an agent's own a message it wrote before this computer signed in, or under this account, and no other", async () => {
    const test = fixture();
    const key = (credentials: CloudCredentials | null) =>
      deriveChatActorKey({
        credentials,
        installationId: "local-id",
        workspaceId: "workspace",
        writer: { via: "cli", actor: "agent", agentId: "terminal" },
        displayName: "",
      });
    const wrote = (authorActorKey: string | null) =>
      test.writes.agentWrote(
        "workspace",
        { authorAgentId: "terminal", authorActorKey: authorActorKey ?? undefined },
        "terminal",
      );
    expect(await wrote(key(null))).toBe(true);
    expect(await wrote(key(signedIn("user-1")))).toBe(true);
    expect(await wrote(key(signedIn("user-2")))).toBe(false);
  });

  it("keeps signed-out rows separate after sign-in and account replacement", async () => {
    const test = fixture();
    test.setCredentials(null);
    const offline = await test.writeEach.send();
    test.setCredentials(signedIn("user-1"));
    const online = await test.writeEach.send();
    test.setCredentials(signedIn("user-2"));
    const switched = await test.writeEach.send();
    expect(parseActorKey(offline.authorActorKey!)).toEqual({
      kind: "installation",
      installationId: "local-id",
    });
    expect(parseActorKey(online.authorActorKey!)).toEqual({
      kind: "account",
      issuer: "https://cloud.test",
      userId: "user-1",
    });
    expect(parseActorKey(switched.authorActorKey!)).toEqual({
      kind: "account",
      issuer: "https://cloud.test",
      userId: "user-2",
    });
  });

  it("refuses a session replaced while admission work awaits", async () => {
    const test = fixture();
    const hold = test.holdAt("attachments");
    const pending = test.writeEach.send();
    await hold.entered.promise;
    test.setCredentials(signedIn("user-2"));
    hold.held.resolve();
    await expect(pending).rejects.toThrow("session changed");
    expectNothingWritten(test);
  });
});
