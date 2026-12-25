import { beforeEach, expect, test, vi } from "vitest";
import { T3CodeError, type T3CodeThreadActivity } from "./t3Code";
import { createThreadWork } from "./threadWork";

type Row = T3CodeThreadActivity & {
  ended?: number;
  prompt?: boolean;
  projectId?: string;
  hidden?: boolean;
};
let now: number;
let rows: Map<string, Row>;
beforeEach(() => {
  now = 10_000_000;
  rows = new Map();
});
const put = (threadId: string, more: Partial<Row> = {}) =>
  rows.set(threadId, {
    threadId,
    subagentOf: null,
    status: "idle",
    runId: null,
    waiting: false,
    updatedAtMs: now,
    ...rows.get(threadId),
    ...more,
  });
const ends = (threadId: string, status = "completed") =>
  put(threadId, { status, ended: now, updatedAtMs: now });
function reader(pageSize = 100) {
  const activity = vi.fn(async (input: { projectId: string; open: boolean; cursor?: number }) => {
    const all = [...rows.values()]
      .filter(({ projectId = "p", hidden }) => projectId === input.projectId && !hidden)
      .filter(
        ({ status }) =>
          !input.open || ["preparing", "starting", "running", "waiting"].includes(status),
      )
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    const from = input.cursor ?? 0;
    return {
      threads: all.slice(from, from + pageSize),
      nextCursor: from + pageSize < all.length ? from + pageSize : null,
    };
  });
  const thread = vi.fn(async (id: string) => ({ waitingOnPerson: !!rows.get(id)!.prompt }));
  const look = vi.fn(async (id: string) => {
    const row = rows.get(id);
    if (!row) throw new T3CodeError("thread-gone", "No such thread.");
    const { subagentOf, status, runId, waiting, ended = null, projectId = "p" } = row;
    return { threadId: id, projectId, subagentOf, status, runId, waiting, endedAtMs: ended };
  });
  const work = createThreadWork({ activity, thread, look } as never, () => now);
  return {
    activity,
    thread,
    look,
    read: (...ids: string[]) => work.read(ids, ids),
    readOf: work.read,
  };
}
const wait = (ms = 5_000) => (now += ms);

test("a thread is at work until its run ends, and says how it ended", async () => {
  put("a", { status: "running", runId: "r1" });
  const { read } = reader();
  expect((await read("a")).get("a")).toEqual({ working: true, runIds: ["r1"] });
  wait();
  ends("a");
  expect((await read("a")).get("a")).toEqual({
    working: false,
    runIds: [],
    lastRun: { id: "r1", finished: true, endedAtMs: now },
  });
  wait();
  put("a", { status: "running", runId: "r2", ended: undefined, updatedAtMs: now });
  expect((await read("a")).get("a")).toMatchObject({ working: true });
  wait();
  ends("a", "failed");
  expect((await read("a")).get("a")).toMatchObject({ lastRun: { id: "r2", finished: false } });
});

test("a run that starts and ends between two reads is seen, and one from before the first read isn't", async () => {
  put("a", { status: "completed", runId: "old", ended: now - 5_000 });
  const { read } = reader();
  expect((await read("a")).get("a")).toEqual({ working: false, runIds: [] });
  wait();
  put("a", { updatedAtMs: now });
  expect((await read("a")).get("a")).toEqual({ working: false, runIds: [] });
  wait();
  put("a", { runId: "quick" });
  ends("a");
  expect((await read("a")).get("a")).toMatchObject({ lastRun: { id: "quick", finished: true } });
});

test("a subagent's work counts for the thread above it, through one that has ended", async () => {
  put("a", { updatedAtMs: 1 });
  put("middle", { subagentOf: "a", status: "completed", runId: "m", updatedAtMs: 1 });
  put("deep", { subagentOf: "middle", status: "running", runId: "d" });
  put("other", { status: "running", runId: "o" });
  const { read } = reader();
  expect((await read("a", "b-gone")).get("a")).toEqual({ working: true, runIds: ["d"] });
  expect((await read("a", "b-gone")).has("b-gone")).toBe(false);
});

test("a thread that waits on the person isn't at work, and its end still counts", async () => {
  put("a", { status: "running", runId: "r1", prompt: true });
  const { read } = reader();
  const waits = { working: false, runIds: [], waiting: true };
  expect((await read("a")).get("a")).toEqual(waits);
  wait(15_000);
  put("a", { prompt: false });
  expect((await read("a")).get("a")).toEqual({ working: true, runIds: ["r1"] });
  wait();
  put("a", { status: "waiting", updatedAtMs: now });
  expect((await read("a")).get("a")).toEqual(waits);
  // Settled in T3 Code while it waits, so no list has it.
  put("a", { hidden: true });
  wait();
  expect((await read("a")).get("a")).toEqual(waits);
  wait(15_000);
  ends("a");
  expect((await read("a")).get("a")).toEqual({
    working: false,
    runIds: [],
    lastRun: { id: "r1", finished: true, endedAtMs: now },
  });
});

test("a thread that waited before dohc began to look, or whose subagent does, waits", async () => {
  put("a", { status: "waiting", runId: "r1", updatedAtMs: 1 });
  put("b", { status: "running", runId: "r2" });
  put("sub", { subagentOf: "b", status: "running", runId: "r3", prompt: true });
  put("c", { updatedAtMs: 1 });
  put("old", { subagentOf: "c", status: "waiting", runId: "r4", updatedAtMs: 1 });
  const { read } = reader();
  const work = await read("a", "b", "c");
  expect(work.get("a")).toEqual({ working: false, runIds: [], waiting: true });
  expect(work.get("b")).toEqual({ working: true, runIds: ["r2"], waiting: true });
  expect(work.get("c")).toEqual({ working: false, runIds: [], waiting: true });
});

test("a thread that leaves the lists as it stops waiting is asked at the next read", async () => {
  put("a", { status: "waiting", runId: "r1" });
  const { read, look } = reader();
  expect((await read("a")).get("a")).toMatchObject({ waiting: true });
  wait();
  ends("a");
  put("a", { hidden: true });
  expect((await read("a")).get("a")).toMatchObject({ lastRun: { id: "r1" } });
  // One that still waits out of the lists is asked less often.
  put("b", { status: "waiting", runId: "r2" });
  await read("a", "b");
  put("b", { hidden: true });
  wait();
  await read("a", "b");
  look.mockClear();
  wait();
  expect((await read("a", "b")).get("b")).toMatchObject({ waiting: true });
  expect(look).not.toHaveBeenCalled();
});

test("a busy project is read until the pages reach the last read, and no further", async () => {
  for (let i = 0; i < 300; i++) put("old-" + i, { updatedAtMs: now - 200_000 - i });
  put("a", { updatedAtMs: 1 });
  const { read, activity } = reader(10);
  await read("a");
  wait();
  put("a", { runId: "quick" });
  ends("a");
  now += 1;
  for (let i = 0; i < 35; i++) put("busy-" + i, { updatedAtMs: now });
  activity.mockClear();
  expect((await read("a")).get("a")).toMatchObject({ lastRun: { id: "quick" } });
  expect(activity).toHaveBeenCalledTimes(1 + 4);
});

test("after a long gap each linked thread is asked for its own run", async () => {
  put("a");
  const { read, activity } = reader();
  await read("a");
  wait(3_600_000);
  put("a", { runId: "while-away" });
  ends("a");
  const endedAtMs = now;
  wait();
  activity.mockClear();
  expect((await read("a")).get("a")).toEqual({
    working: false,
    runIds: [],
    lastRun: { id: "while-away", finished: true, endedAtMs },
  });
  expect(activity).toHaveBeenCalledTimes(1);
});

test("reads that come together share one, and a failed one is not kept", async () => {
  put("a", { status: "running", runId: "r1" });
  const { read, activity } = reader();
  await Promise.all([read("a"), read("a")]);
  expect(activity).toHaveBeenCalledTimes(1);
  wait();
  activity.mockRejectedValueOnce(new T3CodeError("not-running", "T3 Code is not running."));
  await expect(read("a")).rejects.toThrow("not running");
  expect((await read("a")).get("a")).toMatchObject({ working: true });
});

test("a short run is still found when T3 Code could not say when it ended at first", async () => {
  put("a", { updatedAtMs: 1 });
  const { read, look } = reader();
  await read("a");
  wait();
  put("a", { runId: "quick" });
  ends("a");
  wait(2_000);
  look.mockRejectedValueOnce(new T3CodeError("refused", "Not now."));
  for (let reads = 0; reads < 3; reads += 1) {
    expect((await read("a")).get("a")).toEqual({ working: false, runIds: [] });
    wait();
  }
  expect((await read("a")).get("a")).toMatchObject({ lastRun: { id: "quick", finished: true } });
});

test("a run that ended in a long gap is found once T3 Code answers about its thread", async () => {
  put("a", { updatedAtMs: 1 });
  const { read, look } = reader();
  await read("a");
  wait(60_000);
  put("a", { runId: "quick" });
  ends("a");
  wait(600_000);
  look.mockRejectedValueOnce(new T3CodeError("refused", "Not now."));
  for (let reads = 0; reads < 3; reads += 1) {
    expect((await read("a")).get("a")).toEqual({ working: false, runIds: [] });
    wait();
  }
  expect((await read("a")).get("a")).toMatchObject({ lastRun: { id: "quick", finished: true } });
});

test("a subagent's short run is found once T3 Code says what it works under", async () => {
  put("a", { updatedAtMs: 1 });
  put("middle", { subagentOf: "a", updatedAtMs: 1 });
  const { read, look } = reader();
  await read("a");
  wait();
  put("deep", { subagentOf: "middle", runId: "quick" });
  ends("deep");
  wait(2_000);
  look.mockRejectedValueOnce(new T3CodeError("refused", "Not now."));
  for (let reads = 0; reads < 3; reads += 1) {
    expect((await read("a")).get("a")).toEqual({ working: false, runIds: [] });
    wait();
  }
  expect((await read("a")).get("a")).toMatchObject({ lastRun: { id: "quick", finished: true } });
});

test("a thread still waits on the person when T3 Code won't say, and is not asked on every read", async () => {
  put("a", { status: "running", runId: "r1", prompt: true });
  const { read, thread } = reader();
  await read("a");
  wait(15_000);
  thread.mockRejectedValue(new T3CodeError("refused", "Not now."));
  expect((await read("a")).get("a")).toMatchObject({ working: false });
  wait();
  expect((await read("a")).get("a")).toMatchObject({ working: false });
  expect(thread).toHaveBeenCalledTimes(2);
  put("a", { runId: "r2" });
  wait();
  expect((await read("a")).get("a")).toMatchObject({ working: true });
});

test("a fresh read shares no answer from before it", async () => {
  put("a", { status: "running", runId: "r1" });
  const { read, readOf } = reader();
  await read("a");
  wait(1_000);
  ends("a");
  expect((await read("a")).get("a")).toMatchObject({ working: true });
  expect((await readOf(["a"], ["a"], true)).get("a")).toMatchObject({ working: false });
});

test("a short run is found when T3 Code could not say yet which project its thread is in", async () => {
  put("a", { updatedAtMs: 1 });
  put("b", { updatedAtMs: 1 });
  const { read, look } = reader();
  const answer = look.getMockImplementation()!;
  look.mockImplementation(async (id) => {
    if (id === "b") throw new T3CodeError("refused", "Not now.");
    return answer(id);
  });
  await read("a", "b");
  look.mockImplementation(answer);
  wait(2_000);
  put("b", { runId: "quick" });
  ends("b");
  wait(3_000);
  for (let reads = 0; reads < 2; reads += 1) {
    expect((await read("a", "b")).has("b")).toBe(false);
    wait();
  }
  expect((await read("a", "b")).get("b")).toMatchObject({ lastRun: { id: "quick" } });
});

test("a thread T3 Code never answers about is asked for a while, and not for ever", async () => {
  put("a", { updatedAtMs: 1 });
  const { read, look } = reader();
  const answer = look.getMockImplementation()!;
  look.mockImplementation(async (id) => {
    if (id === "hidden") throw new T3CodeError("refused", "Not now.");
    return answer(id);
  });
  await read("a");
  wait();
  put("sub", { subagentOf: "hidden", runId: "quick" });
  ends("sub");
  await read("a");
  put("sub", { hidden: true });
  wait();
  look.mockClear();
  await read("a");
  expect(look).toHaveBeenCalledWith("sub", expect.anything());
  for (let reads = 0; reads < 40; reads += 1) {
    wait();
    await read("a");
  }
  look.mockClear();
  wait();
  await read("a");
  expect(look).not.toHaveBeenCalledWith("sub", expect.anything());
});

test("a thread that is gone hides no other, after a gap or before one", async () => {
  put("a", { status: "running", runId: "r1" });
  put("b", { status: "running", runId: "r2" });
  const { read, look, thread } = reader();
  await read("a", "b");
  rows.delete("a");
  wait(3_600_000);
  look.mockClear();
  expect((await read("a", "b")).get("b")).toEqual({ working: true, runIds: ["r2"] });
  wait();
  expect((await read("a", "b")).get("a")).toEqual({ working: false, runIds: [] });
  expect(look).toHaveBeenCalledTimes(1);
  wait(15_000);
  thread.mockRejectedValueOnce(new T3CodeError("refused", "Not now."));
  expect((await read("a", "b")).get("b")).toMatchObject({ working: true });
});

test("a project that can't be read hides no other, and its light lasts one refusal", async () => {
  put("a", { status: "running", runId: "r1", projectId: "bad" });
  put("b", { status: "running", runId: "r2" });
  const { read, activity } = reader();
  await read("a", "b");
  const list = activity.getMockImplementation()!;
  activity.mockImplementation(async (input) => {
    if (input.projectId === "bad") throw new T3CodeError("refused", "No such project.");
    return list(input);
  });
  wait();
  expect([...(await read("a", "b")).values()].map(({ working }) => working)).toEqual([true, true]);
  wait();
  expect([...(await read("a", "b")).values()].map(({ working }) => working)).toEqual([false, true]);
  activity.mockImplementation(list);
  wait();
  expect((await read("a", "b")).get("a")).toMatchObject({ working: true });
});

test("a fresh read takes no older answer for a project that can't be read", async () => {
  put("a", { status: "running", runId: "r1" });
  const { readOf, activity } = reader();
  await readOf(["a"], ["a"]);
  ends("a");
  wait();
  activity.mockRejectedValueOnce(new T3CodeError("refused", "Not now."));
  expect((await readOf(["a"], ["a"], true)).get("a")).toMatchObject({ working: false });
});

test("a run whose thread leaves the lists as it ends says itself how it went", async () => {
  put("a", { updatedAtMs: 1 });
  put("sub", { subagentOf: "a", status: "running", runId: "r1" });
  const { read } = reader();
  expect((await read("a")).get("a")).toMatchObject({ working: true });
  wait();
  ends("sub");
  put("sub", { hidden: true });
  expect((await read("a")).get("a")).toEqual({
    working: false,
    runIds: [],
    lastRun: { id: "r1", finished: true, endedAtMs: now },
  });
});

test("a subagent's run that ends in a long gap is found too", async () => {
  put("a", { updatedAtMs: 1 });
  put("sub", { subagentOf: "a", status: "running", runId: "r1" });
  const { read } = reader();
  await read("a");
  wait(600_000);
  ends("sub", "failed");
  wait(3_000_000);
  expect((await read("a")).get("a")).toMatchObject({ lastRun: { id: "r1", finished: false } });
});

test("a home reads only the projects of its own threads, and misses none of another home's", async () => {
  put("mine", { updatedAtMs: 1 });
  put("theirs", { updatedAtMs: 1 });
  put("far", { projectId: "other" });
  const { readOf, activity } = reader();
  const all = ["far", "mine", "theirs"];
  await readOf(["mine"], all);
  wait();
  put("theirs", { runId: "quick" });
  ends("theirs");
  wait(1_000);
  await readOf(["mine"], all);
  expect(activity.mock.calls.every(([{ projectId }]) => projectId === "p")).toBe(true);
  wait();
  expect((await readOf(["theirs"], all)).get("theirs")).toMatchObject({ lastRun: { id: "quick" } });
});
