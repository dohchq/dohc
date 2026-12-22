// Every test here but the last checks an engine rule, so it runs against the
// real engine. CI requires the binary (DOHC_REQUIRE_ENGINE_E2E=1).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { requireEngineBinaryOrSkip } from "../../../../apps/desktop/src/testing/engineBinary";
import type { Request, Response } from "../protocol";
import { CHATS_METHOD } from "./chatsWireContract";
import { ChatsLiveAdapter } from "./chatsLiveAdapter";
import { ScriptedTransport } from "../testing/scriptedTransport";
import {
  RealEngine,
  REAL_ENGINE_TEST_TIMEOUT_MS,
  type RealEngineWorkspace,
} from "../testing/realEngine";

const binary = requireEngineBinaryOrSkip();
let engine: RealEngine | null = null;
const opened: RealEngineWorkspace[] = [];

beforeAll(async () => {
  if (!binary.missing) engine = await RealEngine.start(binary.require());
}, REAL_ENGINE_TEST_TIMEOUT_MS);
afterEach(async () => {
  await Promise.all(opened.splice(0).map((workspace) => workspace.close()));
});
afterAll(async () => await engine?.stop());

function engineIt(name: string, test: () => Promise<void>) {
  it.skipIf(binary.missing)(name, test, REAL_ENGINE_TEST_TIMEOUT_MS);
}

/** An adapter on a fresh real-engine workspace, and the transport that records its requests. */
async function engineSession(): Promise<{
  adapter: ChatsLiveAdapter;
  transport: ScriptedTransport;
}> {
  if (engine === null) throw new Error("The real engine did not start.");
  const workspace = await engine.open();
  opened.push(workspace);
  const transport = new ScriptedTransport(workspace.client);
  let nextId = 0;
  const adapter = new ChatsLiveAdapter(transport, workspace.workspace, {
    workspaceId: "workspace",
    createId: (kind) => `${kind}-${++nextId}`,
  });
  return { adapter, transport };
}

async function engineAdapter(): Promise<ChatsLiveAdapter> {
  return (await engineSession()).adapter;
}

async function channel(adapter: ChatsLiveAdapter, name: string): Promise<string> {
  return (await adapter.createChannel({ workspaceId: "workspace", name })).channelId;
}

// The reader scenarios mirror the engine's tests in chats_agent_state.rs.
function unnamed(requesters: string[], unattributedCounts: boolean) {
  return { kind: "unnamed" as const, requesters, unattributedCounts };
}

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

async function readerFixture() {
  const adapter = await engineAdapter();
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
  return { adapter, post };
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

// Sorted: posts in the same millisecond tie, and these tests check which
// requests an agent sees, not their order.
async function requestIds(
  adapter: ChatsLiveAdapter,
  reader: ReturnType<typeof unnamed> | ReturnType<typeof terminal>,
) {
  return (await adapter.listAgentUnreadRequests("workspace", reader))
    .map((row) => row.messageId)
    .sort();
}

describe("ChatsLiveAdapter", () => {
  engineIt(
    "reads an agent you run's chat, mentions, and threads it posted in, for its person only",
    async () => {
      const { adapter, post } = await readerFixture();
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
        "ask @terminal",
        "dm-ask",
        "other @terminal",
        "reply",
      ]);
      expect(await requestIds(adapter, unnamed(["ada"], true))).toEqual([]);
    },
  );

  engineIt("asks an agent you run only with its person's posts", async () => {
    const { adapter, post } = await readerFixture();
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

  engineIt("asks an unnamed agent only with its person's posts", async () => {
    const { adapter, post } = await readerFixture();
    const { channel } = await agentChats(adapter);
    await post(channel, "asks", "@agent mine", { userId: "me" });
    await post(channel, "asks", "@agent theirs", { userId: "other" });
    await post(channel, "asks", "@agent no-account", { userId: null });
    await post(channel, "asks", "@agent from-cli", { userId: "me", origin: "cli" });
    await post(channel, "posted", "hello", { kind: "agent" });
    await post(channel, "posted", "their-reply", { userId: "other" });
    await post(channel, "posted", "my-reply", { userId: "me" });

    expect(await requestIds(adapter, unnamed(["me"], false))).toEqual(["@agent mine", "my-reply"]);
    expect(await requestIds(adapter, unnamed(["me"], true))).toEqual([
      "@agent mine",
      "@agent no-account",
      "my-reply",
    ]);
    // A thread is unread for it while its latest post is its person's.
    const unread = await adapter.listAgentUnreadThreads("workspace", unnamed(["me"], false));
    expect(unread.map((thread) => thread.id)).toEqual(["posted"]);
  });

  engineIt("cuts a requests page at the engine's 256 KiB and continues after it", async () => {
    const { adapter } = await readerFixture();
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

  engineIt("rejects a replicated follow whose verified owner does not match", async () => {
    const adapter = await engineAdapter();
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

  engineIt("rejects non-tracked bookmark destination paths before projection", async () => {
    const adapter = await engineAdapter();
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
  engineIt(
    "rides on its message, and the thread's Work card follows the newest report",
    async () => {
      const adapter = await engineAdapter();
      const channelId = await channel(adapter, "Team");
      const agent = { kind: "agent" as const, displayName: "Nova" };
      const started = await adapter.startChannelThread({
        authorActorKey: null,
        workspaceId: "workspace",
        channelId,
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
        (await adapter.listChannelThreads({ workspaceId: "workspace", channelId }))[0]?.work,
      ).toEqual(card);
      const stream = await adapter.listGroupStream({
        workspaceId: "workspace",
        channelId,
      });
      expect(stream.items[0]?.post?.work).toEqual(card);
    },
  );
});

describe("automation authors", () => {
  engineIt(
    "posts with the executor's ids, key, and automation, and reads the automation back",
    async () => {
      const { adapter, transport } = await engineSession();
      const channelId = await channel(adapter, "Trip");
      const author = { kind: "automation" as const, displayName: "Stamp the finish date" };
      const started = await adapter.startChannelThread({
        authorActorKey: null,
        workspaceId: "workspace",
        channelId,
        threadId: "thread-auto",
        messageId: "message-auto-1",
        idempotencyKey: "claim/step/post",
        automation: { automationId: "collection:object-tasks#stamp", chainDepth: 1 },
        author,
        authorOwnerDisplayName: "Ice",
        body: "Finished Book hotel",
      });
      expect(transport.requests.at(-1)).toMatchObject({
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
      const reply = await adapter.sendMessage({
        authorActorKey: null,
        workspaceId: "workspace",
        threadId: "thread-auto",
        messageId: "message-auto-2",
        idempotencyKey: "claim/step2/post",
        automation: { automationId: "collection:object-tasks#stamp", chainDepth: 2 },
        author,
        body: "Again",
      });
      expect(transport.requests.at(-1)).toMatchObject({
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
    },
  );

  engineIt(
    "refuses an automation author without its automation, and an automation on anyone else",
    async () => {
      const adapter = await engineAdapter();
      const channelId = await channel(adapter, "Trip");
      await expect(
        adapter.startChannelThread({
          authorActorKey: null,
          workspaceId: "workspace",
          channelId,
          author: { kind: "automation", displayName: "Stamp the finish date" },
          body: "Done",
        }),
      ).rejects.toThrow("invalid-input");
      await expect(
        adapter.startChannelThread({
          authorActorKey: null,
          workspaceId: "workspace",
          channelId,
          automation: { automationId: "collection:object-tasks#stamp", chainDepth: 1 },
          author: { kind: "human", displayName: "Ice" },
          body: "Done",
        }),
      ).rejects.toThrow("invalid-input");
      await expect(
        adapter.startChannelThread({
          authorActorKey: null,
          workspaceId: "workspace",
          channelId,
          automation: { automationId: "other:hello/triage", chainDepth: 1 },
          author: { kind: "automation", displayName: "Stamp the finish date" },
          body: "Done",
        }),
      ).rejects.toThrow("invalid-input");
    },
  );
});

describe("idempotency", () => {
  engineIt(
    "refuses a reused key whose message wakes other agents or names another author agent",
    async () => {
      const adapter = await engineAdapter();
      const channelId = await channel(adapter, "Team");
      const human = { kind: "human" as const, displayName: "Sam" };
      const agent = { kind: "agent" as const, displayName: "Nova" };
      const start = {
        authorActorKey: null,
        workspaceId: "workspace",
        channelId,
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
      await expect(
        adapter.startChannelThread({ ...start, wakeAgentIds: ["nova"] }),
      ).rejects.toThrow("idempotency-key-reuse-mismatch");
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
    },
  );
});

describe("link authors", () => {
  engineIt("cannot be written through either local write method", async () => {
    const adapter = await engineAdapter();
    const channelId = await channel(adapter, "Trip");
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
        channelId,
        // @ts-expect-error Only the relay writes a link author.
        author: link,
        body: "Hi",
      }),
    ).rejects.toThrow("only the relay writes a link message");
    const { thread } = await adapter.startChannelThread({
      authorActorKey: null,
      workspaceId: "workspace",
      channelId,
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
    ).rejects.toThrow("only the relay writes a link message");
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
  const adapter = new ChatsLiveAdapter({ sendRequest, close() {} }, "ws-handle", {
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
