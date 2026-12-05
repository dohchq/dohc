import { afterEach, describe, expect, it, vi } from "vitest";
import { signalChatWrite } from "../workspaces/chatWriteSignals";
import { testAgent } from "../testing/agentSettings";
import { AgentsSettings } from "../settings/userSettings";
import {
  createAgentThreads,
  forwardProblemWords,
  type AgentThreadsDependencies,
} from "./agentThreads";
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

  it("forwards what a chat write brings, with the note and the busy choice from Settings", async () => {
    const { agentThreads, sent, arrive } = started(
      setup({ chief: { ...chief, whileBusy: "steer", note: "Post decisions here." } }, []),
    );
    agentThreads.watch(WORKSPACE);

    arrive("m7");

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.how).toBe("steer");
    expect(sent[0]!.message).toContain('Note from "Ice": Post decisions here.');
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

  it("connects a thread: sets the backlog aside, then introduces dohc", async () => {
    const { agentThreads, order, sent } = started(setup({}, ["m1", "m2"]));

    await agentThreads.connect(WORKSPACE, { id: "chief", name: "Chief", thread });

    expect(order).toEqual(["read m2", "sent intro"]);
    expect(sent[0]).toMatchObject({ threadId: "t3-thread-1", how: "line" });
    expect(sent[0]!.message).toContain('their agent "Chief"');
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

  it("drops a sign-in no agent needs when dohc starts, and keeps one a person just allowed", async () => {
    const { agentThreads, forget } = started(setup({}, []));

    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(forget).toHaveBeenCalledTimes(1));

    // The person allows dohc, and a setting is saved before they add the agent.
    agentThreads.watch("ws-other");
    agentThreads.settingsChanged();
    await settled();
    expect(forget).toHaveBeenCalledTimes(1);
  });

  it("lets no older look at the agents overwrite a newer one", async () => {
    const { agentThreads, forget, save } = started(setup({ chief }, []));
    agentThreads.watch(WORKSPACE);
    await settled();
    // The drop for the removed agent is still going when the agent comes back.
    let release!: () => void;
    forget.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    save({});
    agentThreads.settingsChanged();
    await vi.waitFor(() => expect(forget).toHaveBeenCalledTimes(1));
    save({ chief });
    agentThreads.settingsChanged();
    release();
    await settled();

    save({});
    agentThreads.settingsChanged();

    await vi.waitFor(() => expect(forget).toHaveBeenCalledTimes(2));
  });

  it("connects nothing when dohc cannot name its program in a command", async () => {
    const { agentThreads, forward, order } = started(
      setup({}, ["m1"], { program: null, refused: "&", notes: [] }),
    );

    await expect(
      agentThreads.connect(WORKSPACE, { id: "chief", name: "Chief", thread }),
    ).rejects.toThrow(
      `dohc cannot connect a thread from where it is installed. The path of its folder has "&", which a command cannot carry safely. Install dohc in a folder whose path has none.`,
    );

    expect(forward).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it("forwards nothing for a workspace that left this computer, and tries again only for one it watches", async () => {
    const { agentThreads, sent, arrive } = started(setup({ chief }, []));
    agentThreads.watch(WORKSPACE);
    await settled();

    agentThreads.unwatch(WORKSPACE);
    arrive("m1");
    agentThreads.retry(WORKSPACE);
    agentThreads.settingsChanged();
    await settled();
    expect(sent).toEqual([]);

    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  it("shows what the thread is doing with a forwarded message, until the agent replies", async () => {
    const { agentThreads, sent, tool, replies, rows, lineChanges } = started(setup({ chief }));
    tool.state = {
      ...tool.state,
      runs: [
        { id: "run-1", state: "working", requestedAtMs: 100, startedAtMs: 200, endedAtMs: null },
      ],
    };

    agentThreads.watch(WORKSPACE);

    await vi.waitFor(() =>
      expect(agentThreads.lines(WORKSPACE)).toEqual([
        // The run began before the message went, so its time counts from the message.
        {
          agentId: "chief",
          chatThreadId: "thread-a",
          state: "working",
          sinceMs: 9_000,
          forwardedAtMs: 9_000,
          questionId: null,
          threadWaiting: false,
        },
      ]),
    );
    expect(sent).toHaveLength(1);
    expect(rows()).toMatchObject([
      {
        workspaceId: WORKSPACE,
        agentId: "chief",
        chatThreadId: "thread-a",
        toolThreadId: "t3-thread-1",
        messageId: "m1",
        afterOrder: 3,
        forwardedAtMs: 9_000,
        runId: "run-1",
      },
    ]);
    expect(lineChanges).toContain(WORKSPACE);

    replies.push({ authorAgentId: "chief" });
    signalChatWrite(WORKSPACE);
    await vi.waitFor(() => expect(agentThreads.lines(WORKSPACE)).toEqual([]));
    expect(rows()).toEqual([]);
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

  it("puts in Notices the question a message waits in line behind", async () => {
    const { agentThreads, tool, posts } = started(setup({ chief }));
    tool.state = { ...tool.state, waitingOnPerson: true, questionId: "q-1", runs: [] };

    agentThreads.watch(WORKSPACE);

    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(agentThreads.lines(WORKSPACE)).toMatchObject([{ state: "in-line", questionId: "q-1" }]);
  });

  it("keeps a question's row while a newer message in its chat waits for its first look", async () => {
    const { agentThreads, tool, posts, withdrawn, sent, arrive } = started(setup({ chief }));
    tool.state = { ...tool.state, waitingOnPerson: true, questionId: "q-1", runs: working };
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(posts).toHaveLength(1));

    arrive("m2");

    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await vi.waitFor(() =>
      expect(agentThreads.lines(WORKSPACE)).toMatchObject([{ questionId: "q-1" }]),
    );
    await settled();
    expect(withdrawn).toEqual([]);
    expect(posts).toHaveLength(1);
  });

  it("takes back a question's row when the agent replies before a newer message in its chat gets a line", async () => {
    const { agentThreads, tool, posts, withdrawn, sent, replies, arrive } = started(
      setup({ chief }),
    );
    tool.state = { ...tool.state, waitingOnPerson: true, questionId: "q-1", runs: working };
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    Object.defineProperty(tool, "state", {
      get: () => {
        throw new Error("T3 Code is not answering.");
      },
    });

    arrive("m2");
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await vi.waitFor(() => expect(agentThreads.lines(WORKSPACE)).toEqual([]));
    await settled();
    expect(withdrawn).toEqual([]);

    replies.push({ authorAgentId: "chief" });
    signalChatWrite(WORKSPACE);
    await vi.waitFor(() => expect(withdrawn).toHaveLength(1));
  });

  it("takes back a removed agent's question while another agent's message in its chat waits for its first look", async () => {
    const scout = { ...chief, name: "Scout", thread: otherThread("t3-thread-2") };
    const { agentThreads, tool, posts, withdrawn, sent, unreadable, save } = started(
      setup({ chief, scout }),
    );
    unreadable.add("t3-thread-2");
    tool.state = { ...tool.state, waitingOnPerson: true, questionId: "q-1", runs: working };
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(sent.map((input) => input.threadId)).toEqual(["t3-thread-1", "t3-thread-2"]);

    save({ scout });
    agentThreads.settingsChanged();

    await vi.waitFor(() => expect(withdrawn).toEqual([posts[0]!.noticeId]));
  });

  it("after a restart, keeps the row of a question that still waits and takes back one that ended", async () => {
    const before = started(setup({ chief }));
    before.tool.state = {
      ...before.tool.state,
      waitingOnPerson: true,
      questionId: "q-1",
      runs: working,
    };
    before.agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(before.posts).toHaveLength(1));
    before.agentThreads.stop();

    const { agentThreads, tool, posts, withdrawn, listed } = started(setup({ chief }));
    const row = (noticeId: string, workspaceId = WORKSPACE): NoticeRow => ({
      store: "local",
      noticeId,
      kind: "agent-run",
      workspaceId,
      recipientShareId: null,
      senderKind: "agent",
      senderLabel: null,
      title: "Chief is waiting for your answer",
      body: "",
      target: { thread: "thread-a" },
      createdAtMs: 1,
      readAtMs: null,
      postedHere: true,
    });
    listed.push(
      row(before.posts[0]!.noticeId),
      row("agent-waiting:ended"),
      row("agent-waiting:elsewhere", "ws-2"),
    );
    tool.state = { ...tool.state, waitingOnPerson: true, questionId: "q-1", runs: working };

    agentThreads.watch(WORKSPACE);

    await vi.waitFor(() => expect(withdrawn).toEqual(["agent-waiting:ended"]));
    expect(posts).toEqual([]);
  });

  it("does not put in Notices a question that was answered while it read settings", async () => {
    const { agentThreads, tool, posts, holdSettings } = started(setup({ chief }));
    tool.state = { ...tool.state, runs: working };
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() =>
      expect(agentThreads.lines(WORKSPACE)).toMatchObject([{ state: "working" }]),
    );
    await settled();

    const release = holdSettings();
    tool.state = { ...tool.state, waitingOnPerson: true, questionId: "q-1" };
    agentThreads.look(WORKSPACE);
    await vi.waitFor(() =>
      expect(agentThreads.lines(WORKSPACE)).toMatchObject([{ state: "waiting-in-tool" }]),
    );
    tool.state = { ...tool.state, waitingOnPerson: false, questionId: null };
    agentThreads.look(WORKSPACE);
    await vi.waitFor(() =>
      expect(agentThreads.lines(WORKSPACE)).toMatchObject([{ state: "working" }]),
    );
    release();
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

  it("takes the line away when its agent is turned off, and sends that thread no reminder", async () => {
    const { agentThreads, tool, save, order, rows } = started(setup({ chief }));
    tool.state = {
      ...tool.state,
      runs: [
        { id: "run-1", state: "working", requestedAtMs: 100, startedAtMs: 200, endedAtMs: null },
      ],
    };
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(agentThreads.lines(WORKSPACE)).toHaveLength(1));

    save({ chief: { ...chief, enabled: false } });
    agentThreads.settingsChanged();

    await vi.waitFor(() => expect(agentThreads.lines(WORKSPACE)).toEqual([]));
    expect(rows()).toEqual([]);
    expect(order).toEqual(["sent message", "read m1"]);
  });

  it("does not remind a thread whose agent stopped serving the workspace before its work ended", async () => {
    const { agentThreads, tool, save, order, rows } = started(setup({ chief }));
    tool.state = {
      ...tool.state,
      runs: [
        { id: "run-1", state: "working", requestedAtMs: 100, startedAtMs: 200, endedAtMs: null },
      ],
    };
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(agentThreads.lines(WORKSPACE)).toHaveLength(1));

    // The settings file changes under dohc, and no save tells it: the agent is off.
    save({ chief: { ...chief, enabled: false } });
    tool.state = {
      ...tool.state,
      working: false,
      runs: [{ id: "run-1", state: "ended", requestedAtMs: 100, startedAtMs: 200, endedAtMs: 300 }],
    };
    signalChatWrite(WORKSPACE);

    await vi.waitFor(() => expect(rows()).toEqual([]));
    expect(agentThreads.lines(WORKSPACE)).toEqual([]);
    expect(order).toEqual(["sent message", "read m1"]);
  });

  it("readies another thread for an agent with its introduction, and sets nothing aside", async () => {
    const { agentThreads, order, sent, forward } = started(setup({ chief }, ["m1", "m2"]));
    const next = { id: "chief", name: "Chief", thread: otherThread("t3-thread-2") };

    await agentThreads.change(WORKSPACE, next);

    // What still waits for the agent is left to go to the thread it is saved with.
    expect(order).toEqual(["sent intro"]);
    expect(sent[0]).toMatchObject({ threadId: "t3-thread-2", how: "line" });
    expect(sent[0]!.message).toContain('their agent "Chief"');
    expect(sent[0]!.message).not.toContain("more than one workspace");

    // A thread that gets several workspaces' messages is told so, and asked to keep them apart.
    await agentThreads.change(WORKSPACE, { ...next, workspaces: [WORKSPACE, "ws-2"] });
    expect(sent[1]!.message).toContain("forwards messages from more than one workspace");
    expect(sent[1]!.message).toContain("Do not carry what you learned from one workspace");

    const refused = new T3CodeError("thread-gone", "This thread is no longer in T3 Code.");
    forward.mockRejectedValueOnce(refused);
    await expect(agentThreads.change(WORKSPACE, next)).rejects.toBe(refused);
    await expect(agentThreads.change("ws-gone", next)).rejects.toThrow(
      "no longer has this workspace",
    );
  });

  it("turns a workspace on in steps: what is unread is set aside around telling the thread, and what comes after is forwarded", async () => {
    const off = { ...chief, workspaces: [] };
    const { agentThreads, order, sent, forward, save, arrive } = started(
      setup({ chief: off }, ["m1", "m2"]),
    );
    const agent = { id: "chief", name: "Chief", thread };
    agentThreads.watch(WORKSPACE);
    await settled();
    expect(order).toEqual([]);

    await agentThreads.setAside(WORKSPACE, agent);
    // A message is written while the thread is told, before the workspace is on.
    forward.mockImplementationOnce(async (input) => {
      order.push("sent workspace");
      sent.push(input);
      arrive("m3");
      await settled();
      return { runId: null };
    });
    await agentThreads.tellOfWorkspace(WORKSPACE, agent);
    await agentThreads.setAside(WORKSPACE, agent);
    expect(order).toEqual(["read m2", "sent workspace", "read m3"]);
    expect(sent[0]).toMatchObject({ threadId: "t3-thread-1", how: "line" });
    // The thread learns it can hold several workspaces' messages, and the name is quoted.
    expect(sent[0]!.message.split("\n")[0]).toContain('from the workspace named "Launch"');
    expect(sent[0]!.message).toContain("Do not carry what you learned from one workspace");

    // The workspace is saved as on, and what is written then goes to the thread.
    save({ chief });
    agentThreads.settingsChanged();
    arrive("m4");
    await vi.waitFor(() => expect(order.slice(3)).toEqual(["sent message", "read m4"]));
    expect(String(sent[1]!.message)).toContain("body of m4");
  });

  it("tells no thread it cannot reach, and sets nothing aside in a workspace that is gone", async () => {
    const { agentThreads, forward, order } = started(
      setup({ chief: { ...chief, workspaces: [] } }, []),
    );
    const agent = { id: "chief", name: "Chief", thread };

    const refused = new T3CodeError("thread-gone", "This thread is no longer in T3 Code.");
    forward.mockRejectedValueOnce(refused);
    await expect(agentThreads.tellOfWorkspace(WORKSPACE, agent)).rejects.toBe(refused);
    await expect(agentThreads.tellOfWorkspace("ws-gone", agent)).rejects.toThrow(
      "no longer has this workspace",
    );
    await expect(agentThreads.setAside("ws-gone", agent)).rejects.toThrow(
      "no longer has this workspace",
    );
    expect(order).toEqual([]);
  });

  it("gives no line to a message the tool took before its workspace was turned off and on again", async () => {
    const { agentThreads, forward, save, tool, order, rows } = started(setup({ chief }));
    tool.state = {
      ...tool.state,
      runs: [
        { id: "run-1", state: "working", requestedAtMs: 100, startedAtMs: 200, endedAtMs: null },
      ],
    };
    // The tool holds the message until the test lets it go.
    let taken!: () => void;
    const holding = new Promise<void>((resolve) => {
      taken = resolve;
    });
    forward.mockImplementationOnce(async () => {
      await holding;
      return { runId: "run-1" };
    });
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(forward).toHaveBeenCalledTimes(1));

    // The person turns the workspace off for the agent, and on again.
    save({ chief: { ...chief, workspaces: [] } });
    agentThreads.settingsChanged();
    await settled();
    await agentThreads.setAside(WORKSPACE, { id: "chief", name: "Chief", thread });
    save({ chief });
    agentThreads.settingsChanged();
    expect(order).toEqual(["read m1"]);

    // Then the tool answers for the message it took before all that. The
    // pass marks the message read once it has told what it forwarded.
    taken();
    await vi.waitFor(() => expect(order.filter((entry) => entry === "read m1")).toHaveLength(2));
    expect(agentThreads.lines(WORKSPACE)).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it("keeps no line for a thread the agent left while the tool took a message for it", async () => {
    const { agentThreads, forward, save, rows, tool, order } = started(setup({ chief }));
    tool.state = {
      ...tool.state,
      runs: [
        { id: "run-1", state: "working", requestedAtMs: 100, startedAtMs: 200, endedAtMs: null },
      ],
    };
    // The tool holds the message for the first thread until the test lets it go.
    let taken!: () => void;
    const holding = new Promise<void>((resolve) => {
      taken = resolve;
    });
    forward.mockImplementationOnce(async () => {
      await holding;
      return { runId: "run-1" };
    });
    agentThreads.watch(WORKSPACE);
    await vi.waitFor(() => expect(forward).toHaveBeenCalledTimes(1));

    // The person points the agent at another thread, and then the tool answers.
    save({ chief: { ...chief, thread: otherThread("t3-thread-2") } });
    agentThreads.settingsChanged();
    await settled();
    taken();

    // The first thread has the message, so it is read and goes to no other thread.
    await vi.waitFor(() => expect(order).toEqual(["read m1"]));
    await settled();
    // The chat shows no line for work in a thread the agent no longer has.
    expect(agentThreads.lines(WORKSPACE)).toEqual([]);
    await vi.waitFor(() => expect(rows()).toEqual([]));
    expect(forward).toHaveBeenCalledTimes(1);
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

describe("forwardProblemWords", () => {
  it("says whose messages wait, why, and what happens next", () => {
    expect(
      forwardProblemWords(
        "Chief",
        new T3CodeError("not-running", "T3 Code is not running on this computer."),
      ),
    ).toBe(
      "Messages for Chief are waiting. T3 Code is not running on this computer. dohc tries again by itself.",
    );
    expect(
      forwardProblemWords(
        "Chief",
        new T3CodeError("not-allowed", "dohc is not allowed in T3 Code."),
      ),
    ).toBe(
      "Messages for Chief are waiting. dohc is not allowed in T3 Code. Open the agent in Settings to allow dohc.",
    );
    expect(forwardProblemWords(null, new Error("EACCES: /secret/path"))).toBe(
      "Messages for your agents are waiting. dohc could not give them to the agent's thread. dohc tries again by itself.",
    );
  });
});
