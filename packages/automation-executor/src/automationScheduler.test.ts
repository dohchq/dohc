import { describe, expect, it } from "vitest";
import type { AutomationScheduleTrigger } from "@dohc/workspace-contracts/automations";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";

type AutomationScheduleMark = Awaited<
  ReturnType<VersionedLiveAdapter["listAutomationScheduleMarks"]>
>["marks"][number];
import {
  AutomationScheduler,
  CLOCK_JUMP_MS,
  MAX_RUNS_PER_STEP,
  MAX_TIMER_MS,
  planScheduleStep,
  type ScheduleHost,
  type ScheduleSource,
} from "./automationScheduler";
import { scheduleHash } from "./automationPlan";
import type { ScheduledAutomation } from "./collectionAutomations";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NINE = Date.UTC(2026, 8, 25, 9);

function scheduled(
  trigger: AutomationScheduleTrigger,
  automationId = "collection:Tasks#report",
): ScheduledAutomation {
  return {
    automationId,
    collectionPath: "Tasks",
    name: "Report",
    trigger,
    scheduleHash: scheduleHash(trigger),
    enabledSince: null,
  };
}

const hourly = scheduled(
  { kind: "schedule", every: "hour", at: ":00", timezone: "UTC" },
  "collection:Tasks#hourly",
);
const daily = scheduled(
  { kind: "schedule", every: "day", at: "09:00", timezone: "UTC" },
  "collection:Tasks#daily",
);

function markOf(schedule: ScheduledAutomation, throughMs: number): AutomationScheduleMark {
  return { automationId: schedule.automationId, scheduleHash: schedule.scheduleHash, throughMs };
}

function fakeClock(start: number) {
  let wall = start;
  let monotonic = 0;
  let timer: { wake: () => void; at: number } | null = null;
  return {
    clock: {
      now: () => wall,
      monotonic: () => monotonic,
      setTimer: (wake: () => void, delayMs: number) => (timer = { wake, at: wall + delayMs }),
      clearTimer: (handle: unknown) => {
        if (timer === handle) timer = null;
      },
    },
    advance: (ms: number) => {
      wall += ms;
      monotonic += ms;
    },
    jumpWall: (ms: number) => {
      wall += ms;
    },
    timerAt: () => timer?.at ?? null,
    fire: () => {
      const due = timer;
      timer = null;
      due?.wake();
    },
  };
}

// The engine's rules for marks, and a record of every step.
function fakeSource(
  initialSchedules: ScheduledAutomation[],
  initial: AutomationScheduleMark[] = [],
) {
  let schedules = initialSchedules;
  const marks = new Map(initial.map((mark) => [mark.automationId, mark]));
  const steps: Array<{ automationId: string; run: number[]; throughMs: number }> = [];
  let answering = true;
  let settled: () => void = () => undefined;
  const source: ScheduleSource = {
    schedules: () => schedules,
    scheduleMarks: async () => (answering ? [...marks.values()] : null),
    claimSchedule: async ({ automationId, scheduleHash: hash, run, throughMs }) => {
      if (!answering) return null;
      steps.push({ automationId, run, throughMs });
      const mark = { automationId, scheduleHash: hash, throughMs };
      marks.set(automationId, mark);
      queueMicrotask(settled);
      return mark;
    },
  };
  return {
    source,
    steps,
    marks,
    setAnswering: (value: boolean) => {
      answering = value;
    },
    setSchedules: (next: ScheduledAutomation[]) => {
      schedules = next;
    },
    stepped: (count: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (steps.length >= count) resolve();
          else settled = check;
        };
        check();
      }),
  };
}

const idle = (scheduler: AutomationScheduler) => scheduler.idle();
const here: ScheduleHost = {
  runsHere: async () => true,
  stillRuns: () => true,
  asksAgain: () => false,
};
const elsewhere: ScheduleHost = {
  runsHere: async () => false,
  stillRuns: () => false,
  asksAgain: () => false,
};

describe("planScheduleStep", () => {
  it("starts a new or changed schedule's mark at now, running nothing", () => {
    expect(planScheduleStep(daily, undefined, NINE, 0)).toEqual({ run: [], throughMs: NINE });
    expect(
      planScheduleStep(daily, { ...markOf(daily, 0), scheduleHash: "other" }, NINE, 0),
    ).toEqual({ run: [], throughMs: NINE });
  });

  it("runs the due times it reached and skips those before coveredFrom", () => {
    const mark = markOf(hourly, NINE - 5 * HOUR);
    expect(planScheduleStep(hourly, mark, NINE, NINE - 90 * MINUTE)).toEqual({
      run: [NINE - HOUR, NINE],
      throughMs: NINE,
      skipped: { first: [NINE - 4 * HOUR, NINE - 3 * HOUR, NINE - 2 * HOUR], count: 3 },
    });
    expect(
      planScheduleStep(hourly, mark, NINE, NINE - 90 * MINUTE, [], NINE - 150 * MINUTE),
      "ran elsewhere up to 6:30",
    ).toEqual({
      run: [NINE - HOUR, NINE],
      throughMs: NINE,
      skipped: { first: [NINE - 2 * HOUR], count: 1 },
    });
    expect(
      planScheduleStep(
        { ...hourly, enabledSince: NINE - 150 * MINUTE },
        mark,
        NINE,
        NINE - 90 * MINUTE,
      ),
      "switched on at 6:30",
    ).toEqual({
      run: [NINE - HOUR, NINE],
      throughMs: NINE,
      skipped: { first: [NINE - 2 * HOUR], count: 1 },
    });
    const long = planScheduleStep(
      hourly,
      markOf(hourly, NINE - 30 * HOUR),
      NINE,
      NINE - 90 * MINUTE,
    )!;
    expect(long.skipped, "lists five, counts all").toEqual({
      first: [0, 1, 2, 3, 4].map((hours) => NINE - (29 - hours) * HOUR),
      count: 28,
    });
    expect(
      planScheduleStep(hourly, markOf(hourly, NINE), NINE + 30 * MINUTE, 0),
      "nothing due",
    ).toBeNull();
    expect(
      planScheduleStep(hourly, markOf(hourly, NINE + HOUR), NINE, 0),
      "a mark ahead of the clock",
    ).toBeNull();
  });
});

describe("AutomationScheduler", () => {
  it("skips what was due while the computer slept, and runs what was due before it slept", async () => {
    const time = fakeClock(NINE - 30 * MINUTE);
    const scheduler = new AutomationScheduler({
      clock: time.clock,
      onError: (_, error) => {
        throw error;
      },
    });
    const work = fakeSource([hourly], [markOf(hourly, NINE - 30 * MINUTE)]);
    scheduler.add("ws", work.source, here);
    await idle(scheduler);
    expect(work.steps).toEqual([]);

    time.advance(31 * MINUTE);
    scheduler.suspended();
    expect(time.timerAt(), "no timer while asleep").toBeNull();
    time.advance(3 * HOUR);
    scheduler.resumed();
    await idle(scheduler);
    expect(work.steps).toEqual([
      { automationId: hourly.automationId, run: [NINE], throughMs: NINE + 1 * MINUTE + 3 * HOUR },
    ]);
    scheduler.dispose();
  });

  it("skips what the wall clock jumped over, and not across a small drift", async () => {
    const time = fakeClock(NINE - 30 * MINUTE);
    const scheduler = new AutomationScheduler({
      clock: time.clock,
      onError: (_, error) => {
        throw error;
      },
    });
    const work = fakeSource([hourly], [markOf(hourly, NINE - 30 * MINUTE)]);
    scheduler.add("ws", work.source, here);
    await idle(scheduler);

    time.advance(10 * MINUTE);
    time.jumpWall(CLOCK_JUMP_MS);
    scheduler.wake();
    await idle(scheduler);
    expect(work.steps, "a small drift skips nothing and nothing is due").toEqual([]);

    // Nine runs when its timer fires. The clock is then set two hours
    // ahead: ten and eleven, which the jump passed over, are skipped.
    time.advance(20 * MINUTE - CLOCK_JUMP_MS);
    time.fire();
    await idle(scheduler);
    time.advance(15 * MINUTE);
    time.jumpWall(2 * HOUR);
    scheduler.wake();
    await idle(scheduler);
    expect(work.steps).toEqual([
      { automationId: hourly.automationId, run: [NINE], throughMs: NINE },
      { automationId: hourly.automationId, run: [], throughMs: time.clock.now() },
    ]);
    scheduler.dispose();
  });

  it("claims nothing once the workspace starts to sync during a step", async () => {
    const time = fakeClock(NINE + 3 * MINUTE);
    const scheduler = new AutomationScheduler({
      clock: time.clock,
      onError: (_, error) => {
        throw error;
      },
    });
    const work = fakeSource([hourly], [markOf(hourly, NINE - 30 * MINUTE)]);
    let local = true;
    const marks = work.source.scheduleMarks;
    work.source.scheduleMarks = async () => {
      // Sync is turned on while the step reads the marks.
      local = false;
      return await marks();
    };
    scheduler.add("ws", work.source, {
      runsHere: async () => local,
      stillRuns: () => local,
      asksAgain: () => false,
    });
    await idle(scheduler);
    expect(work.steps).toEqual([]);
    expect(time.timerAt(), "no timer for a workspace it does not run").toBeNull();
    scheduler.dispose();
  });

  it("runs nothing for a workspace this computer does not run, and no timer", async () => {
    const time = fakeClock(NINE);
    const scheduler = new AutomationScheduler({
      clock: time.clock,
      onError: (_, error) => {
        throw error;
      },
    });
    const work = fakeSource([hourly]);
    scheduler.add("ws", work.source, elsewhere);
    await idle(scheduler);
    expect(work.steps).toEqual([]);
    expect(time.timerAt()).toBeNull();
    scheduler.dispose();
  });
});

describe("AutomationScheduler with an automation host", () => {
  function movableHost() {
    const host = {
      runs: false,
      runsHere: async () => host.runs,
      stillRuns: () => host.runs,
      asksAgain: () => true,
    };
    return host;
  }

  it("starts without a release no earlier than the host's recorded progress", async () => {
    // This computer's clock reads 9:59; an earlier host recorded 10:00:30.
    const time = fakeClock(NINE + 59 * MINUTE);
    const scheduler = new AutomationScheduler({
      clock: time.clock,
      onError: (_, error) => {
        throw error;
      },
    });
    const host = movableHost();
    const work = fakeSource([hourly], [markOf(hourly, NINE)]);
    scheduler.add("ws", work.source, host);
    await idle(scheduler);
    host.runs = true;
    scheduler.startedHere("ws", null, NINE + HOUR + 30_000);
    await idle(scheduler);
    time.advance(2 * MINUTE);
    scheduler.wake();
    await idle(scheduler);
    expect(
      work.steps.flatMap((step) => step.run),
      "ten o'clock may have run there",
    ).toEqual([]);
    time.advance(HOUR);
    scheduler.wake();
    await idle(scheduler);
    expect(work.steps.flatMap((step) => step.run)).toEqual([NINE + 2 * HOUR]);
    scheduler.dispose();
  });

  it("hands over with every schedule stepped through one cutoff, past the engine's bound", async () => {
    const time = fakeClock(NINE);
    const scheduler = new AutomationScheduler({
      clock: time.clock,
      onError: (_, error) => {
        throw error;
      },
    });
    const host = movableHost();
    host.runs = true;
    const work = fakeSource([hourly, daily], [markOf(hourly, NINE), markOf(daily, NINE)]);
    scheduler.add("ws", work.source, host);
    await idle(scheduler);
    time.advance(150 * HOUR);
    host.runs = false;
    expect(await scheduler.finishHere("ws")).toBe(NINE + 150 * HOUR);
    const hourlySteps = work.steps.filter((step) => step.automationId === hourly.automationId);
    expect(hourlySteps.map((step) => [step.run.length, step.throughMs])).toEqual([
      [MAX_RUNS_PER_STEP, NINE + MAX_RUNS_PER_STEP * HOUR],
      [50, NINE + 150 * HOUR],
    ]);
    expect(work.marks.get(daily.automationId)?.throughMs).toBe(NINE + 150 * HOUR);
    scheduler.dispose();
  });
});

describe("AutomationScheduler with closed workspaces", () => {
  it("opens a closed workspace in the background when a recorded schedule is due, and runs it", async () => {
    const time = fakeClock(NINE - 10 * MINUTE);
    const work = fakeSource([hourly], [markOf(hourly, NINE - 10 * MINUTE)]);
    let open = true;
    const source: ScheduleSource = {
      ...work.source,
      schedules: () => (open ? work.source.schedules() : null),
    };
    const opened: string[] = [];
    let background: Promise<void> = Promise.resolve();
    const scheduler: AutomationScheduler = new AutomationScheduler({
      clock: time.clock,
      onError: (_, error) => {
        throw error;
      },
      openInBackground: (workspaceId) => {
        opened.push(workspaceId);
        background = (async () => {
          open = true;
          scheduler.wake();
          await scheduler.idle();
          open = false;
        })();
        return background;
      },
    });
    scheduler.watch("ws", { schedules: [{ ...hourly, throughMs: NINE - 10 * MINUTE }] });
    await idle(scheduler);
    expect(opened).toEqual([]);
    expect(time.timerAt(), "wakes at the recorded due time").toBe(NINE);
    expect(scheduler.runningSchedules()).toBe(1);

    open = false;
    scheduler.add("ws", source, here);
    await idle(scheduler);
    time.advance(10 * MINUTE);
    time.fire();
    await idle(scheduler);
    await background;
    scheduler.wake();
    await idle(scheduler);
    expect(opened).toEqual(["ws"]);
    expect(work.steps).toEqual([
      { automationId: hourly.automationId, run: [NINE], throughMs: NINE },
    ]);
    expect(time.timerAt(), "closed again, it waits for ten").toBe(NINE + MAX_TIMER_MS);
    scheduler.dispose();
  });
});
