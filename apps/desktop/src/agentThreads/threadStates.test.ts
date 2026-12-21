import { afterEach, describe, expect, it, vi } from "vitest";
import type { ForwardLedger, ForwardRow } from "./forwardLedger";
import { type T3CodeRun, type T3CodeThreadState } from "./t3Code";
import { createThreadStates, type ThreadStatesDependencies } from "./threadStates";

const WORKSPACE = "ws-1";
type Forwarded = Parameters<ReturnType<typeof createThreadStates>["forwarded"]>[0];

const forwarded = (over: Partial<Forwarded> = {}): Forwarded => ({
  workspaceId: WORKSPACE,
  agentId: "chief",
  chatThreadId: "thread-a",
  toolThreadId: "t3-1",
  messageId: "m1",
  afterOrder: 3,
  forwardedAtMs: 1_000,
  runId: "run-1",
  ...over,
});

const run = (id: string, state: T3CodeRun["state"], over: Partial<T3CodeRun> = {}): T3CodeRun => ({
  id,
  state,
  requestedAtMs: 1_100,
  startedAtMs: state === "in-line" ? null : 1_200,
  endedAtMs: state === "ended" ? 1_900 : null,
  ...over,
});

const thread = (runs: T3CodeRun[], over: Partial<T3CodeThreadState> = {}): T3CodeThreadState => ({
  title: "Chief of Staff",
  working: runs.some((entry) => entry.state === "working"),
  activeRunId: runs.find((entry) => entry.state === "working")?.id ?? null,
  waitingOnPerson: false,
  questionId: null,
  closed: false,
  runs,
  ...over,
});

function memoryLedger(start: ForwardRow[] = []) {
  let rows = [...start];
  const saved: ForwardRow["reminder"]["state"][] = [];
  const same = (a: ForwardRow, b: Pick<ForwardRow, "workspaceId" | "agentId" | "chatThreadId">) =>
    a.workspaceId === b.workspaceId && a.agentId === b.agentId && a.chatThreadId === b.chatThreadId;
  const ledger: ForwardLedger = {
    list: async () => [...rows],
    put: async (row) => {
      saved.push(row.reminder.state);
      rows = [...rows.filter((other) => !same(other, row)), row];
    },
    remove: async (row) => {
      rows = rows.filter((other) => !(same(other, row) && other.messageId === row.messageId));
    },
    removeWhere: async (match) => {
      rows = rows.filter((row) => !match(row));
    },
  };
  return { ledger, saved, rows: () => rows };
}

function setup(over: Partial<ThreadStatesDependencies> = {}, start: ForwardRow[] = []) {
  const store = memoryLedger(start);
  const chat: Array<{ authorAgentId?: string }> = [];
  let now = 5_000;
  let state = thread([run("run-1", "in-line")]);
  const sent: Array<{ threadId: string; message: string; forwardId: string }> = [];
  const forward = vi.fn(async (input: (typeof sent)[number]) => {
    sent.push(input);
    return { runId: "run-remind" };
  });
  const read = vi.fn(async (_threadId: string, _signal: AbortSignal) => state);
  // What the tool says of a run asked for by its id.
  // Unless a test says otherwise: as the thread lists it, or over when it does not.
  const ofRun = new Map<string, T3CodeRun["state"]>();
  const askedRuns: Array<[string, string]> = [];
  const changes: string[] = [];
  const errors: unknown[] = [];
  const states = createThreadStates({
    ledger: store.ledger,
    tool: {
      thread: read,
      forward,
      run: async (threadId, runId) => {
        askedRuns.push([threadId, runId]);
        return (
          ofRun.get(runId) ??
          ofRun.get("any") ??
          state.runs.find((entry) => entry.id === runId)?.state ??
          "ended"
        );
      },
    },
    chats: {
      listMessagesPage: async (input) => {
        const from = (input.afterMessageOrder ?? -1) - 3;
        return {
          messages: chat.slice(Math.max(0, from)) as never,
          nextAfterMessageOrder: null,
        };
      },
    },
    reminder: async () => ({ text: "REMINDER" }),
    onChange: (workspaceId) => void changes.push(workspaceId),
    onError: (error) => void errors.push(error),
    nowMs: () => now,
    pollMs: 4_000,
    ...over,
  });
  return {
    ...store,
    states,
    chat,
    sent,
    forward,
    read,
    changes,
    errors,
    at: (ms: number) => {
      now = ms;
    },
    askedRuns,
    runState: (next: T3CodeRun["state"], runId = "any") => {
      ofRun.set(runId, next);
    },
    tool: (next: T3CodeThreadState) => {
      state = next;
    },
  };
}

const line = (states: ReturnType<typeof createThreadStates>) => states.lines(WORKSPACE)[0] ?? null;

afterEach(() => {
  vi.useRealTimers();
});

describe("what an agent thread is doing with a forwarded message", () => {
  it("carries the id of the question the thread waits on, and nothing of the question", async () => {
    const { states, tool, at, changes, rows } = setup();
    states.forwarded(forwarded());
    at(7_000);
    // Something waits on the person, and it is not a question: an approval, say.
    tool(thread([run("run-1", "working")], { waitingOnPerson: true }));
    await states.check();
    expect(line(states)).toMatchObject({ state: "waiting-in-tool", questionId: null });

    // Now a question waits.
    tool(thread([run("run-1", "working")], { waitingOnPerson: true, questionId: "q-1" }));
    const before = changes.length;
    await states.check();
    expect(line(states)).toMatchObject({
      state: "waiting-in-tool",
      sinceMs: 7_000,
      questionId: "q-1",
    });
    // The chat is told, though the state is the same.
    expect(changes.length).toBe(before + 1);

    // It was answered and the thread asked another.
    tool(thread([run("run-1", "working")], { waitingOnPerson: true, questionId: "q-2" }));
    await states.check();
    expect(line(states)).toMatchObject({ state: "waiting-in-tool", questionId: "q-2" });

    // The thread works again: no question goes with the line.
    tool(thread([run("run-1", "working")]));
    await states.check();
    expect(line(states)).toMatchObject({ state: "working", questionId: null });
    // The saved row holds ids and times only.
    expect(JSON.stringify(rows())).not.toContain("q-");
    states.stop();
  });

  it("never sends a second reminder after a restart between recording it and sending it", async () => {
    const stopped: ForwardRow = { ...forwarded(), reminder: { state: "recorded", atMs: 3_000 } };
    const { states, tool, forward } = setup({}, [stopped]);
    tool(thread([run("run-1", "ended")]));

    await states.check();
    await states.check();

    expect(forward).not.toHaveBeenCalled();
    expect(line(states)).toMatchObject({ state: "silent" });
    states.stop();
  });

  it("forgets a workspace's rows, and looks at nothing once stopped", async () => {
    vi.useFakeTimers();
    const { states, rows, changes, read } = setup();
    await states.forwarded(forwarded());
    await states.forwarded(forwarded({ workspaceId: "ws-2" }));
    await states.check();
    changes.length = 0;

    await states.forget((row) => row.workspaceId === WORKSPACE);

    expect(rows().map((row) => row.workspaceId)).toEqual(["ws-2"]);
    expect(states.lines(WORKSPACE)).toEqual([]);
    expect(changes).toEqual([WORKSPACE]);

    states.stop();
    read.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    await states.check();
    expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
