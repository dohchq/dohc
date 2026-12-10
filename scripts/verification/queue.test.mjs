import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  attemptOutcome,
  cancel,
  listRequests,
  nextRequest,
  pauseQueue,
  pauseStatus,
  placeMove,
  placeSubmission,
  position,
  queuePaths,
  readJson,
  resumeQueue,
  serviceState,
  submit,
  terminalStates,
} from "./queue.mjs";
import { runService, sweepContainers } from "./queue-service.mjs";
import { failureKind, takeGrant } from "./verify.mjs";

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

test("the nightly run of main goes ahead of the line, and only a ready one does", () => {
  const first = entry("000000001-aaaaaa", { head: "h1" });
  const nightly = entry("000000009-nnnnnn", {
    head: "h9",
    branch: "refs/heads/main",
    checkout: "nightly",
    full: true,
    nightly: true,
  });
  const waiting = entry("000000008-mmmmmm", { head: "h8", nightly: true }, "queued", {
    notBefore: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(nextRequest([first, nightly], { diskOk: true, dockerOk: true }).id, nightly.id);
  assert.equal(
    nextRequest([first, waiting], { diskOk: true, dockerOk: true }).id,
    first.id,
    "a nightly in backoff holds back nobody",
  );
  assert.equal(
    position([first, nightly, entry("000000000-zzzzzz", { head: "h0" }, "running")], nightly.id),
    2,
  );
  assert.equal(position([first, nightly], first.id), 2);
});

test("a move puts a queued request first or before another, the line follows it, and the nightly still goes first", () => {
  const running = entry("000000001-aaaaaa", { head: "h1" }, "running");
  const a = entry("000000002-bbbbbb", { head: "h2" });
  const b = entry("000000003-cccccc", { head: "h3" });
  const c = entry("000000004-dddddd", { head: "h4" });
  const nightly = entry("000000005-eeeeee", { head: "h5", nightly: true });
  const passed = entry("000000006-ffffff", { head: "h6" }, "passed");
  const superseded = entry("000000007-gggggg", { head: "h7" }, "superseded", {
    supersededBy: c.id,
  });
  const health = { diskOk: true, dockerOk: true };
  const apply = (requests, move) => {
    const { orders, rejected } = placeMove(requests, move);
    assert.equal(rejected, undefined);
    return requests.map((row) =>
      orders.has(row.id) ? { ...row, status: { ...row.status, order: orders.get(row.id) } } : row,
    );
  };
  let requests = apply([running, a, b, c, passed, superseded], { id: c.id });
  assert.equal(nextRequest(requests, health).id, c.id, "--first starts it next");
  assert.deepEqual(
    [c, a, b].map((row) => position(requests, row.id)),
    [2, 3, 4],
  );
  assert.deepEqual(
    requests.map((row) => row.request.sequence),
    [1, 2, 3, 4, 6, 7],
    "a move changes no sequence",
  );
  assert.deepEqual(
    requests.map((row) => row.status.order ?? null),
    [null, 3, 4, 2, null, null],
    "the queued requests share out their own values again",
  );
  requests = apply(requests, { id: b.id, before: a.id });
  assert.deepEqual(
    [c, b, a].map((row) => position(requests, row.id)),
    [2, 3, 4],
    "--before puts it just ahead of the other",
  );
  // The running request keeps its sequence, so a retry after a machine failure comes back ahead of the line it left.
  const retried = requests.map((row) =>
    row.id === running.id ? { ...row, status: { ...row.status, state: "queued" } } : row,
  );
  assert.equal(nextRequest(retried, health).id, running.id);
  requests = [...requests, nightly];
  assert.equal(nextRequest(requests, health).id, nightly.id, "the nightly still goes first");
  assert.deepEqual(
    [nightly, c, b, a].map((row) => position(requests, row.id)),
    [2, 3, 4, 5],
  );
  const refused = (move) => placeMove(requests, move).rejected;
  assert.match(refused({ id: running.id }), /it is running\. Only a queued request can move\.$/u);
  assert.match(refused({ id: passed.id }), /it has already finished: passed/u);
  assert.match(refused({ id: superseded.id }), /replaced by 000000004-dddddd/u);
  assert.match(
    refused({ id: "000000009-zzzzzz" }),
    /^No verification request 000000009-zzzzzz\.$/u,
  );
  assert.match(
    refused({ id: a.id, before: running.id }),
    /before 000000001-aaaaaa: it is running/u,
    "nothing goes ahead of a running request",
  );
  assert.match(refused({ id: a.id, before: a.id }), /before itself/u);
  assert.equal(
    refused({ id: c.id, before: a.id }),
    `Cannot move ${c.id} before ${a.id}: ${c.id} is already ahead of ${a.id}. A move only brings a request forward.`,
  );
  assert.equal(
    refused({ id: a.id, before: nightly.id }),
    `Cannot move ${a.id} before ${nightly.id}: the nightly run always goes first. Use --first to put ${a.id} at the front of the rest of the line.`,
  );
  assert.match(
    placeMove(requests, { id: a.id }, new Set([a.id])).rejected,
    /it is running/u,
    "a request the service has started cannot move before its status says so",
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

test("a verifier takes its grant out of the environment its children inherit", () => {
  const env = {
    DOHC_VERIFICATION_GRANT: JSON.stringify({ request: "r", attempt: 1 }),
    DOHC_VERIFICATION_OUTPUT: "C:\\out",
    PATH: "x",
  };
  assert.deepEqual(takeGrant(env), { grant: { request: "r", attempt: 1 }, output: "C:\\out" });
  assert.deepEqual(env, { PATH: "x" });
  assert.deepEqual(takeGrant({}), { grant: null, output: null });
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

test("two lanes run two requests at once, each in its own checkout, and the next takes the freed one", async (t) => {
  const { root, request, settled, calls } = harness(t, { lanes: () => 2 });
  const state = (id) => listRequests(root).find((candidate) => candidate.id === id).status.state;
  const started = (id) => waitFor(() => calls.find((call) => call.id === id), `${id} must start`);
  const first = await request("hang");
  const second = await request("hang");
  const [one, two] = [await started(first.id), await started(second.id)];
  assert.notEqual(one.lane, two.lane, "each run has its own checkout");
  const third = await request("pass");
  // A later acceptance means the service has filled its lanes since the third arrived.
  await request("pass", { branch: "refs/heads/later" });
  assert.equal(state(third.id), "queued", "both lanes are busy");
  await cancel(root, first.id);
  assert.equal((await settled(first.id)).status.state, "cancelled");
  assert.equal(state(second.id), "running", "a stop reaches only its own run");
  const laneOf = (id) =>
    listRequests(root).find((candidate) => candidate.id === id).status.attempts[0].lane;
  assert.deepEqual(
    [laneOf(first.id), laneOf(second.id)],
    [one, two].map((call) => (call.lane.endsWith("-2") ? 2 : 1)),
    "each attempt names the lane it ran in",
  );
  const load = listRequests(root).find((candidate) => candidate.id === first.id).status.attempts[0]
    .load;
  assert.equal(load.lanes, 2);
  assert.equal(load.peakRuns, 2);
  assert.ok(
    load.minFreeMemGb > 0 && load.cpuBusyPercent >= 0 && load.cpuBusyPercent <= 100,
    JSON.stringify(load),
  );
  const finished = readFileSync(queuePaths(root).history, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((event) => event.event === "finished" && event.id === first.id);
  assert.deepEqual(finished.load, load);
  assert.equal((await settled(third.id)).status.verdict, "PASS");
  assert.equal(
    calls.find((call) => call.id === third.id).lane,
    one.lane,
    "the next run takes the freed checkout",
  );
  await cancel(root, second.id);
  assert.equal((await settled(second.id)).status.state, "cancelled");
});

test("a request's cleanup removes only its containers and their volumes, and the sweep never one another lane may be starting", async () => {
  let removed = [];
  const flags = [];
  const command = async (_, args) => {
    if (args[0] === "rm") {
      flags.push(args.filter((arg) => arg.startsWith("--")));
      removed.push(...args.slice(1).filter((arg) => !arg.startsWith("--")));
      return { stdout: "" };
    }
    const filters = args.filter((arg) => arg.includes("="));
    const found = filters.includes("label=dohc.verification=r1")
      ? "own"
      : filters.includes("status=exited")
        ? "exited"
        : filters.includes("status=created")
          ? "starting"
          : "";
    return { stdout: found };
  };
  assert.equal(await sweepContainers({ request: "r1", command }), 1);
  assert.deepEqual(removed, ["own"], "another request's container cannot fail this cleanup");
  removed = [];
  assert.equal(await sweepContainers({ command }), 1);
  assert.deepEqual(removed, ["exited"]);
  assert.deepEqual(
    flags,
    [
      ["--force", "--volumes"],
      ["--force", "--volumes"],
    ],
    "each removal takes the container's anonymous data volume with it",
  );
});

test("only one service serves a queue root", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-queue-single-"));
  const fixture = fixtureRepo();
  const stop = new AbortController();
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    rmSync(fixture.repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const options = {
    root,
    repo: fixture.repo,
    tickMs: 20,
    freeDisk: () => 100,
    floorGb: 1,
    docker: async () => true,
    threadOf: () => null,
    stop: stop.signal,
    log: () => {},
  };
  const first = runService(options);
  await waitFor(() => existsSync(queuePaths(root).service), "the first service must start");
  assert.equal(await runService(options), 0, "a second service on the same root exits at once");
  stop.abort();
  await first;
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

test("a malformed submission is rejected and the service keeps serving", async (t) => {
  const { root, fixture, request, settled } = harness(t);
  const key = await submit(root, {
    head: fixture.head,
    base: fixture.base,
    scope: "all",
    gates: { rust: true, js: true },
    branch: null,
  });
  const answer = await waitFor(
    () => readJson(join(queuePaths(root).keys, key)),
    "the malformed submission must be answered",
  );
  assert.match(answer.rejected, /names no checkout/u);
  const pass = await request("pass");
  assert.equal((await settled(pass.id)).status.verdict, "PASS");
});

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

test("one lane takes turns between two owners with unequal backlogs", async (t) => {
  const { root, request, settled, calls } = harness(t);
  // Paused, so the whole line is waiting before the first run starts.
  await pauseQueue(root, { reason: "submitting the line" });
  const owned = async (name, n) =>
    (await request("pass", { branch: `refs/heads/${name}-${n}`, ownerName: name })).id;
  const ann = [await owned("ann", 1), await owned("ann", 2), await owned("ann", 3)];
  const bob = [await owned("bob", 1), await owned("bob", 2)];
  await resumeQueue(root);
  for (const id of [...ann, ...bob]) assert.equal((await settled(id)).status.verdict, "PASS");
  assert.deepEqual(
    calls.map((call) => call.id),
    [ann[0], bob[0], ann[1], bob[1], ann[2]],
  );
});
