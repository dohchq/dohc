import { beforeEach, expect, test, vi } from "vitest";
import { T3CodeError, type T3CodeThreadActivity } from "./t3Code";
import { createThreadWork } from "./threadWork";

type Row = T3CodeThreadActivity & { ended?: number; prompt?: boolean };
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
  const activity = vi.fn(async (input: { atWork: boolean; cursor?: number }) => {
    const all = [...rows.values()]
      .filter(
        ({ status }) => !input.atWork || ["preparing", "starting", "running"].includes(status),
      )
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    const from = input.cursor ?? 0;
    return {
      threads: all.slice(from, from + pageSize),
      nextCursor: from + pageSize < all.length ? from + pageSize : null,
    };
  });
  const thread = vi.fn(async (id: string) => {
    const row = rows.get(id)!;
    return {
      waitingOnPerson: !!row.prompt,
      runs: row.runId
        ? [{ id: row.runId, state: row.ended ? "ended" : "working", endedAtMs: row.ended ?? null }]
        : [],
    };
  });
  const conversation = vi.fn(async (id: string) => {
    const row = rows.get(id);
    if (!row) throw new T3CodeError("refused", "No such thread.");
    return {
      thread: {
        projectId: "p",
        parentThreadId: row.subagentOf,
        relationshipToParent: row.subagentOf && "subagent",
      },
      messages: [],
    };
  });
  const work = createThreadWork({ activity, thread, conversation } as never, () => now);
  return { activity, thread, read: (...ids: string[]) => work.read(ids) };
}
const wait = (ms = 5_000) => (now += ms);

test("a thread is at work until its run ends, and says how it ended", async () => {
  put("a", { status: "running", runId: "r1" });
  const { read } = reader();
  expect((await read("a")).get("a")).toEqual({ working: true });
  wait();
  ends("a");
  expect((await read("a")).get("a")).toEqual({
    working: false,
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
  expect((await read("a")).get("a")).toEqual({ working: false });
  wait();
  put("a", { updatedAtMs: now });
  expect((await read("a")).get("a")).toEqual({ working: false });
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
  expect((await read("a", "b-gone")).get("a")).toEqual({ working: true });
  expect((await read("a", "b-gone")).has("b-gone")).toBe(false);
});

test("a thread that waits on the person isn't at work, and its end still counts", async () => {
  put("a", { status: "running", runId: "r1", prompt: true });
  const { read } = reader();
  expect((await read("a")).get("a")).toEqual({ working: false });
  wait(15_000);
  put("a", { prompt: false });
  expect((await read("a")).get("a")).toEqual({ working: true });
  wait();
  put("a", { status: "waiting", updatedAtMs: now });
  expect((await read("a")).get("a")).toEqual({ working: false });
  wait();
  ends("a");
  expect((await read("a")).get("a")).toMatchObject({ lastRun: { id: "r1", finished: true } });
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
    lastRun: { id: "while-away", finished: false, endedAtMs },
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
