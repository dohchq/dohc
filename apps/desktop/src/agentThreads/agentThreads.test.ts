import { afterEach, describe, expect, it, vi } from "vitest";
import { signalChatWrite } from "../workspaces/chatWriteSignals";
import { testAgent } from "../testing/agentSettings";
import { AgentsSettings } from "../settings/userSettings";
import { createAgentThreads, type AgentThreadsDependencies } from "./agentThreads";
import type { ForwardLedger, ForwardRow } from "./forwardLedger";
import type { PostNoticeInput } from "../notices/noticeStore";
import type { NoticeRow } from "../ipc/bridgeContract";
import { type T3CodeThreadState } from "./t3Code";
import type { T3CodeConnection } from "./t3CodeConnection";
import type { RoomWorkspace } from "../workspaces/room";

const WORKSPACE = "ws-1";
type Chats = AgentThreadsDependencies["chats"];
type Sent = Parameters<T3CodeConnection["forward"]>[0];

const { launch: _launch, ...unlaunched } = testAgent();
const thread = { tool: "t3-code" as const, id: "t3-thread-1" };
const chief = { ...unlaunched, name: "Chief", enabled: true, thread, workspaces: [WORKSPACE] };

function setup(
  agents: Record<string, unknown>,
  unread: string[] = ["m1"],
  cli: AgentThreadsDependencies["cli"] = { program: "dohc", notes: [] },
) {
  let settings = AgentsSettings.parse(agents);
  const sent: Sent[] = [];
  const order: string[] = [];
  const readers: unknown[] = [];
  const left = [...unread];
  const readUpTo = new Map<string, string>();
  // The chat the requests are in: the agent's own, until a test makes it a canvas's Room.
  const own = { id: "c", kind: "agent", name: "Chief", slug: "chief" };
  let channels: unknown[] = [own];
  let home: RoomWorkspace | null = null;
  let relisted = () => {};
  const chats = {
    listAgentRequestsPage: async (input: Parameters<Chats["listAgentRequestsPage"]>[0]) => {
      readers.push(input.reader);
      const upTo = readUpTo.get(JSON.stringify(input.reader)) ?? "";
      return {
        requests: left
          .filter((messageId) => messageId > upTo)
          .map((messageId, index) => ({
            threadId: "thread-a",
            messageId,
            channel: { id: "c", kind: "agent", name: "Chief", slug: "chief", purpose: "" },
            author: { kind: "human", displayName: "Ice" },
            body: `body of ${messageId}`,
            createdAtMs: index + 1,
          })),
        more: false,
      };
    },
    markThreadReadByAgent: async (input: Parameters<Chats["markThreadReadByAgent"]>[0]) => {
      order.push(`read ${input.upTo.messageId}`);
      readUpTo.set(JSON.stringify(input.reader), input.upTo.messageId);
    },
    getThread: async () => ({
      thread: { id: "thread-a", title: "Hello", lane: "chat", channelId: "c" },
      channel: { kind: "agent", agentId: "chief" },
      messageCount: 4,
    }),
    listMessagesPage: async () => ({ messages: replies, nextAfterMessageOrder: null }),
    listChannels: async () => channels,
    getChannelWireId: async () => null,
  } as unknown as Chats;
  const replies: Array<{ authorAgentId?: string }> = [];
  const tool: { state: T3CodeThreadState } = {
    state: {
      title: "Chief",
      working: true,
      activeRunId: null,
      waitingOnPerson: false,
      questionId: null,
      closed: false,
      runs: [],
    },
  };
  let saved: ForwardRow[] = [];
  const ledger: ForwardLedger = {
    list: async () => [...saved],
    put: async (row) => {
      saved = [
        ...saved.filter(
          (other) =>
            !(
              other.workspaceId === row.workspaceId &&
              other.agentId === row.agentId &&
              other.chatThreadId === row.chatThreadId
            ),
        ),
        row,
      ];
    },
    remove: async (row) => {
      saved = saved.filter((other) => other.messageId !== row.messageId);
    },
    removeWhere: async (match) => {
      saved = saved.filter((row) => !match(row));
    },
  };
  const lineChanges: string[] = [];
  const forward = vi.fn(async (input: Sent): Promise<{ runId: string | null } | "held" | void> => {
    order.push(
      `sent ${input.forwardId.startsWith("dohc-intro-") ? "intro" : input.forwardId.startsWith("dohc-workspace-") ? "workspace" : input.forwardId.startsWith("remind-") ? "reminder" : "message"}`,
    );
    sent.push(input);
    return { runId: `run-${sent.length}` };
  });
  const forget = vi.fn(async () => {});
  const posts: PostNoticeInput[] = [];
  const withdrawn: string[] = [];
  const listed: NoticeRow[] = [];
  const unreadable = new Set<string>();
  let held: Promise<void> | null = null;
  const hasCanvasThreads = vi.fn(async () => false);
  const agentThreads = createAgentThreads({
    hasCanvasThreads,
    cli,
    t3Code: {
      forward,
      forget,
      thread: async (threadId: string) => {
        if (unreadable.has(threadId)) throw new Error("T3 Code is not answering.");
        return tool.state;
      },
      run: async (_threadId: string, runId: string) =>
        tool.state.runs.find((entry) => entry.id === runId)?.state ?? "in-line",
    } as unknown as T3CodeConnection,
    chats,
    ledger,
    onLines: (workspaceId) => void lineChanges.push(workspaceId),
    nowMs: () => 9_000,
    readSettings: async () => {
      await held;
      return { agents: settings };
    },
    notices: {
      postNotice: async (input) => void posts.push(input),
      withdraw: async (noticeId) => void withdrawn.push(noticeId),
      list: async () => ({ account: null, notices: listed }),
    },
    workspace: (workspaceId) =>
      workspaceId === WORKSPACE
        ? { name: "Launch", requesters: ["account-1"], unattributedCounts: true }
        : null,
    roomHome: (workspaceId) => (workspaceId === WORKSPACE ? home : null),
    relistRoom: () => relisted(),
    onProblem: () => {},
  });
  return {
    agentThreads,
    hasCanvasThreads,
    sent,
    order,
    readers,
    forget,
    replies,
    tool,
    lineChanges,
    posts,
    withdrawn,
    listed,
    unreadable,
    holdSettings: () => {
      let release = () => {};
      held = new Promise((resolve) => (release = resolve));
      return () => {
        held = null;
        release();
      };
    },
    rows: () => saved,
    save: (next: Record<string, unknown>) => {
      settings = AgentsSettings.parse(next);
    },
    // The requests' chat is a canvas's Room, in a synced home this computer
    // has listed with `grants`, or not yet listed. `pulled` when a pull has
    // overlapped that listing.
    inRoom: (grants: unknown[] | null, pulled = false) => {
      channels = [
        {
          id: "c",
          kind: "channel",
          type: "chat",
          name: "Fair",
          folderPath: "canvas-1b2c3d4e-5f60-4a71-8b92-a3b4c5d6e7f8",
          wireId: "channel_wire_fair",
        },
      ];
      home = {
        remote: { serverUrl: "https://relay.test", ownerUserId: "account-1" },
        roster:
          grants === null
            ? { listing: null, checkedAtMs: null, freshness: "unknown" }
            : {
                listing: { grants, links: [], formerGrants: [], endedGrants: [] },
                checkedAtMs: 1,
                freshness: "fresh",
                ...(pulled && { pulled: true }),
              },
      } as RoomWorkspace;
    },
    // The requests' chat is the Room of a canvas this computer received. The
    // view's copy of its channel records no folder.
    received: () => {
      channels = [
        { id: "c", kind: "channel", type: "chat", name: "Fair", wireId: "channel_wire_fair" },
      ];
      home = {
        shareView: {
          shareId: "share-canvas",
          grantedSelector: {
            paths: ["canvas-1b2c3d4e-5f60-4a71-8b92-a3b4c5d6e7f8"],
            versionId: null,
            access: "comment",
          },
        },
        roster: null,
      } as unknown as RoomWorkspace;
    },
    // What a new listing of the home's shares does, once asked for.
    onRelist: (listing: () => void) => {
      relisted = listing;
    },
    // Whether the home's chats list the requests' chat.
    chatListed: (listed: boolean) => {
      channels = listed ? [own] : [];
    },
    arrive: (messageId: string) => {
      left.push(messageId);
      signalChatWrite(WORKSPACE);
    },
  };
}

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});
const started = <T extends { agentThreads: { stop(): void } }>(made: T): T => {
  stops.push(() => made.agentThreads.stop());
  return made;
};
const settled = () => new Promise((resolve) => setImmediate(resolve));
const isMessage = (input: Sent) => !/^(dohc-intro-|dohc-workspace-|remind-)/.test(input.forwardId);

describe("agent threads", () => {
  it("forwards nothing from a canvas's Room until dohc knows the canvas is private", async () => {
    const { agentThreads, order, inRoom, arrive } = started(setup({ chief }, []));
    const messages = () => order.filter((step) => step === "sent message");
    inRoom(null);
    agentThreads.watch(WORKSPACE);
    arrive("m1");
    await settled();
    await settled();
    expect(messages()).toEqual([]);

    inRoom([]);
    arrive("m2");
    await vi.waitFor(() => expect(messages()).toHaveLength(2));
  });

  it("forwards nothing from a chat dohc can't find among the home's chats", async () => {
    const { agentThreads, order, chatListed, arrive } = started(setup({ chief }, []));
    const messages = () => order.filter((step) => step === "sent message");
    chatListed(false);
    agentThreads.watch(WORKSPACE);
    arrive("m1");
    for (let turn = 0; turn < 5; turn++) await settled();
    expect(messages()).toEqual([]);

    chatListed(true);
    arrive("m2");
    await vi.waitFor(() => expect(messages()).not.toEqual([]));
  });

  it("forwards what waited in a canvas's Room once a listing it asked for finds it private", async () => {
    const { agentThreads, order, inRoom, arrive, onRelist } = started(setup({ chief }, []));
    const messages = () => order.filter((step) => step === "sent message");
    inRoom(null);
    // As in the app: the listing ends later, and its answer wakes the chats.
    onRelist(() =>
      setImmediate(() => {
        inRoom([]);
        signalChatWrite(WORKSPACE);
      }),
    );
    agentThreads.watch(WORKSPACE);
    arrive("m1");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
  });

  it("sets aside what waited in a canvas's Room when its agent connects, whatever its sharing then", async () => {
    const made = started(setup({}, ["m1"]));
    const { agentThreads, sent, inRoom, save } = made;
    inRoom(null);
    await agentThreads.connect(WORKSPACE, { id: "chief", name: "Chief", thread });
    save({ chief });
    inRoom([]);
    agentThreads.watch(WORKSPACE);
    made.arrive("m2");
    await vi.waitFor(() => expect(sent.filter(isMessage)).toHaveLength(1));
    await settled();
    expect(sent.filter(isMessage).map((input) => input.message)).toEqual([
      expect.stringContaining("body of m2"),
    ]);
  });

  it("waits to remind a thread of work in a Room after a pull, and reminds it once a listing finds the Room private", async () => {
    const { agentThreads, order, tool, inRoom, rows } = started(setup({ chief }));
    inRoom([]);
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(order).toContain("sent message"));
    tool.state = {
      ...tool.state,
      working: false,
      runs: [{ id: "run-1", state: "ended", requestedAtMs: 1, startedAtMs: 2, endedAtMs: 3 }],
    };
    inRoom([], true);
    agentThreads.look(WORKSPACE);
    for (let turn = 0; turn < 5; turn++) await settled();
    expect(order).not.toContain("sent reminder");
    expect(rows()).toHaveLength(1);

    inRoom([]);
    agentThreads.look(WORKSPACE);
    await vi.waitFor(() => expect(order).toContain("sent reminder"));
    agentThreads.look(WORKSPACE);
    for (let turn = 0; turn < 5; turn++) await settled();
    expect(order.filter((entry) => entry === "sent reminder")).toHaveLength(1);
  });

  it("reminds no thread of work from a canvas's Room once the canvas is shared", async () => {
    // In a Room that stays private, the same silence brings a reminder.
    for (const shared of [false, true]) {
      const { agentThreads, order, tool, inRoom } = started(setup({ chief }));
      inRoom([]);
      agentThreads.watch(WORKSPACE);
      await vi.waitFor(() => expect(order).toContain("sent message"));
      tool.state = {
        ...tool.state,
        working: false,
        runs: [{ id: "run-1", state: "ended", requestedAtMs: 1, startedAtMs: 2, endedAtMs: 3 }],
      };
      if (shared) inRoom([{ status: "active", selector: { kind: "workspace" } }]);
      agentThreads.look(WORKSPACE);
      if (!shared) await vi.waitFor(() => expect(order).toContain("sent reminder"));
      else {
        for (let turn = 0; turn < 5; turn++) await settled();
        expect(order).not.toContain("sent reminder");
      }
    }
  });

  it("forwards nothing from a received canvas's Room", async () => {
    const { agentThreads, order, received, arrive } = started(setup({ chief }, []));
    const messages = () => order.filter((step) => step === "sent message");
    received();
    agentThreads.watch(WORKSPACE);
    arrive("m1");
    for (let turn = 0; turn < 5; turn++) await settled();
    expect(messages()).toEqual([]);
  });
});

it("keeps the T3 sign-in across workspace opens until the last canvas link is removed", async () => {
  const { agentThreads, forget, hasCanvasThreads } = started(setup({}, []));
  hasCanvasThreads.mockResolvedValue(true);
  agentThreads.watch(WORKSPACE);
  await settled();
  expect(hasCanvasThreads).toHaveBeenCalled();
  expect(forget).not.toHaveBeenCalled();
  hasCanvasThreads.mockResolvedValue(false);
  agentThreads.canvasLinksChanged();
  await settled();
  expect(forget).toHaveBeenCalledOnce();
});

it("gives what a Room agent's thread waits on, under its Notice's id, and says when it can't know", async () => {
  const made = started(setup({ chief }));
  const { agentThreads, order, tool, posts, unreadable } = made;
  agentThreads.watch(WORKSPACE);
  await vi.waitFor(() => expect(order).toContain("sent message"));
  const look = async () => {
    agentThreads.look(WORKSPACE);
    for (let turn = 0; turn < 5; turn++) await settled();
    return agentThreads.waits(WORKSPACE);
  };
  expect(await look()).toEqual({ waiting: [], complete: true });
  expect(await agentThreads.roomThreads()).toEqual({
    following: new Map([[thread.id, expect.any(Number)]]),
    telling: new Set(),
  });

  // An approval waits. The Room posts no Notice of it, and it is answered in T3 Code.
  tool.state = { ...tool.state, waitingOnPerson: true, waitingItemId: "item-1" };
  const approval = await look();
  expect(approval).toMatchObject({
    waiting: [{ title: "Chief", requestId: null, toolThreadId: thread.id }],
    complete: true,
  });
  expect((await agentThreads.roomThreads()).telling).toEqual(new Set());
  expect(posts).toEqual([]);

  tool.state = { ...tool.state, questionId: "q-1" };
  const question = await look();
  expect(question.waiting).toEqual([
    {
      id: posts[0]!.noticeId,
      source: { from: "room", chatThreadId: "thread-a", agentId: "chief" },
      title: "Chief",
      requestId: "q-1",
      sinceMs: 9_000,
      toolThreadId: thread.id,
    },
  ]);
  expect(question.waiting[0]!.id).not.toBe(approval.waiting[0]!.id);
  expect((await agentThreads.roomThreads()).telling).toEqual(new Set(["q-1"]));
  expect((await agentThreads.waits("another-home")).waiting).toEqual([]);

  unreadable.add(thread.id);
  expect(await look()).toMatchObject({ waiting: [{ requestId: "q-1" }], complete: false });
});
