import { afterEach, describe, expect, it, vi } from "vitest";
import { signalChatWrite } from "../workspaces/chatWriteSignals";
import { testAgent } from "../testing/agentSettings";
import { AgentsSettings } from "../settings/userSettings";
import { createAgentThreads, type AgentThreadsDependencies } from "./agentThreads";
import type { ForwardLedger, ForwardRow } from "./forwardLedger";
import type { PostNoticeInput } from "../notices/noticeStore";
import type { NoticeRow } from "../ipc/bridgeContract";
import { T3CodeError, type T3CodeThreadState } from "./t3Code";
import type { T3CodeConnection } from "./t3CodeConnection";

const WORKSPACE = "ws-1";
type Chats = AgentThreadsDependencies["chats"];
type Sent = Parameters<T3CodeConnection["forward"]>[0];

const { launch: _launch, ...unlaunched } = testAgent();
const thread = { tool: "t3-code" as const, id: "t3-thread-1" };
const chief = { ...unlaunched, name: "Chief", enabled: true, thread, workspaces: [WORKSPACE] };

const otherThread = (id: string) => ({ ...thread, id });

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
      thread: { id: "thread-a", title: "Hello" },
      channel: { kind: "agent", agentId: "chief" },
      messageCount: 4,
    }),
    listMessagesPage: async () => ({ messages: replies, nextAfterMessageOrder: null }),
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
  const forward = vi.fn(async (input: Sent): Promise<{ runId: string | null } | void> => {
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
  const agentThreads = createAgentThreads({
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
    onProblem: () => {},
  });
  return {
    agentThreads,
    sent,
    order,
    readers,
    forward,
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

describe("agent threads", () => {
  it("forwards a watched workspace's messages to each agent that serves it, as that agent reads", async () => {
    const { agentThreads, sent, readers } = started(
      setup({
        chief,
        elsewhere: {
          ...chief,
          name: "Elsewhere",
          thread: otherThread("t3-thread-2"),
          workspaces: ["ws-2"],
        },
        paused: { ...chief, name: "Paused", thread: otherThread("t3-thread-3"), enabled: false },
        started: testAgent({ name: "Started", enabled: true }),
      }),
    );

    agentThreads.watch(WORKSPACE);

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    // With no busy choice in Settings, a message in the agent's own chat goes right away.
    expect(sent[0]).toMatchObject({ threadId: "t3-thread-1", how: "steer" });
    expect(sent[0]!.message).toContain("--workspace ws-1 --agent-id chief");
    expect(readers[0]).toEqual({
      kind: "connected",
      agentId: "chief",
      handle: "Chief",
      requesters: ["account-1"],
      unattributedCounts: true,
    });
  });

  it("stops forwarding to an agent turned off in Settings, and starts again when it is on", async () => {
    const { agentThreads, sent, save, arrive } = started(setup({ chief }, []));
    agentThreads.watch(WORKSPACE);

    save({ chief: { ...chief, enabled: false } });
    agentThreads.settingsChanged();
    arrive("m1");
    await settled();
    expect(sent).toEqual([]);

    save({ chief });
    agentThreads.settingsChanged();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  it("does not connect a thread T3 Code will not let dohc message, or a workspace that is gone", async () => {
    const { agentThreads, forward } = started(setup({}, []));
    const refused = new T3CodeError("needs-more-access", "This thread runs with more access.");
    forward.mockRejectedValueOnce(refused);

    await expect(
      agentThreads.connect(WORKSPACE, { id: "chief", name: "Chief", thread }),
    ).rejects.toBe(refused);
    await expect(
      agentThreads.connect("ws-gone", { id: "chief", name: "Chief", thread }),
    ).rejects.toThrow("no longer has this workspace");
  });

  it("drops dohc's sign-in when the last agent with a thread is removed", async () => {
    const { agentThreads, forget, save } = started(
      setup({ chief, other: { ...chief, name: "Other", thread: otherThread("t3-thread-2") } }, []),
    );
    agentThreads.watch(WORKSPACE);
    await settled();

    save({ chief });
    agentThreads.settingsChanged();
    await settled();
    expect(forget).not.toHaveBeenCalled();

    save({ started: testAgent({ name: "Started" }) });
    agentThreads.settingsChanged();
    await vi.waitFor(() => expect(forget).toHaveBeenCalledTimes(1));

    agentThreads.settingsChanged();
    await settled();
    expect(forget).toHaveBeenCalledTimes(1);
  });

  const working = [
    {
      id: "run-1",
      state: "working" as const,
      requestedAtMs: 100,
      startedAtMs: 200,
      endedAtMs: null,
    },
  ];

  it("puts a thread's question in Notices on this computer, and takes it back once answered", async () => {
    const { agentThreads, tool, posts, withdrawn } = started(setup({ chief }));
    tool.state = { ...tool.state, waitingOnPerson: true, questionId: "q-1", runs: working };

    agentThreads.watch(WORKSPACE);

    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      workspaceId: WORKSPACE,
      noticeId: expect.stringMatching(/^agent-waiting:chief:[0-9a-f]{40}$/),
      kind: "agent-run",
      title: "Chief is waiting for your answer",
      body: "",
      target: { thread: "thread-a" },
      onlyHere: true,
    });

    tool.state = { ...tool.state, waitingOnPerson: false, questionId: null };
    agentThreads.look(WORKSPACE);

    await vi.waitFor(() => expect(withdrawn).toEqual([posts[0]!.noticeId]));
    expect(posts).toHaveLength(1);
  });

  it("puts nothing in Notices while the thread waits on an approval", async () => {
    const { agentThreads, tool, posts } = started(setup({ chief }));
    tool.state = { ...tool.state, waitingOnPerson: true, questionId: null, runs: working };

    agentThreads.watch(WORKSPACE);

    await vi.waitFor(() =>
      expect(agentThreads.lines(WORKSPACE)).toMatchObject([{ state: "waiting-in-tool" }]),
    );
    await settled();
    expect(posts).toEqual([]);
  });

  it("reminds the thread once, in its own words for that chat thread, when its work ends in silence", async () => {
    const { agentThreads, sent, tool, order } = started(setup({ chief }));
    tool.state = {
      ...tool.state,
      working: false,
      runs: [{ id: "run-1", state: "ended", requestedAtMs: 100, startedAtMs: 200, endedAtMs: 300 }],
    };

    agentThreads.watch(WORKSPACE);

    await vi.waitFor(() => expect(order).toEqual(["sent message", "read m1", "sent reminder"]));
    expect(sent[1]).toMatchObject({ threadId: "t3-thread-1", how: "line" });
    expect(sent[1]!.message).toContain('you finished without replying in chat thread "Hello"');
    expect(sent[1]!.message).toContain("chat reply th_a --workspace ws-1 --agent-id chief -");
  });

  it("forgets a workspace's lines when the workspace leaves this computer", async () => {
    const { agentThreads, tool, rows } = started(setup({ chief }));
    tool.state = {
      ...tool.state,
      runs: [
        { id: "run-1", state: "working", requestedAtMs: 100, startedAtMs: 200, endedAtMs: null },
      ],
    };
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(agentThreads.lines(WORKSPACE)).toHaveLength(1));

    agentThreads.unwatch(WORKSPACE);

    await vi.waitFor(() => expect(rows()).toEqual([]));
    expect(agentThreads.lines(WORKSPACE)).toEqual([]);
  });

  it("forwards nothing after it stops", async () => {
    const { agentThreads, sent, arrive } = setup({ chief }, []);
    agentThreads.watch(WORKSPACE);
    agentThreads.stop();

    arrive("m1");
    await settled();

    expect(sent).toEqual([]);
  });
});
