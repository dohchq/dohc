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
  // What the tool's list of the threads at work says of each. It leaves out the others.
  const atWork = new Map<string, boolean | null>();
  const activity = vi.fn(async ({ cursor = 0 }: { cursor?: number }) => ({
    threads: [...atWork].slice(cursor, cursor + 1).map(([threadId, waiting]) => ({
      threadId,
      waiting,
      subagentOf: null,
      status: "running",
      runId: null,
      updatedAtMs: 0,
    })),
    nextCursor: cursor + 1 < atWork.size ? cursor + 1 : null,
  }));
  const states = createThreadStates({
    ledger: store.ledger,
    tool: {
      thread: read,
      activity,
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
    atWork,
    activity,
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

  it("says what waits and since when, and whether the last look heard about it", async () => {
    const row: ForwardRow = { ...forwarded(), reminder: { state: "none" } };
    const { states, tool, at, read, changes } = setup({}, [row]);
    // The saved rows are read, and no thread is heard about yet.
    expect(await states.followed()).toMatchObject([{ toolThreadId: "t3-1", heard: false }]);
    at(7_000);
    const approval = (waitingItemId: string) =>
      tool(thread([run("run-1", "working")], { waitingOnPerson: true, waitingItemId }));
    approval("item-1");
    await states.check();
    expect(await states.followed()).toMatchObject([
      { workspaceId: WORKSPACE, asks: { what: "item-1", sinceMs: 7_000 }, heard: true },
    ]);
    at(8_000);
    await states.check();
    expect(await states.followed()).toMatchObject([{ asks: { sinceMs: 7_000 } }]);

    // One failed look is told at once, before the line says so.
    read.mockRejectedValueOnce(new Error("T3 Code is not answering."));
    let before = changes.length;
    await states.check();
    expect(await states.followed()).toMatchObject([{ heard: false }]);
    expect(line(states)?.uncheckedSinceMs).toBeUndefined();
    expect(changes.length).toBe(before + 1);

    approval("item-2");
    before = changes.length;
    await states.check();
    expect(await states.followed()).toMatchObject([
      { asks: { what: "item-2", sinceMs: 8_000 }, heard: true },
    ]);
    expect(changes.length).toBe(before + 1);
    tool(thread([run("run-1", "working")]));
    await states.check();
    expect((await states.followed())?.[0]?.asks).toBeUndefined();
    states.stop();
  });

  it("keeps a private box that the thread's newest activity no longer shows, until T3 Code says it is over", async () => {
    const { states, tool, at, atWork, activity } = setup();
    states.forwarded(forwarded());
    const going = [run("run-1", "working")];
    at(7_000);
    tool(thread(going, { waitingOnPerson: true, waitingItemId: "box", privateBox: "box" }));
    await states.check();
    expect(activity).not.toHaveBeenCalled();

    at(9_000);
    tool(thread(going, { mayHideBox: true }));
    atWork.set("other", false).set("t3-1", true);
    const box = { asks: { what: "box", questionId: null, sinceMs: 7_000 } };
    for (let look = 0; look < 2; look++) {
      await states.check();
      expect(await states.followed()).toMatchObject([{ ...box, heard: true }]);
      expect(line(states)).toMatchObject({ state: "waiting-in-tool" });
    }

    // An approval beside it is answered, and the box still waits.
    tool(thread(going, { waitingOnPerson: true, waitingItemId: "approval", mayHideBox: true }));
    await states.check();
    expect(await states.followed()).toMatchObject([{ asks: { what: "approval" } }]);
    tool(thread(going, { mayHideBox: true }));
    await states.check();
    expect(await states.followed()).toMatchObject([{ asks: { what: "box" }, heard: true }]);

    // T3 Code doesn't say, or can't be asked. The line goes on either way.
    atWork.delete("t3-1");
    await states.check();
    expect(await states.followed()).toMatchObject([{ asks: { what: "box" }, heard: false }]);
    activity.mockRejectedValueOnce(new Error("T3 Code is not answering."));
    await states.check();
    expect(await states.followed()).toMatchObject([{ asks: { what: "box" }, heard: false }]);
    expect(line(states)?.uncheckedSinceMs).toBeUndefined();

    atWork.set("t3-1", false);
    await states.check();
    const [over] = (await states.followed())!;
    expect(over).toMatchObject({ heard: true });
    expect(over!.asks).toBeUndefined();
    expect(line(states)).toMatchObject({ state: "working" });
    const asked = activity.mock.calls.length;
    await states.check();
    expect(activity.mock.calls.length).toBe(asked);
    states.stop();
  });

  it("hasn't heard about a thread that may hide a private box, such as after a restart, until T3 Code's list tells", async () => {
    const row: ForwardRow = { ...forwarded(), reminder: { state: "none" } };
    const { states, tool, atWork, activity } = setup({}, [row]);
    const going = [run("run-1", "working")];
    // A question shows, and the box behind it doesn't.
    tool(thread(going, { waitingOnPerson: true, questionId: "q-1", mayHideBox: true }));
    await states.check();
    expect(await states.followed()).toMatchObject([{ asks: { questionId: "q-1" }, heard: true }]);
    tool(thread(going, { mayHideBox: true }));
    for (const said of [true, null]) {
      atWork.set("t3-1", said);
      await states.check();
      expect(await states.followed()).toMatchObject([{ heard: false }]);
    }
    atWork.set("t3-1", false);
    await states.check();
    expect(await states.followed()).toMatchObject([{ heard: true }]);
    const asked = activity.mock.calls.length;
    await states.check();
    expect(activity.mock.calls.length).toBe(asked);

    // Work that ended takes its box along, so there is nothing to ask.
    states.forwarded(forwarded({ messageId: "message-2", runId: "run-2" }));
    tool(thread([run("run-2", "in-line")]));
    await states.check();
    expect(await states.followed()).toMatchObject([{ messageId: "message-2", heard: true }]);
    expect(activity.mock.calls.length).toBe(asked);
    states.stop();
  });

  it("keeps asking about a thread whose own work is over while other work there may hide a private box", async () => {
    const reminder = { state: "sent" as const, runId: "run-1", atMs: 3_000 };
    const { states, tool, atWork } = setup({}, [{ ...forwarded(), reminder }]);
    tool(thread([run("run-2", "working"), run("run-1", "ended")], { mayHideBox: true }));
    atWork.set("t3-1", true);
    for (let look = 0; look < 2; look++) {
      await states.check();
      expect(await states.followed()).toMatchObject([{ heard: false }]);
      expect(line(states)).toBeNull();
    }
    atWork.set("t3-1", false);
    await states.check();
    expect(line(states)).toMatchObject({ state: "silent" });
    expect(await states.followed()).toEqual([]);
    states.stop();
  });

  it("asks T3 Code's list once a look for a thread that several chats forward to", async () => {
    const { states, tool, atWork, activity } = setup();
    for (const chatThreadId of ["thread-a", "thread-b", "thread-c"])
      states.forwarded(forwarded({ chatThreadId }));
    tool(thread([run("run-1", "working")], { mayHideBox: true }));
    atWork.set("t3-1", true);
    await states.check();
    activity.mockClear();
    await states.check();
    expect(activity).toHaveBeenCalledTimes(1);
    expect((await states.followed())!.map((row) => row.heard)).toEqual([false, false, false]);
    states.stop();
  });

  it("hasn't heard about a thread again until a retry has succeeded, or since a newer message", async () => {
    const { states, tool, read, changes } = setup();
    states.forwarded(forwarded());
    const working = thread([run("run-1", "working")]);
    tool(working);
    await states.check();
    read.mockRejectedValueOnce(new Error("T3 Code is not answering."));
    await states.check();
    let answer = (_state: T3CodeThreadState) => {};
    read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const asked = read.mock.calls.length;
    const retry = states.check();
    await vi.waitFor(() => expect(read.mock.calls.length).toBe(asked + 1));
    expect(await states.followed()).toMatchObject([{ heard: false }]);
    answer(working);
    await retry;
    expect(await states.followed()).toMatchObject([{ heard: true }]);

    // The next message goes out while the thread is read for the one before.
    read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const during = states.check();
    await vi.waitFor(() => expect(read.mock.calls.length).toBe(asked + 2));
    const before = changes.length;
    states.forwarded(forwarded({ messageId: "message-2" }));
    await Promise.resolve();
    expect(changes.length).toBe(before + 1);
    read.mockRejectedValueOnce(new Error("T3 Code is not answering."));
    answer(working);
    await during;
    expect(await states.followed()).toMatchObject([{ messageId: "message-2", heard: false }]);
    states.stop();
  });

  it("says what a thread waits on while the reminder for its ended work can't go", async () => {
    const row: ForwardRow = { ...forwarded(), reminder: { state: "none" } };
    const { states, tool } = setup({ reminder: async () => "later" }, [row]);
    // The message's own work is over, and other work in the thread asks.
    tool(thread([run("run-1", "ended")], { waitingOnPerson: true, questionId: "q-1" }));
    await states.check();
    expect(line(states)).toBeNull();
    expect(await states.followed()).toMatchObject([{ asks: { questionId: "q-1" }, heard: true }]);
    states.stop();
  });

  it("says a thread still waits on the person when its question outlives the work and the reminder", async () => {
    const reminders: ForwardRow["reminder"][] = [
      { state: "sent", runId: "run-1", atMs: 3_000 },
      { state: "recorded", atMs: 3_000 },
    ];
    for (const reminder of reminders) {
      const { states, tool } = setup({}, [{ ...forwarded(), reminder }]);
      const over = [run("run-1", "ended")];
      tool(thread(over, { waitingOnPerson: true, waitingItemId: "q-1", questionId: "q-1" }));
      await states.check();
      expect(line(states)).toMatchObject({ state: "waiting-in-tool", questionId: "q-1" });
      expect(await states.followed()).toMatchObject([{ asks: { questionId: "q-1" } }]);
      // An approval came beside it, so it can't be answered here now.
      tool(thread(over, { waitingOnPerson: true, waitingItemId: "q-1" }));
      await states.check();
      expect(await states.followed()).toMatchObject([{ asks: { questionId: null } }]);
      tool(thread(over));
      await states.check();
      expect(line(states)).toMatchObject({ state: "silent" });
      states.stop();
    }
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
