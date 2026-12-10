import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "../protocol";
import { CHATS_METHOD } from "./chatsWireContract";
import { ChatsLiveAdapter } from "./chatsLiveAdapter";
import { ChatsLoopbackEngine } from "../testing/chatsLoopbackEngine";

const WORKSPACE = "ws-handle";

function loopbackAdapter(): {
  adapter: ChatsLiveAdapter;
  loopback: ChatsLoopbackEngine;
} {
  const loopback = new ChatsLoopbackEngine();
  let nextId = 0;
  const adapter = new ChatsLiveAdapter(
    {
      sendRequest: (request) => loopback.sendRequest(request),
      close: () => undefined,
    },
    WORKSPACE,
    {
      workspaceId: "workspace",
      createId: (kind) => `${kind}-${++nextId}`,
    },
  );
  return { adapter, loopback };
}

// The reader scenarios mirror the engine's tests in chats_agent_state.rs, so
// the loopback and the engine answer each one the same way.
const UNNAMED = { kind: "unnamed" as const };

function terminal(requesters: string[], unattributedCounts: boolean) {
  return {
    kind: "connected" as const,
    agentId: "terminal",
    handle: "terminal",
    requesters,
    unattributedCounts,
  };
}

type PostOptions = {
  kind?: "human" | "agent";
  agentId?: string;
  userId?: string | null;
  origin?: "cli";
};

function readerFixture() {
  const { adapter, loopback } = loopbackAdapter();
  const started = new Set<string>();
  const post = async (
    channelId: string,
    threadId: string,
    messageId: string,
    options: PostOptions = {},
  ) => {
    const kind = options.kind ?? "human";
    const userId =
      options.userId === undefined
        ? kind === "human"
          ? "ada"
          : undefined
        : (options.userId ?? undefined);
    const input = {
      workspaceId: "workspace",
      threadId,
      messageId,
      authorActorKey: null,
      body: messageId,
      author: { kind, displayName: kind === "human" ? "Ada" : "Terminal" },
      ...(userId === undefined ? {} : { authorUserId: userId }),
      ...(options.agentId === undefined ? {} : { authorAgentId: options.agentId }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    };
    if (started.has(threadId)) return await adapter.sendMessage(input);
    started.add(threadId);
    return (await adapter.startChannelThread({ ...input, channelId })).message;
  };
  return { adapter, loopback, post };
}

async function agentChats(adapter: ChatsLiveAdapter) {
  const channel = await adapter.createChannel({ workspaceId: "workspace", name: "Channel" });
  const chat = await adapter.ensureAgentChannel({
    workspaceId: "workspace",
    agentId: "terminal",
    name: "Terminal",
  });
  const research = await adapter.ensureAgentChannel({
    workspaceId: "workspace",
    agentId: "research",
    name: "Research",
  });
  return { channel: channel.channelId, terminal: chat.channelId, research: research.channelId };
}

async function requestIds(
  adapter: ChatsLiveAdapter,
  reader: typeof UNNAMED | ReturnType<typeof terminal>,
) {
  return (await adapter.listAgentUnreadRequests("workspace", reader)).map((row) => row.messageId);
}

describe("ChatsLiveAdapter", () => {
  it("reads an agent you run's chat, mentions, and threads it posted in, for its person only", async () => {
    const { adapter, post } = readerFixture();
    const { channel, terminal: chat, research } = await agentChats(adapter);
    await post(chat, "dm", "dm-ask");
    await post(channel, "group", "ask @terminal");
    await post(channel, "posted", "opening");
    await post(channel, "posted", "terminal-post", { kind: "agent", agentId: "terminal" });
    await post(channel, "posted", "reply");
    await post(research, "other", "other-ask");
    await post(research, "other", "other @terminal");
    await post(chat, "dm", "terminal-reply", { kind: "agent", agentId: "terminal" });
    await post(chat, "dm", "from-cli", { origin: "cli" });
    await post(chat, "dm", "bob-ask", { userId: "bob" });
    await post(channel, "group", "plain");

    expect(await requestIds(adapter, terminal(["ada"], false))).toEqual([
      "dm-ask",
      "ask @terminal",
      "reply",
      "other @terminal",
    ]);
    expect(await requestIds(adapter, UNNAMED)).toEqual([]);
  });

  it("asks an agent you run only with its person's posts", async () => {
    const { adapter, post } = readerFixture();
    const { terminal: chat } = await agentChats(adapter);
    await post(chat, "dm", "mine", { userId: "me" });
    await post(chat, "dm", "owners", { userId: "owner" });
    await post(chat, "dm", "no-account", { userId: null });

    expect(await requestIds(adapter, terminal(["me"], false))).toEqual(["mine"]);
    expect(await requestIds(adapter, terminal(["me"], true))).toEqual(["mine", "no-account"]);
    expect(await requestIds(adapter, terminal([], false))).toEqual([]);
    expect(await requestIds(adapter, terminal(["me", "owner", "me"], false))).toEqual([
      "mine",
      "owners",
    ]);
  });

  it("cuts a requests page at the engine's 256 KiB and continues after it", async () => {
    const { adapter } = readerFixture();
    const { terminal: chat } = await agentChats(adapter);
    const body = "x".repeat(64 * 1024);
    const author = { kind: "human" as const, displayName: "Ada" };
    const started = await adapter.startChannelThread({
      workspaceId: "workspace",
      channelId: chat,
      threadId: "dm",
      messageId: "ask-1",
      authorActorKey: null,
      authorUserId: "ada",
      author,
      body,
    });
    for (const messageId of ["ask-2", "ask-3", "ask-4", "ask-5"]) {
      await adapter.sendMessage({
        workspaceId: "workspace",
        threadId: started.thread.id,
        messageId,
        authorActorKey: null,
        authorUserId: "ada",
        author,
        body,
      });
    }
    const reader = terminal(["ada"], false);
    const first = await adapter.listAgentRequestsPage({ workspaceId: "workspace", reader });
    expect(first.requests.map((row) => row.messageId)).toEqual(["ask-1", "ask-2", "ask-3"]);
    expect(first.more).toBe(true);
    const last = first.requests[2];
    if (last === undefined) throw new Error("expected three requests");
    const rest = await adapter.listAgentRequestsPage({
      workspaceId: "workspace",
      reader,
      after: { createdAtMs: last.createdAtMs, messageId: last.messageId },
    });
    expect(rest.requests.map((row) => row.messageId)).toEqual(["ask-4", "ask-5"]);
    expect(rest.more).toBe(false);
  });

  it("replays an agent's reaction and refuses its key for another agent", async () => {
    const loopback = new ChatsLoopbackEngine();
    loopback.seedChannel({ workspace: WORKSPACE, channelId: "channel", name: "General" });
    const adapter = new ChatsLiveAdapter(
      { sendRequest: (request) => loopback.sendRequest(request), close: () => undefined },
      WORKSPACE,
      { workspaceId: "workspace" },
    );
    const started = await adapter.startChannelThread({
      authorActorKey: null,
      workspaceId: "workspace",
      channelId: "channel",
      author: { kind: "human", displayName: "Sam" },
      body: "React here",
    });
    const reaction = {
      workspaceId: "workspace",
      threadId: started.thread.id,
      messageId: started.message.id,
      emoji: "👍",
      author: { authorId: "ice", kind: "agent" as const, displayName: "Nova", agentId: "codex" },
      state: "added" as const,
      idempotencyKey: "agent-reaction",
    };

    const first = await adapter.setReaction(reaction);
    expect(first.author.agentId).toBe("codex");
    await expect(adapter.setReaction(reaction)).resolves.toEqual(first);
    await expect(
      adapter.setReaction({ ...reaction, author: { ...reaction.author, agentId: "claude" } }),
    ).rejects.toThrow("idempotency-key-reuse-mismatch");
  });

  it("rejects a replicated follow whose verified owner does not match", async () => {
    const { adapter } = loopbackAdapter();
    const thread = await adapter.createThread({
      workspaceId: "workspace",
      title: "Thread",
      linkedFile: { objectId: "object" },
    });

    await expect(
      adapter.setFollow({
        workspaceId: "workspace",
        ownerUserId: "owner",
        replicationOwnerUserId: "someone-else",
        targetKind: "thread",
        targetId: thread.id,
        state: "following",
      }),
    ).rejects.toThrow("invalid-follow-target");
    await expect(
      adapter.listFollows({
        workspaceId: "workspace",
        ownerUserId: "owner",
      }),
    ).resolves.toEqual([]);
  });

  it("rejects non-tracked bookmark destination paths before projection", async () => {
    const { adapter } = loopbackAdapter();
    const thread = await adapter.createThread({
      workspaceId: "workspace",
      title: "Thread",
      linkedFile: { objectId: "object" },
    });

    for (const destinationPath of [
      ".env",
      "secrets%252eenv",
      ".dohc/engine/engine.db",
      "DOHC~1/bookmark.md",
      "%252e%252e/outside.md",
    ]) {
      await expect(
        adapter.saveBookmark({
          workspaceId: "workspace",
          ownerUserId: "owner",
          targetKind: "thread",
          targetId: thread.id,
          mode: "live",
          destinationPath,
        }),
        destinationPath,
      ).rejects.toThrow("invalid-path");
    }

    await expect(
      adapter.saveBookmark({
        workspaceId: "workspace",
        ownerUserId: "owner",
        targetKind: "thread",
        targetId: thread.id,
        mode: "live",
        destinationPath: "bookmarks/./thread.md",
      }),
    ).resolves.toMatchObject({ destinationPath: "bookmarks/thread.md" });
  });
});

describe("an agent's work report", () => {
  it("rides on its message, and the thread's Work card follows the newest report", async () => {
    const { adapter, loopback } = loopbackAdapter();
    loopback.seedChannel({ workspace: WORKSPACE, channelId: "channel", name: "Team" });
    const agent = { kind: "agent" as const, displayName: "Nova" };
    const started = await adapter.startChannelThread({
      authorActorKey: null,
      workspaceId: "workspace",
      channelId: "channel",
      author: agent,
      authorOwnerDisplayName: "Ada",
      body: "Fixing the login redirect",
      work: { status: "working", url: "https://example.com/threads/7" },
    });
    expect(started.message.work).toEqual({
      status: "working",
      url: "https://example.com/threads/7",
    });
    const done = await adapter.sendMessage({
      authorActorKey: null,
      workspaceId: "workspace",
      threadId: started.thread.id,
      author: agent,
      authorOwnerDisplayName: "Ada",
      body: "Merged",
      work: { status: "done" },
    });
    const card = {
      status: "done",
      messageId: done.id,
      author: agent,
      authorOwnerDisplayName: "Ada",
      reportedAtMs: done.createdAtMs,
    };
    expect(
      (await adapter.getThread({ workspaceId: "workspace", threadId: started.thread.id })).work,
    ).toEqual(card);
    expect(
      (await adapter.listChannelThreads({ workspaceId: "workspace", channelId: "channel" }))[0]
        ?.work,
    ).toEqual(card);
    const stream = await adapter.listGroupStream({
      workspaceId: "workspace",
      channelId: "channel",
    });
    expect(stream.items[0]?.post?.work).toEqual(card);
  });
});

describe("automation authors", () => {
  it("posts with the executor's ids, key, and automation, and reads the automation back", async () => {
    const requests: Request[] = [];
    const { adapter, loopback } = loopbackAdapter();
    loopback.seedChannel({ workspace: WORKSPACE, channelId: "channel", name: "Trip" });
    const recording = new ChatsLiveAdapter(
      {
        sendRequest: (request) => {
          requests.push(request);
          return loopback.sendRequest(request);
        },
        close: () => undefined,
      },
      WORKSPACE,
      { workspaceId: "workspace" },
    );
    const author = { kind: "automation" as const, displayName: "Stamp the finish date" };
    const started = await recording.startChannelThread({
      authorActorKey: null,
      workspaceId: "workspace",
      channelId: "channel",
      threadId: "thread-auto",
      messageId: "message-auto-1",
      idempotencyKey: "claim/step/post",
      automation: { automationId: "collection:object-tasks#stamp", chainDepth: 1 },
      author,
      authorOwnerDisplayName: "Ice",
      body: "Finished Book hotel",
    });
    expect(requests.at(-1)).toMatchObject({
      idempotencyKey: "claim/step/post",
      params: {
        threadId: "thread-auto",
        messageId: "message-auto-1",
        authorKind: "automation",
        authorOwnerDisplayName: "Ice",
        automation: { automationId: "collection:object-tasks#stamp", chainDepth: 1 },
      },
    });
    expect(started.message).toMatchObject({
      id: "message-auto-1",
      author,
      authorOwnerDisplayName: "Ice",
      automation: { automationId: "collection:object-tasks#stamp" },
    });
    const reply = await recording.sendMessage({
      authorActorKey: null,
      workspaceId: "workspace",
      threadId: "thread-auto",
      messageId: "message-auto-2",
      idempotencyKey: "claim/step2/post",
      automation: { automationId: "collection:object-tasks#stamp", chainDepth: 2 },
      author,
      body: "Again",
    });
    expect(requests.at(-1)).toMatchObject({
      idempotencyKey: "claim/step2/post",
      params: { messageId: "message-auto-2" },
    });
    expect(reply.automation).toEqual({ automationId: "collection:object-tasks#stamp" });
    expect(
      (await adapter.listMessages({ workspaceId: "workspace", threadId: "thread-auto" })).map(
        (message) => message.automation?.automationId,
      ),
    ).toEqual(["collection:object-tasks#stamp", "collection:object-tasks#stamp"]);
    const minted = await adapter.sendMessage({
      authorActorKey: null,
      workspaceId: "workspace",
      threadId: "thread-auto",
      author: { kind: "human", displayName: "Ice" },
      body: "Thanks",
    });
    expect(minted.id).toMatch(/^message-/u);
    expect(minted.automation).toBeUndefined();
  });

  it("refuses an automation author without its automation, and an automation on anyone else", async () => {
    const { adapter, loopback } = loopbackAdapter();
    loopback.seedChannel({ workspace: WORKSPACE, channelId: "channel", name: "Trip" });
    await expect(
      adapter.startChannelThread({
        authorActorKey: null,
        workspaceId: "workspace",
        channelId: "channel",
        author: { kind: "automation", displayName: "Stamp the finish date" },
        body: "Done",
      }),
    ).rejects.toThrow("invalid-input");
    await expect(
      adapter.startChannelThread({
        authorActorKey: null,
        workspaceId: "workspace",
        channelId: "channel",
        automation: { automationId: "collection:object-tasks#stamp", chainDepth: 1 },
        author: { kind: "human", displayName: "Ice" },
        body: "Done",
      }),
    ).rejects.toThrow("invalid-input");
    await expect(
      adapter.startChannelThread({
        authorActorKey: null,
        workspaceId: "workspace",
        channelId: "channel",
        automation: { automationId: "other:hello/triage", chainDepth: 1 },
        author: { kind: "automation", displayName: "Stamp the finish date" },
        body: "Done",
      }),
    ).rejects.toThrow("invalid-input");
  });
});

describe("loopback idempotency", () => {
  it("refuses a reused key whose message wakes other agents or names another author agent", async () => {
    const { adapter, loopback } = loopbackAdapter();
    loopback.seedChannel({ workspace: WORKSPACE, channelId: "channel", name: "Team" });
    const human = { kind: "human" as const, displayName: "Sam" };
    const agent = { kind: "agent" as const, displayName: "Nova" };
    const start = {
      authorActorKey: null,
      workspaceId: "workspace",
      channelId: "channel",
      threadId: "thread",
      messageId: "first",
      idempotencyKey: "start",
      author: human,
      body: "Hello",
    };
    await adapter.startChannelThread({ ...start, wakeAgentIds: ["codex", "nova", "codex"] });
    await expect(
      adapter.startChannelThread({ ...start, wakeAgentIds: ["codex", "nova"] }),
    ).resolves.toMatchObject({ message: { id: "first" } });
    await expect(adapter.startChannelThread({ ...start, wakeAgentIds: ["nova"] })).rejects.toThrow(
      "idempotency-key-reuse-mismatch",
    );
    // The engine checks the ids before it looks up a retry, so one id can't stand for two.
    await expect(
      adapter.startChannelThread({ ...start, wakeAgentIds: ["codex,nova"] }),
    ).rejects.toThrow("invalid-input");
    // A message wakes at most 64 agents.
    const crowd = Array.from({ length: 65 }, (_, index) => `agent-${index}`);
    await expect(
      adapter.startChannelThread({
        ...start,
        threadId: "crowd",
        messageId: "crowd",
        idempotencyKey: "crowd",
        wakeAgentIds: crowd,
      }),
    ).rejects.toThrow("invalid-input");
    const agentStart = {
      ...start,
      threadId: "agent-thread",
      messageId: "opened",
      idempotencyKey: "opened",
      author: agent,
      authorAgentId: "nova",
    };
    await adapter.startChannelThread(agentStart);
    await expect(
      adapter.startChannelThread({ ...agentStart, authorAgentId: "codex" }),
    ).rejects.toThrow("idempotency-key-reuse-mismatch");

    const send = {
      authorActorKey: null,
      workspaceId: "workspace",
      threadId: "thread",
      body: "Done",
    };
    await adapter.sendMessage({
      ...send,
      messageId: "named",
      idempotencyKey: "named",
      author: human,
      wakeAgentIds: ["nova"],
    });
    await expect(
      adapter.sendMessage({
        ...send,
        messageId: "named",
        idempotencyKey: "named",
        author: human,
        wakeAgentIds: ["codex"],
      }),
    ).rejects.toThrow("idempotency-key-reuse-mismatch");
    await adapter.sendMessage({
      ...send,
      messageId: "reply",
      idempotencyKey: "reply",
      author: agent,
      authorAgentId: "nova",
    });
    await expect(
      adapter.sendMessage({
        ...send,
        messageId: "reply",
        idempotencyKey: "reply",
        author: agent,
        authorAgentId: "codex",
      }),
    ).rejects.toThrow("idempotency-key-reuse-mismatch");
  });
});

describe("link authors", () => {
  it("cannot be written through either local write method", async () => {
    const { adapter, loopback } = loopbackAdapter();
    loopback.seedChannel({ workspace: WORKSPACE, channelId: "channel", name: "Trip" });
    const link = {
      kind: "link",
      displayName: "Guest",
      grantId: "grant-1",
      principalId: "principal-1",
    } as const;
    await expect(
      adapter.startChannelThread({
        authorActorKey: null,
        workspaceId: "workspace",
        channelId: "channel",
        // @ts-expect-error Only the relay writes a link author.
        author: link,
        body: "Hi",
      }),
    ).rejects.toThrow("invalid-sender");
    const { thread } = await adapter.startChannelThread({
      authorActorKey: null,
      workspaceId: "workspace",
      channelId: "channel",
      author: { kind: "human", displayName: "Ice" },
      body: "Hi",
    });
    await expect(
      adapter.sendMessage({
        authorActorKey: null,
        workspaceId: "workspace",
        threadId: thread.id,
        // @ts-expect-error Only the relay writes a link author.
        author: link,
        body: "Hi",
      }),
    ).rejects.toThrow("invalid-sender");
    expect(
      (await adapter.listMessages({ workspaceId: "workspace", threadId: thread.id })).map(
        (message) => message.author.kind,
      ),
    ).toEqual(["human"]);
  });
});

it("reads one conversation Links page without draining or accepting another workspace", async () => {
  const page = {
    versionId: "main",
    subject: { channelWireId: "wire" },
    entries: [],
    unchecked: [],
    complete: true,
    indexBuilding: false,
    mountsCovered: true,
    sharedChannelRowsUncovered: 0,
    nextCursor: "next",
  };
  const sendRequest = vi.fn(async (request: Request): Promise<Response> => ({
    id: request.id,
    result: page,
  }));
  const adapter = new ChatsLiveAdapter({ sendRequest, close() {} }, WORKSPACE, {
    workspaceId: "workspace",
  });
  expect(
    await adapter.linksPage({
      workspaceId: "workspace",
      channelWireId: "wire",
      scope: "scope",
      sharedChannelRowsUncovered: 2,
      cursor: "previous",
    }),
  ).toEqual(page);
  expect(sendRequest).toHaveBeenCalledTimes(1);
  expect(sendRequest.mock.calls[0]?.[0]).toMatchObject({
    method: CHATS_METHOD.conversationLinks,
    params: {
      channelWireId: "wire",
      scope: "scope",
      sharedChannelRowsUncovered: 2,
      cursor: "previous",
    },
  });
  await expect(
    adapter.linksPage({
      workspaceId: "other",
      channelWireId: "wire",
      scope: "scope",
      sharedChannelRowsUncovered: 0,
    }),
  ).rejects.toThrow();
  expect(sendRequest).toHaveBeenCalledTimes(1);
});
