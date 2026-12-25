import { expect, test } from "vitest";
import { createRecentAgentWork } from "./recentAgentWork";

test("keeps each thread's last run and post for a minute", () => {
  let now = 1_000_000;
  const work = createRecentAgentWork(() => now);
  work.runEnded("w", "t1", { id: "run-1", finished: true, endedAtMs: now });
  work.posted("w", "t1", "m1");
  now += 30_000;
  work.posted("w", "t2", "m2");
  expect(work.list("w")).toEqual([
    {
      threadId: "t1",
      lastRun: { id: "run-1", finished: true, endedAtMs: 1_000_000 },
      lastPost: { id: "m1", atMs: 1_000_000 },
    },
    { threadId: "t2", lastPost: { id: "m2", atMs: 1_030_000 } },
  ]);
  expect(work.list("other")).toEqual([]);
  now += 30_001;
  expect(work.list("w").map(({ threadId }) => threadId)).toEqual(["t2"]);
});

test("an ended run stays ended after its minute, and an old end found at start-up is not recent", () => {
  let now = 1_000_000;
  const work = createRecentAgentWork(() => now);
  work.runEnded("w", "t1", { id: "run-1", finished: false, endedAtMs: now });
  now += 600_000;
  expect(work.list("w")).toEqual([]);
  expect(work.hasEnded("w", "run-1")).toBe(true);
  expect(work.hasEnded("w", "run-2")).toBe(false);
  work.runEnded("w", "t1", { id: "old", finished: false, endedAtMs: now - 120_000 });
  expect(work.list("w")).toEqual([]);
});

test("an older run whose end is found last replaces no newer one, and both stay ended", () => {
  const work = createRecentAgentWork(() => 1_000_000);
  work.runEnded("w", "t1", { id: "new", finished: true, endedAtMs: 999_000 });
  work.runEnded("w", "t1", { id: "old", finished: false, endedAtMs: 990_000 });
  expect(work.list("w")[0]!.lastRun!.id).toBe("new");
  expect(work.hasEnded("w", "new") && work.hasEnded("w", "old")).toBe(true);
});
