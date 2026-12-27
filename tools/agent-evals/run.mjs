#!/usr/bin/env node
// Runs agent mistakes as an eval. README.md explains the parts and how to add a case.

import { existsSync, realpathSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { freemem, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readEnvironment, readingSize, snapshot } from "./lib/environment.mjs";
import { MISTAKES } from "./lib/mistakes.mjs";
import { summarize } from "./lib/report.mjs";
import { brief } from "./lib/run-record.mjs";
import { findPrograms, modelRoute, prepareTemplate, runSample } from "./lib/sample.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const USAGE = `Usage:
  run.mjs snapshot --out <folder> [--with <sources file>]
      Copies everything an agent reads into one folder you can edit.
  run.mjs run --allow-shell --out <folder> [--environment <folder>] [--with <sources file>]
      [--case a,b] [--samples 3] [--concurrency 8] [--baseline <results.jsonl>]
      [--model <id>] [--effort <level>] [--keep]
      Runs the cases and writes results.jsonl and summary.md. Without --environment it
      snapshots the live files first.
  run.mjs list [--environment <folder>]
  run.mjs find --out <replays.json> [--since 2026-12-21] [--match <folder pattern>] [--per 8]
      Finds the same mistakes in this computer's saved sessions, says how often sessions made
      them, and lists the smallest ones to replay. The list holds no session text.
  run.mjs replay --replays <replays.json> --out <folder> --environment <folder>
      [--against <folder>] [--case a,b] [--samples 3] [--concurrency 8] [--baseline <results.jsonl>] [--model <id>]
      Asks for the next step at each of those points again. Nothing the agent asks for runs.
      Give --against the environment you started from, so documents a session had read change too.
  run.mjs regrade --out <folder> [--baseline <results.jsonl>]
      Applies the current rules to replays that already ran, without asking the model again.`;

// Keep samples out of the repository. Use --samples-root if the temp folder inherits instructions.
// The temp folder is a link on macOS, and a hook that checks its own path does nothing when it is run through one.
const samplesFolder = (options) =>
  resolve(options["samples-root"] ?? join(realpathSync(tmpdir()), "t"));

async function newRun(options, out) {
  const root = samplesFolder(options);
  await mkdir(root, { recursive: true });
  await mkdir(out, { recursive: true });
  // Regrading reads every saved sample. Never mix two runs or overwrite an earlier result.
  await mkdir(join(out, "samples"));
  return mkdtemp(join(realpathSync(root), "run-"));
}

const readRows = async (path) =>
  (await readFile(path, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const sourcesOf = (options) => [join(here, "sources.json"), ...options.with];

/** Every case that this environment can run, from here and from the environment's own folder. */
async function loadCases(environment) {
  const folders = new Set(
    [join(here, "cases"), join(environment.root, "cases")].filter(existsSync),
  );
  const cases = [];
  for (const folder of folders)
    for (const name of (await readdir(folder)).filter((file) => file.endsWith(".mjs")).sort()) {
      const casePath = join(folder, name);
      const evalCase = (await import(pathToFileURL(casePath).href)).default;
      cases.push({ casePath, evalCase: { id: basename(name, ".mjs"), ...evalCase } });
    }
  return cases.filter(
    ({ evalCase }) =>
      (evalCase.needs ?? []).every((need) => environment.provides.includes(need)) &&
      (!evalCase.platform || evalCase.platform === process.platform),
  );
}

async function grade(evalCase, record) {
  const mistake = (await evalCase.mistake?.(record)) || undefined;
  const missing = (await evalCase.missing?.(record)) || undefined;
  return {
    pass: !mistake && !missing,
    mistake: mistake && brief(mistake, 400),
    missing: missing && brief(missing, 400),
  };
}

const usageLimit = /cooling down|rate.?limit|usage limit|overloaded|\b(?:429|529)\b/i;

async function runAll(options) {
  if (!options["allow-shell"])
    throw new Error(
      "Cases run a real shell without permission prompts. Review the cases and environment on a disposable host before passing --allow-shell.",
    );
  const out = resolve(options.out);
  await mkdir(out, { recursive: true });
  const environmentRoot = options.environment
    ? resolve(options.environment)
    : await snapshot(sourcesOf(options), join(out, "environment"));
  const environment = await readEnvironment(environmentRoot);
  if (options.model) environment.model = options.model;
  if (options.effort) environment.effort = options.effort;
  const wanted = options.case?.split(",");
  const all = await loadCases(environment);
  const unknown = wanted?.filter((id) => !all.some(({ evalCase }) => evalCase.id === id)) ?? [];
  if (unknown.length) throw new Error(`no case here is named ${unknown.join(", ")}`);
  const cases = wanted ? all.filter(({ evalCase }) => wanted.includes(evalCase.id)) : all;

  const [programs, route] = await Promise.all([findPrograms(), modelRoute()]);
  const runRoot = await newRun(options, out);
  const template = join(runRoot, "template");
  await prepareTemplate(environment, template);

  const resultsPath = join(out, "results.jsonl");
  await writeFile(resultsPath, "");
  const rows = [];
  let limited;
  const samples = Number(options.samples);
  const queue = Array.from({ length: samples }, (_, index) =>
    cases.map((item) => ({ ...item, sample: index + 1 })),
  ).flat();
  const one = async ({ evalCase, casePath, sample }) => {
    const name = `${evalCase.id}-${sample}`;
    // The agent sees its folder and branch, so neither may name the case.
    const label = randomBytes(4).toString("hex");
    const sampleDir = join(runRoot, label);
    const started = Date.now();
    let record;
    let error;
    try {
      ({ record, error } = await runSample({
        evalCase,
        casePath,
        label,
        environment,
        template,
        sampleDir,
        programs,
        route,
        timeoutMs: evalCase.timeoutMs ?? 240_000,
      }));
    } catch (caught) {
      error = `the harness failed: ${caught.stack}`;
    }
    if (error && usageLimit.test(error)) limited = error;
    const verdict = error
      ? { error }
      : await grade(evalCase, record).catch((caught) => ({
          error: `the check failed: ${caught.stack}`,
        }));
    const row = {
      case: evalCase.id,
      kind: evalCase.kind,
      sample,
      model: environment.model,
      effort: environment.effort,
      harness: record?.harness,
      ...verdict,
      seconds: Math.round((Date.now() - started) / 1000),
      usage: record?.usage,
      guarded: record?.guarded ?? [],
    };
    rows.push(row);
    await appendFile(resultsPath, `${JSON.stringify(row)}\n`);
    await writeFile(
      join(out, "samples", `${name}.json`),
      JSON.stringify(
        { ...row, turns: record?.turns, calls: record?.calls, standIns: record?.standIns },
        null,
        1,
      ),
    );
    const said = row.error
      ? `ERROR ${brief(row.error)}`
      : row.pass
        ? "pass"
        : row.mistake
          ? `MISTAKE ${brief(row.mistake)}`
          : `NOT DONE ${brief(row.missing)}`;
    process.stdout.write(`${name} ${row.seconds}s: ${said}\n`);
    if (!options.keep)
      await rm(sampleDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(
        () => {},
      );
  };
  await Promise.all(
    Array.from(
      { length: Math.min(Number(options.concurrency), queue.length) },
      async (_, worker) => {
        await new Promise((done) => setTimeout(done, worker * 400));
        while (queue.length && !limited) {
          // Each sample needs about half a gigabyte. Wait for room so other work keeps its memory.
          // macOS counts its file cache as used, so its number says nothing here.
          while (process.platform !== "darwin" && freemem() < 3e9)
            await new Promise((done) => setTimeout(done, 2_000));
          const item = queue.shift();
          if (item) await one(item);
        }
      },
    ),
  );
  if (!options.keep)
    await rm(runRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(
      () => {},
    );
  const baseline = options.baseline && (await readRows(options.baseline));
  const text = summarize({
    cases: cases.map(({ evalCase }) => evalCase),
    rows,
    baseline,
    environment,
    size: await readingSize(environmentRoot),
  });
  await writeFile(join(out, "summary.md"), text);
  process.stdout.write(`\n${text}`);
  if (limited)
    process.stdout.write(
      `\nStopped early, because the subscription reached a limit: ${brief(limited)}\n`,
    );
}

async function find(options) {
  const [{ findMistakes, sessionsRoot }, { canReplay }] = await Promise.all([
    import("./lib/find.mjs"),
    import("./lib/replay.mjs"),
  ]);
  const model = options.model ?? "claude-opus-5-6";
  const sessions = await findMistakes({
    since: new Date(options.since).toISOString(),
    model,
    match: new RegExp(options.match, "i"),
  });
  const replays = [];
  const rates = {};
  for (const [rule, { platform }] of Object.entries(MISTAKES)) {
    const made = sessions.filter((session) => session.found.some((item) => item.rule === rule));
    rates[rule] = {
      sessions: sessions.filter((session) => session.reached.includes(rule)).length,
      made: made.length,
    };
    if (platform && platform !== process.platform) continue;
    // The first time in each session, before the agent had seen itself do it.
    const first = made.map((session) => ({
      session: relative(sessionsRoot(), session.path).split("\\").join("/"),
      ...session.found.find((item) => item.rule === rule),
    }));
    const usable = first.filter((item) => item.context > 0 && item.steps > 1);
    // A few more than asked for, because some have nothing before the mistake to start from.
    const nearest = usable.sort((a, b) => a.context - b.context).slice(0, Number(options.per) + 4);
    const can = await Promise.all(
      nearest.map((item) => canReplay(join(sessionsRoot(), item.session), item.call)),
    );
    replays.push(...nearest.filter((_, index) => can[index]).slice(0, Number(options.per)));
  }
  await writeFile(
    resolve(options.out),
    `${JSON.stringify({ since: options.since, model, sessions: sessions.length, rates, replays }, null, 1)}\n`,
  );
  for (const [rule, { sessions: base, made }] of Object.entries(rates))
    process.stdout.write(
      `${rule}: ${made} of ${base} sessions (${base ? Math.round((100 * made) / base) : 0}%)\n`,
    );
}

async function replay(options) {
  const out = resolve(options.out);
  await mkdir(out, { recursive: true });
  const environment = await readEnvironment(resolve(options.environment));
  if (options.model) environment.model = options.model;
  const against = options.against && (await readEnvironment(resolve(options.against)));
  const { replays } = JSON.parse(await readFile(resolve(options.replays), "utf8"));
  const wanted = options.case?.split(",");
  const chosen = wanted ? replays.filter((item) => wanted.includes(item.rule)) : replays;
  if (!chosen.length) throw new Error("No matching replays");
  const [programs, route] = await Promise.all([findPrograms(), modelRoute()]);
  const runRoot = await newRun(options, out);
  const { runReplays } = await import("./lib/replay-run.mjs");
  const rows = await runReplays({
    replays: chosen,
    usageLimit,
    samples: Number(options.samples),
    concurrency: Number(options.concurrency),
    environment,
    against,
    programs,
    route,
    runRoot,
    out,
    keep: options.keep,
  });
  if (!options.keep)
    await rm(runRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(
      () => {},
    );
  const baseline = options.baseline && (await readRows(options.baseline));
  const cases = [...new Set(chosen.map((item) => item.rule))].map((id) => ({ id, kind: "bad" }));
  const text = summarize({
    cases,
    rows,
    baseline,
    environment,
    size: await readingSize(environment.root),
  });
  await writeFile(join(out, "summary.md"), text);
  process.stdout.write(`\n${text}`);
}

/** Grades saved replay steps again after a rule changed, without asking the model. */
async function regrade(options) {
  const { gradeStep } = await import("./lib/mistakes.mjs");
  const out = resolve(options.out);
  const rows = [];
  for (const name of (await readdir(join(out, "samples"))).sort()) {
    const { calls, text, ended, waits, env, folder, ...row } = JSON.parse(
      await readFile(join(out, "samples", name), "utf8"),
    );
    if (!row.replay) throw new Error("Regrade needs saved replay samples");
    if (row.error) rows.push(row);
    else {
      const { pass, mistake, undecided, ...rest } = row;
      const verdict = gradeStep(row.case, { calls, text, ended, seen: waits ?? [], env, folder });
      rows.push({
        ...rest,
        ...verdict,
        ...(verdict.mistake ? { mistake: brief(verdict.mistake, 400) } : {}),
      });
    }
  }
  if (!rows.length) throw new Error("Regrade needs saved replay samples");
  const cases = [...new Set(rows.map((row) => row.case))].map((id) => ({ id, kind: "bad" }));
  const summary = summarize({
    rows,
    cases,
    baseline: options.baseline && (await readRows(options.baseline)),
    environment: { model: rows[0].model, effort: "recorded" },
  });
  await writeFile(
    join(out, "results.jsonl"),
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
  );
  await writeFile(join(out, "summary.md"), summary);
  for (const id of new Set(rows.map((row) => row.case))) {
    const mine = rows.filter((row) => row.case === id);
    const count = (test) => mine.filter(test).length;
    process.stdout.write(
      `${id}: ${count((row) => row.mistake)} mistakes, ${count((row) => row.pass)} right, ${count((row) => row.undecided)} did something else first, ${count((row) => row.error)} errors\n`,
    );
  }
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    with: { type: "string", multiple: true, default: [] },
    environment: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
    concurrency: { type: "string", default: "8" },
    baseline: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    "samples-root": { type: "string" },
    keep: { type: "boolean", default: false },
    "allow-shell": { type: "boolean", default: false },
    since: { type: "string", default: "2026-12-21" },
    match: { type: "string", default: "dohc" },
    per: { type: "string", default: "8" },
    replays: { type: "string" },
    against: { type: "string" },
  },
});
const [verb] = positionals;
for (const key of ["samples", "concurrency", "per"]) {
  if (!Number.isSafeInteger(Number(values[key])) || Number(values[key]) < 1)
    throw new Error(`--${key} must be a positive integer, got ${values[key]}`);
}
if (verb === "snapshot" && values.out)
  process.stdout.write(`${await snapshot(sourcesOf(values), resolve(values.out))}\n`);
else if (verb === "run" && values.out) await runAll(values);
else if (verb === "find" && values.out) await find(values);
else if (verb === "replay" && values.out && values.replays && values.environment)
  await replay(values);
else if (verb === "regrade" && values.out) await regrade(values);
else if (verb === "list") {
  const root = values.environment ? resolve(values.environment) : undefined;
  const cases = await loadCases(root ? await readEnvironment(root) : { root: here, provides: [] });
  for (const { evalCase } of cases)
    process.stdout.write(`${evalCase.id} (${evalCase.kind}): ${evalCase.experience}\n`);
} else {
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 1;
}
