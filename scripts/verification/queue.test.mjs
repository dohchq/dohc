import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  attemptOutcome,
  listRequests,
  nextRequest,
  pauseQueue,
  pauseStatus,
  placeSubmission,
  position,
  queuePaths,
  readJson,
  resumeQueue,
  serviceState,
  submit,
  terminalStates,
} from "./queue.mjs";
import { runService, workerArgs } from "./queue-service.mjs";
import { failureKind } from "./verify.mjs";

const entry = (id, request, state = "queued", extra = {}) => ({
  id,
  request: {
    sequence: Number(id.slice(0, 9)),
    scope: "all",
    gates: { rust: true, js: true },
    checkout: "C:\\w\\a",
    branch: "refs/heads/a",
    ...request,
  },
  status: { state, attempts: [], ...extra },
});

test("only the Windows host's nightly runs the desktop suite", () => {
  const nightly = { base: "b", scope: "all", full: true, nightly: true };
  const suite = (request, platform) => workerArgs(request, platform).includes("--desktop-suite");
  assert.deepEqual(workerArgs(nightly, "win32"), [
    "scripts/verification/verify.mjs",
    "pr",
    "--base",
    "b",
    "--full",
    "--desktop-suite",
  ]);
  assert.equal(suite(nightly, "darwin"), false);
  assert.equal(suite({ ...nightly, nightly: undefined }, "win32"), false, "a full PR run");
  assert.equal(suite({ base: "b", scope: "all" }, "win32"), false, "a PR run");
});

test("a submission joins the same live work, reuses a pass, and replaces a queued commit on its branch", () => {
  const running = entry("000000001-aaaaaa", { head: "h1" }, "running");
  const queued = entry("000000002-bbbbbb", { head: "h2", branch: "refs/heads/b" });
  const passed = entry("000000003-cccccc", { head: "h3", branch: "refs/heads/c" }, "passed");
  const failed = entry("000000004-dddddd", { head: "h4", branch: "refs/heads/d" }, "failed");
  const requests = [running, queued, passed, failed];
  const submission = (fields) => ({
    scope: "all",
    gates: { rust: true, js: true },
    checkout: "C:\\w\\x",
    branch: "refs/heads/a",
    ...fields,
  });
  assert.deepEqual(placeSubmission(requests, submission({ head: "h1" })), { attach: running.id });
  assert.deepEqual(
    placeSubmission(requests, submission({ head: "h3", branch: "refs/heads/other" })),
    { attach: passed.id },
    "a pass of the same commit and gates covers any branch",
  );
  assert.deepEqual(
    placeSubmission(requests, submission({ head: "h3", gates: { rust: true, js: false } })),
    { supersede: [], sequence: null },
    "different gates are different work",
  );
  assert.deepEqual(
    placeSubmission(requests, submission({ head: "h4", branch: "refs/heads/d" })),
    { supersede: [], sequence: null },
    "a failed commit may run again",
  );
  assert.deepEqual(
    placeSubmission(requests, submission({ head: "h5", branch: "refs/heads/b" })),
    { supersede: [queued.id], sequence: 2 },
    "a newer commit keeps the queued one's place",
  );
  assert.deepEqual(
    placeSubmission(requests, submission({ head: "h6" })),
    { supersede: [], sequence: null },
    "a running request is left to finish",
  );
});

test("the oldest runnable request goes next; Docker trouble holds back only JavaScript runs", () => {
  const js = entry("000000001-aaaaaa", { head: "h1" });
  const rust = entry("000000002-bbbbbb", {
    head: "h2",
    scope: "rust",
    gates: { rust: true, js: false },
  });
  const later = entry("000000003-cccccc", { head: "h3" }, "queued", {
    notBefore: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(nextRequest([js, rust, later], { diskOk: true, dockerOk: true }).id, js.id);
  assert.equal(nextRequest([js, rust, later], { diskOk: true, dockerOk: false }).id, rust.id);
  assert.equal(nextRequest([js, rust, later], { diskOk: false, dockerOk: true }), null);
  assert.equal(
    nextRequest([later], { diskOk: true, dockerOk: true }),
    null,
    "a backoff keeps its place but not the lane",
  );
  assert.equal(
    position([later, rust, entry("000000000-zzzzzz", { head: "h0" }, "running")], rust.id),
    2,
  );
});

test("only a receipt for this exact attempt counts", () => {
  const grant = { request: "r", attempt: 2, head: "h", base: "b" };
  const receipt = (fields) => ({ grant, commit: "h", baseCommit: "b", final: true, ...fields });
  assert.equal(attemptOutcome(receipt({ verdict: "PASS" }), grant).outcome, "passed");
  assert.equal(
    attemptOutcome(receipt({ verdict: "FAIL", failure: { kind: "check" }, error: "tests" }), grant)
      .outcome,
    "failed",
  );
  assert.equal(
    attemptOutcome(
      receipt({ verdict: "FAIL", failure: { kind: "environment", cause: "doctor" } }),
      grant,
    ).cause,
    "doctor",
  );
  assert.equal(attemptOutcome(receipt({ verdict: "RUNNING" }), grant).outcome, "environment");
  assert.equal(
    attemptOutcome(receipt({ verdict: "PASS", final: false }), grant).outcome,
    "environment",
    "a pass saved before teardown finished is not trusted",
  );
  assert.equal(
    attemptOutcome({ ...receipt({ verdict: "PASS" }), grant: { ...grant, attempt: 1 } }, grant)
      .outcome,
    "environment",
    "an earlier attempt's pass is not this attempt's",
  );
  assert.equal(attemptOutcome(null, grant).outcome, "environment");
  assert.equal(
    attemptOutcome(receipt({ verdict: "PASS" }), grant, { stopped: "time limit" }).outcome,
    "failed",
  );
  assert.equal(attemptOutcome(null, grant, { stopped: "cancelled" }).outcome, "cancelled");
  assert.equal(
    attemptOutcome(null, grant, { stopped: "time budget" }).outcome,
    "error",
    "a run cut short by the shared budget gets no verdict",
  );
});

test("machine failures are told apart from failures of the change", () => {
  const kind = (fields) =>
    failureKind(Object.assign(new Error(fields.message ?? "failed"), fields)).kind;
  assert.equal(kind({ status: 3221225794 }), "environment", "a program that could not start");
  assert.equal(kind({ code: "ENOENT", syscall: "spawn git" }), "environment");
  assert.equal(
    kind({ code: "ENOMEM", syscall: "spawn node" }),
    "environment",
    "any failure to start a program ran no check",
  );
  assert.equal(
    kind({
      code: "ENOENT",
      cause: Object.assign(new Error("spawnSync git ENOENT"), {
        code: "ENOENT",
        syscall: "spawnSync git",
      }),
    }),
    "environment",
    "the git helper keeps the spawn error as its cause",
  );
  assert.equal(
    kind({ step: "queue", message: "The verification queue service is not installed." }),
    "environment",
  );
  assert.equal(
    kind({ code: "ENOENT", syscall: "open", step: "desktop" }),
    "check",
    "a missing report is the run's own failure",
  );
  assert.equal(
    kind({ step: "postgres-start", message: "Verification Postgres did not become healthy." }),
    "environment",
  );
  assert.equal(kind({ step: "install", stderr: "ERR_PNPM_OUTDATED_LOCKFILE" }), "check");
  assert.equal(kind({ step: "install", stderr: "ECONNRESET" }), "environment");
  assert.equal(kind({ step: "tests", commandExitFailure: true }), "check");
  assert.equal(
    kind({
      step: "tests",
      stderr: "expected ENOSPC: no space left on device",
      stdout: "0xC0000142",
    }),
    "check",
    "text in test output proves nothing",
  );
  assert.equal(
    kind({
      step: "rust",
      stdout:
        "refusing to run the gate: 38.2 GB free on the worktree volume is below the 40 GB floor",
    }),
    "environment",
  );
  // Another lane can use up the disk after this run was admitted.
  assert.equal(
    kind({
      step: "prepare",
      environment: "disk space",
      message: "Build needs 40 GB free; observed 38.2.",
    }),
    "environment",
  );
  assert.equal(
    kind({ step: "tests", stderr: "Error: Build needs 40 GB free; observed 38.2." }),
    "check",
    "a test may print a refusal it expects",
  );
});

function fixtureRepo() {
  const repo = mkdtempSync(join(tmpdir(), "dohc-queue-repo-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q", "-b", "main");
  // A personal signing setup must not reach the fixture.
  git("config", "commit.gpgsign", "false");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "head");
  return { repo, base, head: git("rev-parse", "HEAD"), git };
}

/** A service on a private root with a stub verifier: request.checkout names its behavior. */
function harness(
  t,
  {
    timeLimitMs = 60_000,
    docker = async () => true,
    sweep = async () => 0,
    hostFails = () => {},
    holdLane = async () => ({ release() {} }),
    prepare = async () => {},
    prepareLimitMs,
    lanes,
    cleanupRetryMs = 50,
    freeMemory = () => 32,
    heartbeatMs,
    bootedAt,
    threadOf = () => null,
    strays = async () => undefined,
    strayRetryMs,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "dohc-queue-"));
  const fixture = fixtureRepo();
  const calls = [];
  const held = [];
  let stop = new AbortController();
  const worker = async ({ lane, request, grant, output, signal }) => {
    calls.push({ id: grant.request, attempt: grant.attempt, behavior: request.checkout, lane });
    const receipt = (fields) =>
      writeFileSync(
        join(output, "result.json"),
        JSON.stringify({
          grant,
          commit: grant.head,
          baseCommit: grant.base,
          final: true,
          ...fields,
        }),
      );
    const behavior = request.checkout;
    if (behavior === "pass") receipt({ verdict: "PASS" });
    else if (behavior === "pass-on-retry")
      receipt({
        verdict: "PASS",
        flaky: [{ step: "repository", test: "times out under load" }],
        steps: [
          { name: "tests", seconds: 1260.4 },
          { name: "rust", seconds: 990.2 },
          { name: "desktop", seconds: 650.1 },
        ],
        timings: [{ name: "prepare", seconds: 234.8 }],
        slowest: [{ step: "desktop", test: "restarts", seconds: 66 }],
      });
    else if (behavior === "fail")
      receipt({
        verdict: "FAIL",
        error: "a test failed",
        failure: { kind: "check", cause: "tests" },
        failed: [{ step: "repository", test: "times out under load" }],
      });
    else if (behavior === "slow-fail") {
      await sleep(300);
      receipt({
        verdict: "FAIL",
        error: "a test failed",
        failure: { kind: "check", cause: "tests" },
      });
    } else if (behavior === "fail-as-host-fails") {
      hostFails(calls.length);
      receipt({
        verdict: "FAIL",
        error: "a test failed",
        failure: { kind: "check", cause: "tests" },
      });
    } else if (behavior === "flaky-host")
      receipt(
        calls.filter((call) => call.id === grant.request).length === 1
          ? {
              verdict: "FAIL",
              error: "Docker did not answer",
              failure: { kind: "environment", cause: "postgres-start" },
            }
          : { verdict: "PASS" },
      );
    else if (behavior === "crash") throw new Error("worker crashed without a receipt");
    else if (behavior === "hang")
      await new Promise((done) => signal.addEventListener("abort", done, { once: true }));
    else if (behavior === "held") {
      await new Promise((done) => held.push(done));
      receipt({ verdict: "PASS" });
    } else if (behavior === "host-down")
      receipt({
        verdict: "FAIL",
        error: "Docker did not answer",
        failure: { kind: "environment", cause: "postgres-start" },
      });
    // Two slow machine failures, then a run that ends only when it is stopped.
    else if (
      behavior === "slow-host" &&
      calls.filter((call) => call.id === grant.request).length > 2
    )
      await new Promise((done) => signal.addEventListener("abort", done, { once: true }));
    else if (behavior === "slow-host") {
      await sleep(3000);
      receipt({
        verdict: "FAIL",
        error: "Docker did not answer",
        failure: { kind: "environment", cause: "postgres-start" },
      });
    }
  };
  const serve = (overrides = {}) =>
    runService({
      root,
      repo: fixture.repo,
      lane: join(root, "lane"),
      tickMs: 20,
      timeLimitMs,
      floorGb: 1,
      freeDisk: () => 100,
      docker,
      prepare,
      sweep,
      prepareLimitMs,
      heartbeatMs,
      bootedAt,
      holdLane,
      worker,
      retryDelay: () => 50,
      cleanupRetryMs,
      lanes,
      freeMemory,
      threadOf,
      stop: stop.signal,
      log: () => {},
      keepAwake: () => () => {},
      strays,
      strayRetryMs,
      ...overrides,
    });
  let service = serve();
  const restart = async (overrides) => {
    const before = readJson(queuePaths(root).service)?.startedAt;
    stop.abort();
    await service;
    stop = new AbortController();
    service = serve(overrides);
    await waitFor(
      () => readJson(queuePaths(root).service)?.startedAt !== before,
      "the restarted service must beat",
    );
  };
  t.after(async () => {
    stop.abort();
    await service;
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    rmSync(fixture.repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const request = async (behavior, fields = {}) => {
    // Each behavior verifies its own commit: one commit with the same gates is one piece of work.
    if (!fields.head)
      fixture.git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        behavior,
      );
    const head = fields.head ?? fixture.git("rev-parse", "HEAD");
    const key = await submit(root, {
      // oxlint-disable-next-line eslint/no-dupe-keys -- the first head fixes the key's position and the last its value
      head,
      base: fixture.base,
      scope: "all",
      gates: { rust: true, js: true },
      branch: `refs/heads/${behavior}`,
      checkout: behavior,
      ...fields,
      head,
    });
    return waitFor(
      () => readJson(join(queuePaths(root).keys, key)),
      `submission ${behavior} was not answered`,
    );
  };
  const settled = (id) =>
    waitFor(() => {
      const found = listRequests(root).find((candidate) => candidate.id === id);
      return found && terminalStates.has(found.status.state) ? found : null;
    }, `request ${id} did not finish`);
  const finishHeld = () => held.splice(0).forEach((done) => done());
  return { root, fixture, calls, request, settled, service, restart, finishHeld };
}

async function waitFor(read, message, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    assert.ok(Date.now() < deadline, message);
    await sleep(20);
  }
}

test("the service records passes and check failures, and retries a machine failure in place", async (t) => {
  const { request, settled, calls } = harness(t);
  const pass = await request("pass");
  const fail = await request("fail");
  const flaky = await request("flaky-host");
  assert.equal((await settled(pass.id)).status.verdict, "PASS");
  const failed = await settled(fail.id);
  assert.equal(failed.status.state, "failed");
  assert.equal(failed.status.reason, "a test failed");
  const retried = await settled(flaky.id);
  assert.equal(retried.status.verdict, "PASS");
  assert.deepEqual(
    retried.status.attempts.map((attempt) => attempt.outcome),
    ["environment", "passed"],
  );
  assert.equal(calls.filter((call) => call.id === flaky.id).length, 2);
  assert.ok(
    existsSync(retried.status.result),
    "the result names the passing attempt's own receipt",
  );
  assert.match(retried.status.result, /attempts[\\/]2[\\/]result\.json$/u);
});

test("a hung run stops at its time limit and a run without a receipt is retried, never passed", async (t) => {
  const { root, request, settled, calls } = harness(t, { timeLimitMs: 300 });
  const hung = await request("hang");
  const stopped = await settled(hung.id);
  assert.equal(stopped.status.state, "failed");
  assert.equal(stopped.status.cause, "time limit");
  const crash = await request("crash");
  await waitFor(
    () => calls.filter((call) => call.id === crash.id).length >= 2,
    "a crash without a receipt must be retried",
  );
  const crashed = listRequests(root).find((candidate) => candidate.id === crash.id);
  assert.ok(
    !terminalStates.has(crashed.status.state),
    `a crash leaves the request waiting to retry, not ${crashed.status.state}`,
  );
  assert.ok(
    crashed.status.attempts.every(
      (attempt) => !attempt.outcome || attempt.outcome === "environment",
    ),
  );
});

test(
  "the supervisor stops everything a dead service started, restarts it, and its job takes the rest",
  { skip: process.platform !== "win32" && "job objects are Windows-only" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "dohc-queue-supervisor-"));
    t.after(async () => {
      // A failed run can leave processes behind; each names this folder on its command line, some with escaped separators.
      const folder = root.split(/[\\/]/u).at(-1);
      spawnSync(
        "pwsh.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${folder}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ],
        { windowsHide: true },
      );
      // Windows releases a killed process's handles shortly after it exits, so removal retries until then.
      for (let attempt = 0; ; attempt += 1) {
        try {
          rmSync(root, { recursive: true, force: true });
          return;
        } catch (error) {
          if (attempt >= 50 || !["EPERM", "EBUSY", "ENOTEMPTY"].includes(error.code)) throw error;
          await sleep(200);
        }
      }
    });
    const service = join(root, "service", "stub", "scripts", "verification");
    mkdirSync(service, { recursive: true });
    writeFileSync(join(root, "current"), "stub");
    // A command through the Windows job relay, as the verifier starts every command; it records its own pid.
    const command = `require("node:fs").appendFileSync(${JSON.stringify(join(root, "commands.log"))}, process.pid + "\\n"); setInterval(() => {}, 1000);`;
    writeFileSync(
      join(service, "queue-service.mjs"),
      `
    import { spawn } from "node:child_process";
    import { appendFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const { run } = await import(${JSON.stringify(new URL("./process.mjs", import.meta.url).href)});
    const root = process.argv[process.argv.indexOf("--root") + 1];
    for await (const chunk of process.stdin) if (String(chunk).includes("go")) break;
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    run(process.execPath, ["-e", ${JSON.stringify(command)}], { quietStdout: true }).catch(() => {});
    // Store PowerShell escapes every job, so a run stopped mid-test would leave this supervisor restarting stubs.
    setInterval(() => { try { process.kill(${process.pid}, 0); } catch (error) { if (error.code === "ESRCH") { try { process.kill(process.ppid); } catch {} process.exit(0); } } }, 1000);
    appendFileSync(join(root, "pids.log"), process.pid + " " + child.pid + "\\n");
    setInterval(() => writeFileSync(join(root, "service.json"), "{}"), 1000);
  `,
    );
    const supervisor = spawn(
      "pwsh.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        new URL("./queue-supervisor.ps1", import.meta.url).pathname.replace(
          /^\/([A-Za-z]:)/u,
          "$1",
        ),
        "-Root",
        root,
      ],
      { stdio: "ignore", windowsHide: true },
    );
    const lines = (name) =>
      existsSync(join(root, name))
        ? readFileSync(join(root, name), "utf8")
            .split(/\r?\n/u)
            .filter((line) => /^\d+( \d+)?$/u.test(line))
        : [];
    const generation = (n) =>
      waitFor(
        () => {
          const service = lines("pids.log")[n];
          const command = lines("commands.log")[n];
          return service && command ? [...service.split(" ").map(Number), Number(command)] : null;
        },
        `the supervisor must start service generation ${n + 1}`,
        60_000,
      );
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return error.code === "EPERM";
      }
    };
    const first = await generation(0);
    assert.ok(first.every(alive));
    spawnSync("taskkill.exe", ["/PID", String(first[0]), "/F"], { windowsHide: true });
    await waitFor(
      () => first.every((pid) => !alive(pid)),
      "everything the dead service started must stop",
      15_000,
    );
    const second = await generation(1);
    assert.ok(second.every(alive));
    spawnSync("taskkill.exe", ["/PID", String(supervisor.pid), "/F"], { windowsHide: true });
    await waitFor(
      () => second.every((pid) => !alive(pid)),
      "the service and everything it started must stop with the supervisor",
      15_000,
    );
  },
);

// Zombies hold a pid but no longer run.

/** Run pnpm verify:queue against a private queue root, without blocking the service in this process. */

test("a paused queue starts nothing, lets the run in flight finish, and moves again on resume", async (t) => {
  const { root, request, settled, calls, finishHeld } = harness(t, {
    lanes: () => 2,
    heartbeatMs: 50,
  });
  const state = (id) => listRequests(root).find((candidate) => candidate.id === id).status.state;
  const status = () => pauseStatus(root, serviceState(root), 0);
  const running = await request("held");
  await waitFor(() => calls.find((call) => call.id === running.id), "the first run must start");
  assert.equal((await pauseQueue(root, { reason: "updating drivers" })).changed, true);
  const waiting = await request("pass");
  // A later acceptance means the service has decided about the waiting request since it arrived.
  await request("pass", { branch: "refs/heads/later" });
  assert.equal(state(waiting.id), "queued", "a free lane takes nothing while paused");
  await waitFor(
    () => /^paused since \S+ \(updating drivers\): 1 running, no new runs start$/u.test(status()),
    "status must count the run in flight",
  );
  finishHeld();
  assert.equal(
    (await settled(running.id)).status.verdict,
    "PASS",
    "the run in flight finishes normally",
  );
  await waitFor(
    () => status() === "paused and idle: safe to restart",
    "status must say idle once the run ends",
  );
  await request("pass", { branch: "refs/heads/after-idle" });
  assert.equal(state(waiting.id), "queued", "an idle paused queue still starts nothing");
  assert.equal((await resumeQueue(root)).reason, "updating drivers");
  assert.equal(
    (await settled(waiting.id)).status.verdict,
    "PASS",
    "resume starts the line in its order",
  );
});
