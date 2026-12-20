import { readFileSync } from "node:fs";
import { javascriptGroups, simulateJavascript, vitestGroupWeight } from "./shards.mjs";

// Limits set from 61 passing JavaScript gates on 2026-12-20 (UTC). In the 23 that ran with the times
// #5824 recorded, no task ran more than 47 s past its recorded time, and 99% ran within 28 s. In the
// 38 before, the tasks whose times were out of date ran 60 to 183 s past them; one of them stopped
// the merge queue three times.
export const FAR_PAST_SECONDS = 60;
// A task with no recorded time runs at the planner's default (35 s for a desktop proof file, 1 s for
// a test file). In those runs, only the newly split share proof files (56 to 157 s) and two new test
// files (22 and 23 s) ran 20 s or more past it.
export const UNRECORDED_PAST_SECONDS = 20;
// Native preparation ends about 80 s into a worker when the engine build is cached and about
// 140 s when the merge group rebuilt it (runs with a rebuilt engine took 117 to 171 s).
export const JS_NATIVE_READY_REBUILT_SECONDS = 140;
// The gate's time beyond its slowest worker: choosing what changed, job setup and teardown
// (median 74 s, 63 s at the 10th percentile).
export const JS_GATE_OVERHEAD_SECONDS = 70;
export const JS_GATE_LIMIT_SECONDS = 400;

const PLAN_FIELDS = [
  "id",
  "kind",
  "package",
  "project",
  "file",
  "tag",
  "native",
  "resource",
  "weight",
];

/** The planner's view of a task and the group it runs in, as a worker records it for the report. */
export const plannedTask = (task, group) => ({
  ...Object.fromEntries(
    PLAN_FIELDS.filter((field) => task[field] !== undefined).map((field) => [field, task[field]]),
  ),
  group: group.id,
});

const seconds = (value) => `${Math.round(value)} s`;

function nativeReadyAt(record) {
  const inventory = record.steps?.find((step) => step.name === "test inventory");
  const preparation = record.steps?.find((step) => step.name === "native preparation");
  const ready = (Date.parse(preparation?.finishedAt) - Date.parse(inventory?.startedAt)) / 1000;
  return Number.isFinite(ready) ? ready : 0;
}

/**
 * Names the tasks of a passing JavaScript gate that ran far past their recorded time, and predicts
 * the slowest worker with this run's measured times if the change had also rebuilt the engine.
 * `times` is scripts/verification/shard-times.json; workers record their planned tasks as `plan`.
 */
export function slowTaskReport(records, times) {
  const workers = records.filter((record) => /^worker-\d+$/u.test(record.part));
  const measured = new Map();
  for (const record of workers) {
    for (const test of record.tests ?? []) measured.set(test.id, test.seconds);
    for (const step of record.steps ?? []) measured.set(step.name, step.seconds);
  }
  // A test that passed on retry ran twice, so its time says nothing about its recorded time.
  for (const flaky of workers.flatMap((record) => record.flaky ?? [])) measured.delete(flaky.id);
  const plan = workers.flatMap((record) => record.plan ?? []);
  if (!workers.length || workers.some((record) => !Array.isArray(record.plan))) return null;
  const solo = (task, weight) =>
    simulateJavascript(javascriptGroups([{ ...task, weight }]), {
      nativeReady: JS_NATIVE_READY_REBUILT_SECONDS,
    }).seconds + JS_GATE_OVERHEAD_SECONDS;
  const slow = [];
  for (const task of plan) {
    const actual = measured.get(task.id);
    if (!Number.isFinite(actual)) continue;
    const key = task.kind === "vitest" && !Object.hasOwn(times, task.id) ? task.file : task.id;
    const recorded = Object.hasOwn(times, key);
    if (actual - task.weight < (recorded ? FAR_PAST_SECONDS : UNRECORDED_PAST_SECONDS)) continue;
    slow.push({
      id: task.id,
      key,
      recorded,
      plannedSeconds: task.weight,
      measuredSeconds: actual,
      aloneGateSeconds: solo(task, actual),
      kind: task.kind,
    });
  }
  slow.sort(
    (a, b) => b.measuredSeconds - b.plannedSeconds - (a.measuredSeconds - a.plannedSeconds),
  );
  const predicted = workers.map((record) => {
    const nativeReady = Math.max(nativeReadyAt(record), JS_NATIVE_READY_REBUILT_SECONDS);
    // Keep the groups the worker ran: planned afresh with this run's times, they could differ.
    const groups = [...Map.groupBy(record.plan, (task) => task.group).values()].map((planned) => {
      const [group] = javascriptGroups(planned);
      const tasks = group.tasks.map((task) => ({
        ...task,
        weight: Number.isFinite(measured.get(task.id)) ? measured.get(task.id) : task.weight,
      }));
      const weight =
        group.kind === "vitest" ? vitestGroupWeight(tasks, group.pkg) : tasks[0].weight;
      return { ...group, tasks, weight };
    });
    return { part: record.part, seconds: simulateJavascript(groups, { nativeReady }).seconds };
  });
  const slowest = predicted.reduce((a, b) => (b.seconds > a.seconds ? b : a));
  const prediction = {
    part: slowest.part,
    workerSeconds: slowest.seconds,
    gateSeconds: slowest.seconds + JS_GATE_OVERHEAD_SECONDS,
  };
  const lines = slow.map((task) => {
    const planned = task.recorded
      ? `its recorded time is ${seconds(task.plannedSeconds)}`
      : `it has no recorded time, so the planner gave it its ${seconds(task.plannedSeconds)} default`;
    const fix = `Record the time: set "${task.key}": ${Math.round(task.measuredSeconds)} in scripts/verification/shard-times.json.`;
    const split =
      task.aloneGateSeconds > JS_GATE_LIMIT_SECONDS
        ? task.kind === "desktop"
          ? ` Alone it brings a worker to about ${seconds(task.aloneGateSeconds)} of gate time when the engine is rebuilt, over the ${JS_GATE_LIMIT_SECONDS} s limit: move some of its tests to another spec file with the same tag, which runs as its own task.`
          : ` Alone it brings a worker to about ${seconds(task.aloneGateSeconds)} of gate time when the engine is rebuilt, over the ${JS_GATE_LIMIT_SECONDS} s limit: split the file.`
        : "";
    return `Slow test: ${task.id} took ${seconds(task.measuredSeconds)}; ${planned}. ${fix}${split}`;
  });
  const over = prediction.gateSeconds > JS_GATE_LIMIT_SECONDS;
  const forecast = `With this run's test times, if a change in the same merge group rebuilds the engine, native preparation ends about ${seconds(JS_NATIVE_READY_REBUILT_SECONDS)} into each worker and the slowest JS worker (${prediction.part}) takes about ${seconds(prediction.workerSeconds)}: a JS gate of about ${seconds(prediction.gateSeconds)} against its ${JS_GATE_LIMIT_SECONDS} s limit.`;
  return {
    slow,
    prediction,
    speak: slow.length > 0 || over,
    lines: [...lines, over ? `${forecast} The merge queue may drop it.` : forecast],
  };
}

export const readShardTimes = () =>
  JSON.parse(readFileSync(new URL("./shard-times.json", import.meta.url), "utf8"));
