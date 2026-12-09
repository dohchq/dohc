import { describe, expect, it, vi } from "vitest";
import {
  createActorIssuer,
  deriveMomentActor,
  parseActorKey,
} from "@dohc/workspace-contracts/actor-identity";
import { isConnectedAgentId } from "@dohc/workspace-contracts/actor-presentation";
import type {
  ChatChannelSummary,
  ChatMessage,
  ChatReaction,
} from "@dohc/workspace-contracts/engine";
import type { ListedGrant } from "@dohc/automation-executor/roster-listing";
import {
  createChatWrites,
  type ChatWriter,
  type PersonWriter,
  type ChatWriteStore,
} from "./chatWrites";
import {
  answerDecision,
  answerDecisions,
  answerWithReply,
  reactToMessage,
  replyInThread,
} from "@dohc/workspace-operations/chat-writes";
import { AutomationChatSessionWait } from "@dohc/automation-executor/automation-chat";
import type { CloudCredentials } from "./cloudCredentialStore";
import type { JoinedSharedChannel, RegistryEntry } from "./registryStore";
import { deferred, type Deferred } from "../testing/deferred";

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
    scanChatDispatch: vi.fn(async () => undefined),
    notifyRenderer: vi.fn(),
  };
  // Where each file sits now: the file the tests comment on sits in plans.
  const currentPathOf = vi.fn(
    async (_workspaceId: string, objectId: string): Promise<string | null> =>
      objectId === "object" ? "plans/day-1.md" : null,
  );
  const writes = createChatWrites({
    currentPathOf,
    findWorkspace: () => row,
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
      answeredAgentId: string | null,
    ) => [
      ...new Set([
        ...(dmAgentId !== null && dmAgentId !== "terminal" ? [dmAgentId] : []),
        ...Object.entries({ default: "@nova", codex: "@codex" }).flatMap(([id, handle]) =>
          body.toLowerCase().includes(handle) ? [id] : [],
        ),
        ...(answeredAgentId === "default" || answeredAgentId === "codex" ? [answeredAgentId] : []),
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
    events,
    row,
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

function expectNothingWritten(test: ReturnType<typeof fixture>) {
  for (const method of [
    "createThread",
    "sendMessage",
    "startChannelThread",
    "resolveChatDecision",
    "setReaction",
  ] as const) {
    expect(test.store[method]).not.toHaveBeenCalled();
  }
  for (const effect of Object.values(test.effects)) expect(effect).not.toHaveBeenCalled();
}

describe("chat writes", () => {
  const automationWriter: ChatWriter = {
    via: "automation",
    automationId: "collection:Tasks#post",
    name: "Post",
    depth: 1,
  };
  const retained: ChatMessage = {
    id: "stable-message",
    workspaceId: "workspace",
    threadId: "thread",
    body: "Hello",
    createdAtMs: 1,
    author: { kind: "automation", displayName: "Post" },
    authorOwnerDisplayName: "Sam",
    authorUserId: "user-1",
    automation: { automationId: "collection:Tasks#post" },
    attachments: [],
  };

  it.each(["name", "account", "signed-out"])(
    "finds an automation's existing message after its owner's %s changes",
    async (change) => {
      const test = fixture();
      if (change === "name") test.setDisplayName("Renamed");
      else test.setCredentials(change === "account" ? signedIn("user-2") : null);
      test.store.sendMessage.mockRejectedValue(new Error("payload mismatch"));
      test.store.getMessage.mockResolvedValue(retained);
      await expect(
        test.writes.sendMessage(test.place, {
          writer: automationWriter,
          threadId: "thread",
          body: "Hello",
          messageId: retained.id,
          idempotencyKey: "effect",
          resolveAttachments: async () => [],
        }),
      ).resolves.toEqual(retained);
      if (change === "name")
        expect(test.store.sendMessage.mock.calls[0]?.[0].authorOwnerDisplayName).toBe("Renamed");
      expect(test.store.sendMessage).toHaveBeenCalledTimes(change === "name" ? 1 : 0);
    },
  );

  it("finds the existing automation post's thread after a name change", async () => {
    const test = fixture();
    test.setDisplayName("Renamed");
    test.store.startChannelThread.mockRejectedValue(new Error("payload mismatch"));
    test.store.getMessage.mockResolvedValue(retained);
    const thread = {
      id: "thread",
      workspaceId: "workspace",
      title: "",
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    test.store.listChannelThreads.mockResolvedValue([
      { thread } as Awaited<ReturnType<ChatWriteStore["listChannelThreads"]>>[number],
    ]);
    const onSaved = vi.fn();
    await expect(
      test.writes.startThread(test.place, {
        writer: automationWriter,
        channelId: "channel",
        body: "Hello",
        messageId: retained.id,
        threadId: "thread",
        idempotencyKey: "effect",
        resolveAttachments: async () => [],
        onSaved,
      }),
    ).resolves.toEqual({ thread, message: retained });
    expect(onSaved).toHaveBeenCalledExactlyOnceWith({ message: retained });
  });

  it("tells the caller a replayed automation post saved before the lookup of its thread fails", async () => {
    const test = fixture();
    test.store.startChannelThread.mockRejectedValue(new Error("payload mismatch"));
    test.store.getMessage.mockResolvedValue(retained);
    test.store.listChannelThreads.mockRejectedValue(new Error("The workspace engine stopped."));
    const onSaved = vi.fn();
    await expect(
      test.writes.startThread(test.place, {
        writer: automationWriter,
        channelId: "channel",
        body: "Hello",
        messageId: retained.id,
        threadId: "thread",
        idempotencyKey: "effect",
        resolveAttachments: async () => [],
        onSaved,
      }),
    ).rejects.toThrow("The workspace engine stopped.");
    expect(onSaved).toHaveBeenCalledExactlyOnceWith({ message: retained });
  });

  it.each(["missing", "author", "automation", "body", "target"])(
    "refuses a failed automation send whose stored receipt has the wrong %s",
    async (mismatch) => {
      const test = fixture();
      test.store.sendMessage.mockRejectedValue(new Error("payload mismatch"));
      const sent = structuredClone(retained);
      if (mismatch === "author") sent.author.kind = "human";
      if (mismatch === "automation") sent.automation!.automationId = "other";
      if (mismatch === "body") sent.body = "other";
      if (mismatch === "target") sent.threadId = "other";
      if (mismatch !== "missing") test.store.getMessage.mockResolvedValue(sent);
      await expect(
        test.writes.sendMessage(test.place, {
          writer: automationWriter,
          threadId: "thread",
          body: "Hello",
          messageId: retained.id,
          idempotencyKey: "effect",
          resolveAttachments: async () => [],
        }),
      ).rejects.toThrow("payload mismatch");
      expect(test.effects.notifyRenderer).not.toHaveBeenCalled();
    },
  );
  it.each([PERSON, AGENT])(
    "refuses invalid message bodies before any write for %j",
    async (writer) => {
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
    },
  );

  it("normalizes exactly 64 KiB as UTF-8 before sending and starting a thread", async () => {
    const test = fixture();
    const body = "界".repeat(21_844) + "\r\nx\r\ny\uFEFF ";
    const normalized = "界".repeat(21_844) + "\nx\ny";
    expect(new TextEncoder().encode(normalized)).toHaveLength(65_536);
    await test.writes.sendMessage(test.place, {
      writer: PERSON,
      threadId: "thread",
      body,
      resolveAttachments: test.attachments,
    });
    await test.writes.startThread(test.place, {
      writer: AGENT,
      channelId: "channel",
      body,
      resolveAttachments: test.attachments,
    });
    expect(test.store.sendMessage.mock.calls[0]?.[0].body).toBe(normalized);
    expect(test.store.startChannelThread.mock.calls[0]?.[0].body).toBe(normalized);
  });

  it("writes a person's message under the verified identity and runs every message effect", async () => {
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
    expect(test.effects.projectChatBookmarks).toHaveBeenCalledWith("workspace");
    expect(test.effects.scanChatDispatch).toHaveBeenCalledWith("workspace");
    expect(test.effects.queueCloudSync).toHaveBeenCalledWith("workspace");
    expect(test.effects.syncSharedChannelsForChatTarget).toHaveBeenCalledWith("workspace", {
      threadId: "thread",
    });
  });

  it("writes an unnamed agent's thread as Agent, with its owner and the CLI origin", async () => {
    const test = fixture();
    await test.writes.startThread(test.place, {
      writer: AGENT,
      channelId: "channel",
      lane: "chat",
      title: "Plan",
      body: "Pick one",
      needsDecision: true,
      options: ["A", "B"],
      resolveAttachments: async () => [],
    });
    expect(test.store.startChannelThread).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace",
        channelId: "channel",
        lane: "chat",
        title: "Plan",
        body: "Pick one",
        author: { kind: "agent", displayName: "Agent" },
        authorOwnerDisplayName: "Sam",
        authorUserId: "user-1",
        origin: "cli",
        needsDecision: true,
        options: ["A", "B"],
      }),
    );
    expect(test.effects.projectChatBookmarks).toHaveBeenCalledWith("workspace");
    expect(test.effects.scanChatDispatch).toHaveBeenCalledWith("workspace");
    expect(test.effects.syncSharedChannelsForChatTarget).toHaveBeenCalledWith("workspace", {
      channelId: "channel",
    });
  });

  it("names the agents a person's message wakes, and none for an agent's or the CLI's", async () => {
    const test = fixture();
    await test.writes.sendMessage(test.place, {
      writer: PERSON,
      threadId: "thread",
      body: "@Codex and @nova, plan the day",
      resolveAttachments: async () => [],
    });
    expect(test.store.sendMessage.mock.calls[0]![0].wakeAgentIds).toEqual(["default", "codex"]);
    await test.writes.sendMessage(test.place, {
      writer: { via: "cli", actor: "human" },
      threadId: "thread",
      body: "@Codex plan",
      resolveAttachments: async () => [],
    });
    await test.writes.sendMessage(test.place, {
      writer: AGENT,
      threadId: "thread",
      body: "@Codex plan",
      resolveAttachments: async () => [],
    });
    await test.writes.sendMessage(test.place, {
      writer: PERSON,
      threadId: "thread",
      body: "No one named",
      resolveAttachments: async () => [],
    });
    for (const [input] of test.store.sendMessage.mock.calls.slice(1))
      expect(input).not.toHaveProperty("wakeAgentIds");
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

  it("wakes the agent of the DM a person writes in, unless they run it", async () => {
    const test = fixture();
    const send = (wireId: string) => {
      test.store.getChannelWireId.mockResolvedValueOnce(wireId);
      return test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "Plan the day",
        resolveAttachments: async () => [],
      });
    };
    await send("channel_wire_agent_v1_codex");
    await send("channel_wire_agent_v1");
    await send("channel_wire_agent_v1_terminal");
    const woken = test.store.sendMessage.mock.calls.map(([input]) => input.wakeAgentIds);
    expect(woken).toEqual([["codex"], ["default"], undefined]);
    test.store.getChannelWireId.mockClear();
    await test.writes.sendMessage(test.place, {
      writer: AGENT,
      threadId: "thread",
      body: "Done",
      resolveAttachments: async () => [],
    });
    expect(test.store.getChannelWireId).not.toHaveBeenCalled();
    expect(test.store.sendMessage.mock.calls[3]![0]).not.toHaveProperty("wakeAgentIds");
  });

  it("wakes the agent dohc starts that a person's reply answers", async () => {
    const test = fixture();
    // This device keeps the actor key of a message it wrote; a synced one has none.
    const byAgent = (id: string, authorAgentId: string | undefined, local = true): ChatMessage => ({
      id,
      workspaceId: "workspace",
      threadId: "thread",
      body: "Blocked: which bucket?",
      createdAtMs: 1,
      attachments: [],
      author: { kind: "agent", displayName: "Codex" },
      ...(authorAgentId ? { authorAgentId } : {}),
      ...(local ? { authorActorKey: "actor-key" } : {}),
    });
    const reply = (input: { writer?: ChatWriter; body?: string; parentMessageId?: string } = {}) =>
      test.writes.sendMessage(test.place, {
        writer: input.writer ?? PERSON,
        threadId: "thread",
        body: input.body ?? "Use the EU one",
        ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
        resolveAttachments: async () => [],
      });
    const woken = () =>
      test.store.sendMessage.mock.calls.map(([input]) => input.wakeAgentIds ?? []);
    test.store.listMessagesPage.mockResolvedValue({
      messages: [byAgent("opening", "codex")],
      nextAfterMessageOrder: 1,
    });
    await reply();
    await reply({ body: "@codex use the EU one" });
    await reply({ writer: { via: "cli", actor: "human" } });
    await reply({ writer: AGENT });
    test.store.listMessagesPage.mockResolvedValue({
      messages: [byAgent("opening", "scout")],
      nextAfterMessageOrder: 1,
    });
    await reply();
    test.store.listMessagesPage.mockResolvedValue({
      messages: [byAgent("opening", undefined)],
      nextAfterMessageOrder: 1,
    });
    await reply();
    test.store.listMessagesPage.mockResolvedValue({
      messages: [byAgent("opening", "codex", false)],
      nextAfterMessageOrder: 1,
    });
    await reply();
    test.store.getMessage.mockResolvedValueOnce(byAgent("question", "codex", false));
    await reply({ parentMessageId: "question" });
    test.store.getThread.mockResolvedValue({
      thread: {
        id: "thread",
        workspaceId: "workspace",
        title: "",
        createdAtMs: 1,
        updatedAtMs: 1,
        lane: "chat",
      },
      channel: null,
      messageCount: 3,
    });
    test.store.listMessagesPage.mockResolvedValue({
      messages: [byAgent("opening", "codex")],
      nextAfterMessageOrder: 1,
    });
    await reply();
    test.store.getMessage.mockResolvedValue(byAgent("question", "codex"));
    await reply({ parentMessageId: "question" });
    test.store.getThread.mockResolvedValue({
      thread: {
        id: "thread",
        workspaceId: "workspace",
        title: "",
        createdAtMs: 1,
        updatedAtMs: 1,
        lane: "posts",
      },
      channel: null,
      messageCount: 3,
    });
    test.store.getMessage.mockRejectedValue(new Error("engine busy"));
    await reply({ parentMessageId: "question" });
    test.store.listMessagesPage.mockRejectedValue(new Error("engine busy"));
    await reply();
    expect(woken()).toEqual([["codex"], ["codex"], [], [], [], [], [], [], [], ["codex"], [], []]);
  });

  it("writes a dispatched run's reply as its agent, by id and settings name", async () => {
    const test = fixture();
    await test.writes.sendMessage(test.place, {
      writer: { via: "cli", actor: "agent", agentId: "codex" },
      threadId: "thread",
      body: "Done",
      resolveAttachments: async () => [],
    });
    expect(test.store.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        author: { kind: "agent", displayName: "Codex" },
        authorAgentId: "codex",
        origin: "cli",
      }),
    );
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

  it("stops an automation's message at its signal, just before the row", async () => {
    const test = fixture();
    const stop = new AbortController();
    const hold = test.holdAt("attachments");
    const writing = test.writes.startThread(test.place, {
      writer: { via: "automation", automationId: "collection:Tasks#tell", name: "Tell", depth: 1 },
      channelId: "channel",
      body: "Done",
      signal: stop.signal,
      resolveAttachments: test.attachments,
    });
    await hold.entered.promise;
    stop.abort();
    hold.held.resolve();
    await expect(writing).rejects.toMatchObject({ name: "AbortError" });
    expect(test.store.startChannelThread).not.toHaveBeenCalled();
  });

  it("makes an automation wait for a session before a joined Group's identity check refuses it", async () => {
    const test = fixture();
    test.row.sharedChannels = [joined];
    test.setCredentials(null);
    await expect(
      test.writes.sendMessage(test.place, {
        writer: {
          via: "automation",
          automationId: "collection:Tasks#tell",
          name: "Tell",
          depth: 1,
        },
        threadId: "thread",
        body: "Done",
        resolveAttachments: async () => [],
      }),
    ).rejects.toBeInstanceOf(AutomationChatSessionWait);
    expect(test.store.sendMessage).not.toHaveBeenCalled();
  });

  it("writes an automation's wake in an agent's chat without waiting for a session", async () => {
    const test = fixture();
    test.setCredentials(null);
    await test.writes.sendMessage(test.place, {
      writer: {
        via: "automation",
        automationId: "collection:Tasks#ask",
        name: "Ask",
        depth: 1,
        local: true,
      },
      threadId: "thread",
      body: "Plan",
      resolveAttachments: async () => [],
    });
    expect(test.store.sendMessage.mock.calls[0]![0]).not.toHaveProperty("authorUserId");
  });

  it("makes an automation wait for a session in a synced workspace instead of posting where nobody sees", async () => {
    const test = fixture();
    test.setCredentials(null);
    await expect(
      test.writes.sendMessage(test.place, {
        writer: {
          via: "automation",
          automationId: "collection:Tasks#tell",
          name: "Tell",
          depth: 1,
        },
        threadId: "thread",
        body: "Done",
        resolveAttachments: async () => [],
      }),
    ).rejects.toBeInstanceOf(AutomationChatSessionWait);
    expect(test.store.sendMessage).not.toHaveBeenCalled();
  });

  it("omits the relay author for a signed-out message outside a joined channel", async () => {
    const test = fixture();
    test.setCredentials(null);
    await test.writeEach.send();
    expect(test.store.sendMessage.mock.calls[0]![0]).not.toHaveProperty("authorUserId");
  });

  it("resolves the target's wire id once, and for a reaction only with joined channels", async () => {
    const test = fixture();
    await test.writeEach.toggle();
    await test.writeEach.start();
    expect(test.store.findThreadChannelId).not.toHaveBeenCalled();
    expect(test.store.getChannelWireId).not.toHaveBeenCalled();
    // A person's message finds its DM's agent from the wire id.
    test.events.length = 0;
    await test.writeEach.send();
    expect(test.events).toEqual(["warm", "channel", "wire", "attachments", "write"]);
    test.row.sharedChannels = [joined];
    test.events.length = 0;
    await test.writeEach.send();
    expect(test.events).toEqual(["warm", "channel", "wire", "attachments", "write"]);
  });

  for (const grant of ["read-only", "ended"] as const) {
    it.each(["send", "start", "react", "answer", "answerWith"] as const)(
      `refuses %s in a ${grant} joined channel before any row`,
      async (kind) => {
        const test = fixture();
        test.row.sharedChannels = [
          grant === "read-only" ? { ...joined, access: "read-only" } : { ...joined, ended: true },
        ];
        await expect(test.writeEach[kind]()).rejects.toThrow("You can only read this.");
        expect(test.attachments).not.toHaveBeenCalled();
        expectNothingWritten(test);
      },
    );
  }

  it.each(["send", "start", "react", "answer", "answerWith", "file"] as const)(
    "refuses %s in a received share before any store read",
    async (kind) => {
      const test = fixture();
      test.row.shareView = {
        shareId: "share",
        granterEmail: "owner@test.invalid",
        genericChatWritable: true,
        grantedSelector: { paths: ["notes"], versionId: null, access: "edit" },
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

    it.each(["comment", "edit"] as const)(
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

    it.each<[string, { wire?: string; kind?: "dm" }]>([
      ["General", { wire: "channel_wire_general_v1" }],
      ["a direct message", { kind: "dm" }],
      ["an agent's chat", { wire: "channel_wire_agent_v1" }],
    ])("refuses a post in %s", async (_name, place) => {
      const test = member("comment");
      if (place.wire) test.store.getChannelWireId.mockResolvedValue(place.wire);
      if (place.kind)
        test.store.listChannels.mockResolvedValue([
          {
            id: "channel",
            workspaceId: "workspace",
            name: "Ana",
            slug: "ana",
            kind: place.kind,
            type: "chat",
            purpose: "",
            createdAtMs: 1,
            updatedAtMs: 1,
            threadCount: 1,
            unreadCount: 0,
          },
        ]);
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

    it.each(["comment", "edit"] as const)(
      "comments on a file and replies on its thread at %s as the account that joined",
      async (access) => {
        const test = member(access);
        const thread = await test.writes.createFileThread(test.place, {
          title: "Food",
          linkedFile: async () => ({ objectId: "object", pathHint: "plans/day-1.md" }),
        });
        expect(thread.linkedFile?.objectId).toBe("object");
        await vi.waitFor(() =>
          expect(test.effects.pushShareViewChat).toHaveBeenCalledWith("workspace"),
        );
        onFile(test);
        await test.writeEach.send();
        expect(test.store.sendMessage.mock.calls[0]?.[0].authorUserId).toBe("user-1");
        await vi.waitFor(() => expect(test.effects.pushShareViewChat).toHaveBeenCalledTimes(2));
        expect(test.effects.queueCloudSync).not.toHaveBeenCalled();
      },
    );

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
    it.each([
      "nothing changes",
      "the file moves into a View folder",
      "the Group is lowered to View",
    ] as const)("checks the level again at the write when %s during it", async (change) => {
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
      if (change === "nothing changes") {
        await sent;
        expect(test.store.sendMessage).toHaveBeenCalledOnce();
      } else {
        await expect(sent).rejects.toThrow(JOINED_REACH);
        expectNothingWritten(test);
      }
    });

    // File rules don't lower the Group level: a Comment member under a root
    // `members: view` rule posts in Groups but comments on no file.
    it("posts in a Group at Comment when every folder is at View", async () => {
      const test = member("comment");
      Object.assign(test.row.shareView!, {
        reach: {
          signature: "r1",
          visibilitySignature: "v1",
          rootLevel: "view",
          folders: [],
          groupDefault: "comment",
          groups: [],
        },
      });
      await test.writeEach.send();
      expect(test.store.sendMessage).toHaveBeenCalledOnce();
      await vi.waitFor(() =>
        expect(test.effects.pushShareViewChat).toHaveBeenCalledWith("workspace"),
      );
      const linkedFile = async () => ({ objectId: "object", pathHint: "plans/day-1.md" });
      await expect(
        test.writes.createFileThread(test.place, { title: "Food", linkedFile }),
      ).rejects.toThrow("Only people who can comment post here.");
    });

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

    it("refuses a reply on a thread that is in no Group and on no file", async () => {
      const test = member("comment");
      onFile(test, false);
      await expect(test.writeEach.send()).rejects.toThrow(JOINED_REACH);
      expectNothingWritten(test);
    });

    it.each(["send", "start", "react", "answer", "answerWith", "file"] as const)(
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

    it("refuses a post signed out or as another account", async () => {
      for (const credentials of [null, signedIn("user-2")]) {
        const test = member("comment");
        test.setCredentials(credentials);
        await expect(test.writeEach.send()).rejects.toThrow(
          "This computer is signed in to a different account than the one the owner invited.",
        );
        expectNothingWritten(test);
      }
    });
  });

  it.each(["send", "start", "react", "answer", "answerWith"] as const)(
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
      ["send", ["wire", "warm", "attachments"]],
      ["answer", ["wire", "warm", "attachments"]],
      ["toggle", ["wire", "warm", "reactions"]],
    ] as const;

    for (const [kind, points] of cases) {
      for (const point of points) {
        for (const [change, { apply, refusal }] of Object.entries(changes)) {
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
      }
    }

    it.each([
      ["a sign-out", null],
      ["an account switch", signedIn("user-2")],
    ] as const)("refuses a message after %s outside a joined channel", async (_change, next) => {
      const test = fixture();
      const hold = test.holdAt("attachments");
      const outcome = test.writeEach.send().catch((error: unknown) => error);
      await hold.entered.promise;
      test.setCredentials(next);
      hold.held.resolve();
      expect(await outcome).toMatchObject({ message: "Your server session changed. Try again." });
      expectNothingWritten(test);
    });

    // Admission skipped the wire id lookup because nothing was joined. A join
    // before the row makes the lookup necessary, and the write does it then.
    // An agent's message, unlike a person's, has no DM lookup that finds it first.
    it("writes to a local thread when an unrelated channel is joined mid-write", async () => {
      const test = fixture();
      test.attachments.mockImplementationOnce(async () => {
        test.row.sharedChannels = [{ ...joined, channelWireId: "elsewhere", access: "read-only" }];
        return [];
      });
      await expect(
        test.writes.sendMessage(test.place, {
          writer: AGENT,
          threadId: "thread",
          body: "Hi",
          resolveAttachments: test.attachments,
        }),
      ).resolves.toMatchObject({ authorUserId: "user-1" });
      expect(test.events).toEqual(["warm", "channel", "wire", "write"]);
    });

    it("enforces the grant when the target's own channel is joined mid-write", async () => {
      const test = fixture();
      test.attachments.mockImplementationOnce(async () => {
        test.row.sharedChannels = [{ ...joined, access: "read-only" }];
        return [];
      });
      await expect(test.writeEach.send()).rejects.toThrow("You can only read this.");
      expectNothingWritten(test);
    });

    // The final check must share a synchronous block with the store call. A
    // continuation chained on the attachment promise runs after the module's
    // own await of it, so it lands wherever the module next yields.
    it.each([
      ["send", "a sign-out", "Sign in to your server to send a message here."],
      ["send", "a read-only downgrade", "You can only read this."],
      ["start", "a sign-out", "Sign in to your server to send a message here."],
      ["start", "a read-only downgrade", "You can only read this."],
    ] as const)("refuses %s after %s chained on its attachments", async (kind, change, refusal) => {
      const test = fixture();
      test.row.sharedChannels = [joined];
      const ready = Promise.resolve([]);
      test.attachments.mockImplementationOnce(() => {
        void ready
          .then(() => undefined)
          .then(() => {
            if (change === "a sign-out") test.setCredentials(null);
            else test.row.sharedChannels = [{ ...joined, access: "read-only" }];
          });
        return ready;
      });
      await expect(test.writeEach[kind]()).rejects.toThrow(refusal);
      expectNothingWritten(test);
    });

    it.each(["send", "answer", "toggle"] as const)(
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

    it("refuses a message when the same account's session is replaced during attachments", async () => {
      const test = fixture();
      const hold = test.holdAt("attachments");
      const outcome = test.writeEach.send().catch((error: unknown) => error);
      await hold.entered.promise;
      test.setCredentials(signedIn("user-1"));
      hold.held.resolve();
      expect(await outcome).toMatchObject({ message: "Your server session changed. Try again." });
      expectNothingWritten(test);
    });

    const stamped = (test: ReturnType<typeof fixture>, kind: "send" | "start") =>
      kind === "send"
        ? test.writes.sendMessage(test.place, {
            writer: PERSON,
            threadId: "thread",
            body: "Hi",
            sessionKey: "user-1",
            resolveAttachments: test.attachments,
          })
        : test.writes.startThread(test.place, {
            writer: PERSON,
            channelId: "channel",
            body: "Hi",
            sessionKey: "user-1",
            resolveAttachments: test.attachments,
          });
    const moves = {
      "another session": (test: ReturnType<typeof fixture>) => {
        test.session.key = "user-2";
      },
      "a session change still open": (test: ReturnType<typeof fixture>) => {
        test.session.changing = true;
      },
    };

    for (const kind of ["send", "start"] as const) {
      for (const [move, apply] of Object.entries(moves)) {
        it(`holds a ${kind} pressed under one session and admitted under ${move}`, async () => {
          const test = fixture();
          apply(test);
          const outcome = stamped(test, kind).catch((error: unknown) => error);
          expect(await outcome).toMatchObject({ code: "chat-session-held" });
          expectNothingWritten(test);
        });

        it(`holds a ${kind} when ${move} arrives while it awaits attachments`, async () => {
          const test = fixture();
          const hold = test.holdAt("attachments");
          const outcome = stamped(test, kind).catch((error: unknown) => error);
          await hold.entered.promise;
          apply(test);
          hold.held.resolve();
          expect(await outcome).toMatchObject({ code: "chat-session-held" });
          expectNothingWritten(test);
        });
      }
    }

    it("writes an unstamped message while a session change is open", async () => {
      const test = fixture();
      test.session.changing = true;
      await expect(test.writeEach.send()).resolves.toMatchObject({ authorUserId: "user-1" });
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

  it("keeps the reply and leaves the question open when the session changes before the answer", async () => {
    const test = fixture();
    const send = test.store.sendMessage.getMockImplementation()!;
    test.store.sendMessage.mockImplementationOnce(async (input) => {
      const message = await send(input);
      test.setCredentials(signedIn("user-1"));
      return message;
    });
    const answered = await test.writeEach.answer();
    expect(answered).toMatchObject({
      message: { id: "message" },
      failure: { message: "Your server session changed. Try again." },
    });
    expect(test.store.resolveChatDecision).not.toHaveBeenCalled();
    expect(test.effects.scanChatDispatch).toHaveBeenCalledWith("workspace");
  });

  it.each(["send", "start", "answer"] as const)(
    "tells the caller a %s saved before the work after the write, which can fail",
    async (kind) => {
      const test = fixture();
      test.effects.projectChatBookmarks.mockImplementation(() => {
        test.events.push("after");
        throw new Error("The bookmark projection stopped.");
      });
      const onSaved = vi.fn((saved: { message: ChatMessage; failure?: unknown }) => {
        test.events.push(`saved:${saved.message.id}`);
      });
      const input = { writer: PERSON, body: "Hi", resolveAttachments: test.attachments, onSaved };
      const write =
        kind === "send"
          ? test.writes.sendMessage(test.place, { ...input, threadId: "thread" })
          : kind === "start"
            ? test.writes.startThread(test.place, { ...input, channelId: "channel" })
            : answerDecision(test.writes.host(test.place, input), {
                threadId: "thread",
                body: "Hi",
                resolves: { messageId: "question", chosenOption: "Monday" },
              });
      await expect(write).rejects.toThrow("The bookmark projection stopped.");
      expect(onSaved).toHaveBeenCalledOnce();
      expect(onSaved.mock.calls[0]?.[0]).not.toHaveProperty("failure");
      const after = test.events.slice(test.events.indexOf("write"));
      expect(after).toEqual(
        kind === "answer"
          ? ["write", "resolve", "saved:message", "release", "after"]
          : ["write", "saved:message", "after"],
      );
    },
  );

  it("tells the caller an answer saved with why its question stays open", async () => {
    const test = fixture();
    const refusal = new Error("Pick one of the poll's choices.");
    test.store.resolveChatDecision.mockRejectedValueOnce(refusal);
    const onSaved = vi.fn();
    const answered = await answerDecision(
      test.writes.host(test.place, {
        writer: PERSON,
        resolveAttachments: test.attachments,
        onSaved,
      }),
      {
        threadId: "thread",
        body: "Monday",
        resolves: { messageId: "question", chosenOption: "Monday" },
      },
    );
    expect(answered).toEqual({
      state: "failed",
      message: expect.objectContaining({ id: "message" }),
      failure: refusal,
    });
    expect(onSaved).toHaveBeenCalledExactlyOnceWith({
      message: answered.message,
      failure: refusal,
    });
  });

  it("keeps the reply and names the winner when another reply answered first", async () => {
    const test = fixture();
    test.store.resolveChatDecision.mockResolvedValueOnce({
      workspaceId: "workspace",
      threadId: "thread",
      messageId: "question",
      state: "resolved",
      resolvedByMessageId: "earlier",
      chosenOption: "Tuesday",
      atMs: 1,
    });
    const onSaved = vi.fn();
    const answered = await answerDecision(
      test.writes.host(test.place, {
        writer: PERSON,
        resolveAttachments: test.attachments,
        onSaved,
      }),
      {
        threadId: "thread",
        body: "Monday",
        resolves: { messageId: "question", chosenOption: "Monday" },
      },
    );
    expect(answered).toMatchObject({
      state: "lost",
      winnerMessageId: "earlier",
      message: { id: "message" },
      decision: { chosenOption: "Tuesday" },
    });
    expect(test.store.sendMessage).toHaveBeenCalledOnce();
    expect(onSaved).toHaveBeenCalledExactlyOnceWith({ message: answered.message });
    expect(test.effects.scanChatDispatch).toHaveBeenCalledWith("workspace");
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

  it("answers multiple polls in one reply inside one dispatch scan and reports per-target failures to onSaved", async () => {
    const test = fixture();
    test.store.listThreadDecisions.mockResolvedValue([
      {
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "q1",
        state: "open",
        atMs: 1,
        options: ["Monday", "Tuesday"],
      },
      {
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "q2",
        state: "open",
        atMs: 2,
        options: ["Home", "Office"],
      },
    ]);
    const failure = new Error("Store busy");
    test.store.resolveChatDecision
      .mockImplementationOnce(async (input) => {
        test.events.push(`resolve:${input.messageId}`);
        return {
          ...input,
          state: "resolved",
          atMs: 2,
        };
      })
      .mockImplementationOnce(async (input) => {
        test.events.push(`resolve-fail:${input.messageId}`);
        throw failure;
      });
    const onSaved = vi.fn();
    const answered = await answerDecisions(
      test.writes.host(test.place, {
        writer: PERSON,
        resolveAttachments: test.attachments,
        onSaved,
      }),
      {
        threadId: "thread",
        body: "1. Monday\n2. Custom place",
        resolves: [{ messageId: "q1", chosenOption: "Monday" }, { messageId: "q2" }],
      },
    );
    expect(test.store.sendMessage).toHaveBeenCalledOnce();
    expect(test.store.resolveChatDecision).toHaveBeenCalledTimes(2);
    expect(test.events).toEqual([
      "warm",
      "channel",
      "wire",
      "attachments",
      "hold",
      "write",
      "resolve:q1",
      "resolve-fail:q2",
      "release",
    ]);
    expect(test.effects.scanChatDispatch).toHaveBeenCalledOnce();
    expect(answered.results).toMatchObject([
      { state: "resolved", messageId: "q1", decision: { chosenOption: "Monday" } },
      { state: "failed", messageId: "q2", failure },
    ]);
    expect(onSaved).toHaveBeenCalledExactlyOnceWith({
      message: answered.message,
      resolveFailures: [{ messageId: "q2", failure }],
    });
  });

  it("keeps preset poll labels literal for agent mentions and file links while scanning user notes", async () => {
    const test = fixture();
    test.store.getChannelWireId.mockResolvedValue("channel_wire_agent_v1");
    test.store.listThreadDecisions.mockResolvedValue([
      {
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "q1",
        state: "open",
        atMs: 1,
        options: ["Ask @Codex about [notes](plans/day-1.md)", "Skip"],
      },
      {
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "q2",
        state: "open",
        atMs: 2,
        options: ["Yes", "No"],
      },
    ]);
    await answerDecisions(
      test.writes.host(test.place, { writer: PERSON, resolveAttachments: test.attachments }),
      {
        threadId: "thread",
        body: "1. Ask @Codex about [notes](plans/day-1.md)\n2. Yes",
        resolves: [
          { messageId: "q1", chosenOption: "Ask @Codex about [notes](plans/day-1.md)" },
          { messageId: "q2", chosenOption: "Yes" },
        ],
      },
    );
    expect(test.store.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ wakeAgentIds: ["default"] }),
    );

    // User-written notes and free-form answers still wake mentioned agents.
    await answerDecisions(
      test.writes.host(test.place, { writer: PERSON, resolveAttachments: test.attachments }),
      {
        threadId: "thread",
        body: "1. Ask @Codex about [notes](plans/day-1.md)\n   Also loop in @Codex\n\n2. Yes",
        resolves: [
          { messageId: "q1", chosenOption: "Ask @Codex about [notes](plans/day-1.md)" },
          { messageId: "q2", chosenOption: "Yes" },
        ],
      },
    );
    expect(test.store.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ wakeAgentIds: ["default", "codex"] }),
    );

    // Numbered preset labels match their numbered entry before bare labels (e.g. "@codex" + "1. @codex").
    test.store.listThreadDecisions.mockResolvedValue([
      {
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "q1",
        state: "open",
        atMs: 1,
        options: ["@codex", "Skip"],
      },
      {
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "q2",
        state: "open",
        atMs: 2,
        options: ["1. @codex", "No"],
      },
    ]);
    await answerDecisions(
      test.writes.host(test.place, { writer: PERSON, resolveAttachments: test.attachments }),
      {
        threadId: "thread",
        body: "1. @codex\n2. 1. @codex",
        resolves: [
          { messageId: "q1", chosenOption: "@codex" },
          { messageId: "q2", chosenOption: "1. @codex" },
        ],
      },
    );
    expect(test.store.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ wakeAgentIds: ["default"] }),
    );
  });

  // The engine refuses a missing parent, so the desktop reads none first.
  it("hands a reply's parent to the store without reading it", async () => {
    const test = fixture();
    await replyInThread(
      test.writes.host(test.place, { writer: AGENT, resolveAttachments: test.attachments }),
      {
        threadId: "thread",
        parentMessageId: "parent",
        body: "Hi",
      },
    );
    expect(test.store.getMessage).not.toHaveBeenCalled();
    expect(test.store.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "thread", parentMessageId: "parent" }),
    );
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

    it("answers with a reply written signed out while still signed out", async () => {
      const test = fixture();
      test.setCredentials(null);
      const reply = await savedReply(test);
      test.store.getMessage.mockResolvedValue(reply);
      await expect(test.writeEach.answerWith()).resolves.toMatchObject({ state: "resolved" });
    });

    const notTheWritersReply: [string, (reply: ChatMessage) => ChatMessage][] = [
      ["a reply in another thread", (reply) => ({ ...reply, threadId: "other-thread" })],
      [
        "a reply another device wrote, which keeps no key here",
        ({ authorActorKey: _key, ...reply }) => reply,
      ],
      ["a reply under another relay author", (reply) => ({ ...reply, authorUserId: "user-2" })],
      ["the question itself", (reply) => ({ ...reply, id: "question" })],
      ["a reply the CLI wrote as the writer", (reply) => ({ ...reply, origin: "cli" })],
    ];
    it.each(notTheWritersReply)("refuses %s", async (_case, change) => {
      const test = fixture();
      const reply = change(await savedReply(test));
      test.store.getMessage.mockResolvedValue(reply);
      await expect(
        answerWithReply(test.writes.host(test.place, { writer: PERSON }), {
          threadId: "thread",
          messageId: "question",
          replyId: reply.id,
        }),
      ).rejects.toThrow("Only your own reply in this thread can answer its question.");
      expectNothingWritten(test);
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

    it("refuses a reply the store cannot find", async () => {
      const test = fixture();
      await expect(test.writeEach.answerWith()).rejects.toThrow("missing message");
      expectNothingWritten(test);
    });

    it("refuses when the session changes while it reads the reply", async () => {
      const test = fixture();
      const reply = await savedReply(test);
      test.store.getMessage.mockImplementationOnce(async () => {
        test.setCredentials(signedIn("user-1"));
        return reply;
      });
      await expect(test.writeEach.answerWith()).rejects.toThrow(
        "Your server session changed. Try again.",
      );
      expectNothingWritten(test);
    });

    it("names the reply that already answered the question, which keeps that answer", async () => {
      const test = fixture();
      const reply = await savedReply(test);
      test.store.getMessage.mockResolvedValue(reply);
      test.store.resolveChatDecision.mockResolvedValueOnce({
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "question",
        state: "resolved",
        resolvedByMessageId: "earlier",
        atMs: 1,
      });
      await expect(test.writeEach.answerWith()).resolves.toMatchObject({
        state: "lost",
        winnerMessageId: "earlier",
        message: { id: "message" },
      });
      expect(test.store.sendMessage).not.toHaveBeenCalled();
      expect(test.effects.queueCloudSync).not.toHaveBeenCalled();
      expect(test.effects.notifyRenderer).not.toHaveBeenCalled();
    });
  });

  it("toggles a signed-out reaction under the install's local id without a relay author", async () => {
    const test = fixture();
    test.setCredentials(null);
    const toggle = () =>
      test.writes.setReaction(test.place, {
        writer: { via: "cli", actor: "human" },
        threadId: "thread",
        messageId: "message",
        emoji: "👍",
        state: "toggle",
      });
    expect(await toggle()).toMatchObject({
      state: "added",
      author: { authorId: "local-id", kind: "human", displayName: "Sam" },
    });
    expect(await toggle()).toMatchObject({ state: "removed" });
    for (const [mutation] of test.store.setReaction.mock.calls)
      expect(mutation).not.toHaveProperty("replicationAuthorId");
    expect(test.reactions).toEqual([]);
  });

  it("removes a signed-out reaction's local alias once signed in", async () => {
    const test = fixture();
    test.setCredentials(null);
    await test.writeEach.react();
    test.setCredentials(signedIn("user-1"));
    const removed = await test.writes.setReaction(test.place, {
      writer: PERSON,
      threadId: "thread",
      messageId: "message",
      emoji: "👍",
      state: "removed",
    });
    expect(removed.author.authorId).toBe("local-id");
    expect(test.store.setReaction).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ replicationAuthorId: expect.anything() }),
    );
    expect(test.reactions).toEqual([]);
  });

  it("removes both the alias and the signed-in reaction", async () => {
    const test = fixture();
    test.setCredentials(null);
    await test.writeEach.react();
    test.setCredentials(signedIn("user-1"));
    await test.writeEach.react();
    test.events.length = 0;
    await test.writeEach.toggle();
    expect(test.events).toEqual([
      "warm",
      "reactions",
      "react:local-id:removed",
      "react:user-1:removed",
    ]);
    expect(test.store.setReaction).toHaveBeenLastCalledWith(
      expect.objectContaining({ replicationAuthorId: "user-1" }),
    );
    expect(test.reactions).toEqual([]);
  });

  it("checks the session again before the second row of an alias removal", async () => {
    const test = fixture();
    test.setCredentials(null);
    await test.writeEach.react();
    test.setCredentials(signedIn("user-1"));
    await test.writeEach.react();
    const first = test.store.setReaction.getMockImplementation()!;
    test.store.setReaction.mockImplementationOnce(async (input) => {
      const reaction = await first(input);
      test.setCredentials(signedIn("user-2"));
      return reaction;
    });
    await expect(test.writeEach.toggle()).rejects.toThrow(
      "Your server session changed. Try again.",
    );
    expect(test.reactions.map((reaction) => reaction.author.authorId)).toEqual(["user-1"]);
  });

  it("attributes an agent's reaction to the agent under the person's relay identity", async () => {
    const test = fixture();
    await test.writes.setReaction(test.place, {
      writer: AGENT,
      threadId: "thread",
      messageId: "message",
      emoji: "👍",
      state: "toggle",
    });
    expect(test.store.setReaction).toHaveBeenCalledWith({
      workspaceId: "workspace",
      threadId: "thread",
      messageId: "message",
      emoji: "👍",
      state: "added",
      author: { authorId: "user-1", kind: "agent", displayName: "Agent" },
      replicationAuthorId: "user-1",
    });
  });

  it("gives the person and each of their agents a reaction of their own", async () => {
    const test = fixture();
    const toggle = (writer: PersonWriter) =>
      test.writes.setReaction(test.place, {
        writer,
        threadId: "thread",
        messageId: "message",
        emoji: "👍",
        state: "toggle",
      });
    const codex: PersonWriter = { via: "cli", actor: "agent", agentId: "codex" };
    const terminal: PersonWriter = { via: "cli", actor: "agent", agentId: "terminal" };
    const reactors = () =>
      test.reactions.map(({ author }) => `${author.kind}:${author.agentId ?? ""}`).sort();
    expect(await toggle(codex)).toMatchObject({
      state: "added",
      author: { authorId: "user-1", kind: "agent", agentId: "codex", displayName: "Codex" },
    });
    expect(await toggle(terminal)).toMatchObject({ state: "added" });
    expect(await toggle(PERSON)).toMatchObject({ state: "added" });
    expect(await toggle(AGENT)).toMatchObject({ state: "added" });
    expect(reactors()).toEqual(["agent:", "agent:codex", "agent:terminal", "human:"]);
    expect(await toggle(codex)).toMatchObject({ state: "removed" });
    expect(reactors()).toEqual(["agent:", "agent:terminal", "human:"]);
    expect(await toggle(PERSON)).toMatchObject({ state: "removed" });
    expect(reactors()).toEqual(["agent:", "agent:terminal"]);
    expect(await toggle(terminal)).toMatchObject({ state: "removed" });
    expect(reactors()).toEqual(["agent:"]);
  });

  it("passes a shared reaction's key to its row, and a key of its own to the alias row", async () => {
    const test = fixture();
    const host = test.writes.host(test.place, { writer: PERSON });
    await reactToMessage(host, {
      threadId: "thread",
      messageId: "message",
      emoji: "👍",
      state: "added",
      idempotencyKey: "react-1",
    });
    expect(test.store.setReaction).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "added", idempotencyKey: "react-1" }),
    );
    test.setCredentials(null);
    await test.writeEach.react();
    test.setCredentials(signedIn("user-1"));
    test.store.setReaction.mockClear();
    await reactToMessage(host, {
      threadId: "thread",
      messageId: "message",
      emoji: "👍",
      state: "removed",
      idempotencyKey: "react-2",
    });
    expect(
      test.store.setReaction.mock.calls.map(([input]) => [
        input.author.authorId,
        input.idempotencyKey,
      ]),
    ).toEqual([
      ["local-id", "react-2:local"],
      ["user-1", "react-2"],
    ]);
    // The engine refuses a missing message, so the desktop reads none first.
    expect(test.store.getMessage).not.toHaveBeenCalled();
  });

  it("syncs a reaction without projecting bookmarks or scanning dispatch", async () => {
    const test = fixture();
    await test.writeEach.react();
    expect(test.effects.queueCloudSync).toHaveBeenCalledWith("workspace");
    expect(test.effects.syncSharedChannelsForChatTarget).toHaveBeenCalledWith("workspace", {
      threadId: "thread",
    });
    expect(test.effects.projectChatBookmarks).not.toHaveBeenCalled();
    expect(test.effects.scanChatDispatch).not.toHaveBeenCalled();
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

  it("refuses a poll option that links a file the Group's share does not cover", async () => {
    const test = fixture();
    sharedRow(test, [groupGrant(["Trip"])]);
    await expect(
      test.writes.startThread(test.place, {
        writer: AGENT,
        channelId: "channel",
        body: "Which?",
        needsDecision: true,
        options: ["@[Trip/plan.md]", "@[Budget/plan.md]"],
        resolveAttachments: test.attachments,
      }),
    ).rejects.toThrow(SHARE_REFUSAL);
    expectNothingWritten(test);
  });

  it("refuses every file link in a Group shared without its files", async () => {
    const test = fixture();
    sharedRow(test, [groupGrant(["Trip"], "not-served")]);
    await expect(
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "See @[Trip/plan.md]",
        resolveAttachments: test.attachments,
      }),
    ).rejects.toThrow(
      "This Group's share doesn't include Trip/plan.md. Remove the link or share the file first.",
    );
    expectNothingWritten(test);
  });

  it("posts any file link in a Group that is not shared, and checks it once the Group is", async () => {
    const test = fixture();
    sharedRow(test, [groupGrant(["Trip"], "served", "wire-other")]);
    const send = () =>
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "See @[Budget/plan.md]",
        resolveAttachments: test.attachments,
      });
    await expect(send()).resolves.toMatchObject({ body: "See @[Budget/plan.md]" });
    sharedRow(test, [groupGrant(["Trip"])]);
    await expect(send()).rejects.toThrow(SHARE_REFUSAL);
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

  it("refuses a file link in a direct message, posts a malformed one, and posts any in the owner's agent chat", async () => {
    const test = fixture();
    test.channel.kind = "dm";
    delete test.channel.folderPath;
    await expect(
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "See @[notes.md]",
        resolveAttachments: test.attachments,
      }),
    ).rejects.toThrow("Files can't be linked in a direct message.");
    await expect(
      test.writes.startThread(test.place, {
        writer: AGENT,
        channelId: "channel",
        body: "Made @[notes.md]",
        resolveAttachments: test.attachments,
      }),
    ).rejects.toThrow("Files can't be linked in a direct message.");
    expectNothingWritten(test);
    await expect(
      test.writes.sendMessage(test.place, {
        writer: PERSON,
        threadId: "thread",
        body: "See @[notes.md",
        resolveAttachments: test.attachments,
      }),
    ).resolves.toMatchObject({ body: "See @[notes.md" });
    test.channel.kind = "agent";
    test.channel.agentId = "default";
    await expect(
      test.writes.startThread(test.place, {
        writer: AGENT,
        channelId: "channel",
        body: "Made @[Budget/plan.md]",
        resolveAttachments: test.attachments,
      }),
    ).resolves.toMatchObject({ message: { body: "Made @[Budget/plan.md]" } });
  });

  it("links a file chat to the object the adapter resolved and syncs its new thread", async () => {
    const test = fixture();
    const thread = await test.writes.createFileThread(test.place, {
      title: "Notes",
      linkedFile: async () => ({ objectId: "object", pathHint: "notes.md" }),
    });
    expect(thread.id).toBe("file-thread");
    expect(test.store.createThread).toHaveBeenCalledWith({
      workspaceId: "workspace",
      title: "Notes",
      linkedFile: { objectId: "object", pathHint: "notes.md" },
    });
    expect(test.effects.syncSharedChannelsForChatTarget).toHaveBeenCalledWith("workspace", {
      threadId: "file-thread",
    });
    expect(test.effects.queueCloudSync).toHaveBeenCalledWith("workspace");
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
  it.each([undefined, "other-owner"])(
    "snapshots the account without a matching relay author (%s)",
    async (owner) => {
      const test = fixture();
      test.row.remote = owner ? { serverUrl: "https://other.test", ownerUserId: owner } : undefined;
      const sent = await test.writeEach.send();
      expect(sent.authorUserId).toBeUndefined();
      expect(parseActorKey(sent.authorActorKey!)).toEqual({
        kind: "account",
        issuer: "https://cloud.test",
        userId: "user-1",
      });
    },
  );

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

  it.each([undefined, " Opus ", "Nova", "default", "codex"])(
    "keys an agent's message outside a run as the unnamed agent, showing its name (%s)",
    async (agentName) => {
      const test = fixture();
      const sent = await test.writes.sendMessage(test.place, {
        writer: { via: "cli", actor: "agent", agentName },
        threadId: "thread",
        body: "Hi",
        resolveAttachments: async () => [],
      });
      const history = deriveMomentActor(
        { kind: "agent", agentId: "dohc-mcp", onBehalfOf: "user-1" },
        {
          source: "own-store",
          origin: "cli",
          workspaceId: "workspace",
          identity: {
            installationId: "local-id",
            account: { issuer: createActorIssuer("https://cloud.test"), userId: "user-1" },
          },
        },
        "Agent",
      );
      expect(parseActorKey(sent.authorActorKey!)).toEqual(history.key);
      expect(sent.author.displayName).toBe(agentName ?? "Agent");
      expect(sent.authorAgentId).toBeUndefined();
    },
  );

  it("keys an agent you run's message by its id and settings name, not as a connected agent", async () => {
    const test = fixture();
    const sent = await test.writes.sendMessage(test.place, {
      writer: { via: "cli", actor: "agent", agentId: "terminal" },
      threadId: "thread",
      body: "Hi",
      resolveAttachments: async () => [],
    });
    expect(sent.author.displayName).toBe("Terminal");
    expect(sent.authorAgentId).toBe("terminal");
    expect(parseActorKey(sent.authorActorKey!)).toMatchObject({
      kind: "agent",
      claimedName: "terminal",
    });
    expect(isConnectedAgentId(sent.authorAgentId)).toBe(false);
  });

  it("keeps what an agent reported beside its name, and never on a person's message", async () => {
    const test = fixture();
    const reported = { product: "Claude Code", version: "2.1", model: "Claude Opus 5.5" };
    const agent = await test.writes.sendMessage(test.place, {
      writer: { via: "cli", actor: "agent", agentName: "Nova", reported },
      threadId: "thread",
      body: "Hi",
      resolveAttachments: async () => [],
    });
    expect(agent.author.displayName).toBe("Nova");
    expect(agent.authorReported).toEqual(reported);
    const unreported = await test.writes.sendMessage(test.place, {
      writer: { via: "cli", actor: "agent", agentName: "Nova" },
      threadId: "thread",
      body: "Hi",
      resolveAttachments: async () => [],
    });
    expect(unreported).not.toHaveProperty("authorReported");
    const person = await test.writes.sendMessage(test.place, {
      writer: { via: "cli", actor: "human", reported },
      threadId: "thread",
      body: "Hi",
      resolveAttachments: async () => [],
    });
    expect(person).not.toHaveProperty("authorReported");
  });

  it("stores CLI human origin and automation definition identity locally", async () => {
    const test = fixture();
    const human = await test.writes.sendMessage(test.place, {
      writer: { via: "cli", actor: "human" },
      threadId: "thread",
      body: "Hi",
      resolveAttachments: async () => [],
    });
    expect(human.origin).toBe("cli");
    expect(parseActorKey(human.authorActorKey!)).toMatchObject({ kind: "account" });
    await test.writes.startThread(test.place, {
      writer: { via: "automation", automationId: "collection:Tasks#tell", name: "Tell", depth: 1 },
      channelId: "channel",
      body: "Done",
      resolveAttachments: async () => [],
    });
    expect(parseActorKey(test.store.startChannelThread.mock.calls[0]![0].authorActorKey!)).toEqual({
      kind: "automation",
      ownerKey: { kind: "account", issuer: "https://cloud.test", userId: "user-1" },
      workspaceId: "workspace",
      automationId: "collection:Tasks#tell",
    });
  });

  it("keeps a malformed signed-in issuer unknown without failing the write", async () => {
    const test = fixture();
    test.setCredentials({ ...signedIn("user-1"), serverUrl: "not a URL" });
    const sent = await test.writeEach.send();
    expect(sent.authorActorKey).toBeUndefined();
    expect(test.store.sendMessage.mock.calls[0]![0].authorActorKey).toBeNull();
    expect(sent.id).toBe("message");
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

it("records paused chat writes under the retained relay author", async () => {
  const h = fixture();
  h.row.pausedRemote = h.row.remote;
  delete h.row.remote;
  await h.writeEach.send();
  await h.writeEach.react();
  await h.writeEach.answer();
  expect(h.store.sendMessage.mock.calls[0]![0].authorUserId).toBe("user-1");
  expect(h.store.setReaction.mock.calls[0]![0].replicationAuthorId).toBe("user-1");
  h.setCredentials(null);
  await expect(
    h.writes.sendMessage(h.place, {
      writer: { via: "automation", automationId: "collection:Tasks#tell", name: "Tell", depth: 1 },
      threadId: "thread",
      body: "Wait",
      resolveAttachments: async () => [],
    }),
  ).rejects.toBeInstanceOf(AutomationChatSessionWait);
});
