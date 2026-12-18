import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorState, runDetails, startMonitor } from "./queue-monitor.mjs";
import { pauseQueue, queuePaths, readPause, writeJson } from "./queue.mjs";

const now = Date.parse("2026-10-15T12:00:00Z");
const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
const head = "a".repeat(40),
  base = "b".repeat(40);

async function queueRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "dohc-monitor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = queuePaths(root);
  const add = async (id, request, status) => {
    await writeJson(join(paths.request(id), "request.json"), {
      head,
      base,
      scope: "all",
      checkout: "C:\\w\\x",
      submittedAt: iso(300),
      sequence: Number(id.slice(0, 9)),
      ...request,
      id,
    });
    await writeJson(join(paths.request(id), "status.json"), status);
  };
  await add(
    "000000001-aaaaaa",
    { branch: "refs/heads/old" },
    {
      state: "passed",
      updatedAt: iso(9 * 1440),
      attempts: [
        { n: 1, startedAt: iso(9 * 1440 + 30), endedAt: iso(9 * 1440), outcome: "passed" },
      ],
    },
  );
  await add(
    "000000002-bbbbbb",
    { branch: "refs/heads/done" },
    {
      state: "passed",
      attempts: [
        {
          n: 1,
          startedAt: iso(200),
          endedAt: iso(190),
          outcome: "environment",
          cause: "service restart",
          lane: 1,
          awakeMs: 600_000,
        },
        {
          n: 2,
          startedAt: iso(180),
          endedAt: iso(150),
          outcome: "passed",
          cause: "pass",
          lane: 1,
          awakeMs: 1_800_000,
          flaky: [{ step: "rust", test: "engine::settles" }],
        },
      ],
    },
  );
  await add(
    "000000003-cccccc",
    { branch: "refs/heads/now" },
    { state: "running", attempts: [{ n: 1, startedAt: iso(10), lane: 2 }] },
  );
  await writeJson(join(paths.attempt("000000003-cccccc", 1), "result.json"), {
    verdict: "RUNNING",
    steps: [
      { name: "install", verdict: "PASS", seconds: 2.4 },
      { name: "tests", verdict: "RUNNING", startedAt: iso(8) },
      { name: "rust", verdict: "RUNNING", startedAt: iso(9) },
    ],
  });
  for (const [name, minutesAgo] of [
    ["worker.log", 5],
    ["rust.log", 1],
  ]) {
    writeFileSync(join(paths.attempt("000000003-cccccc", 1), name), `${name}\n`);
    utimesSync(
      join(paths.attempt("000000003-cccccc", 1), name),
      new Date(now - minutesAgo * 60_000),
      new Date(now - minutesAgo * 60_000),
    );
  }
  await add(
    "000000004-dddddd",
    { branch: "refs/heads/again" },
    {
      state: "queued",
      waiting: "Docker did not answer. Retrying.",
      attempts: [{ n: 1, startedAt: iso(60), endedAt: iso(55), outcome: "environment" }],
    },
  );
  await add(
    "000000005-eeeeee",
    { branch: "refs/heads/main", checkout: "nightly", nightly: true },
    { state: "queued", attempts: [] },
  );
  await writeJson(paths.service, {
    protocol: 1,
    pid: 1,
    commit: "c".repeat(40),
    startedAt: iso(500),
    heartbeatAt: iso(0.1),
    lanes: 2,
    running: [
      {
        id: "000000003-cccccc",
        attempt: 1,
        checkout: "C:\\w\\_verification\\lane-2",
        phase: "verifying",
        startedAt: iso(10),
        awakeMs: 540_000,
      },
    ],
    health: { cpuBusyPercent: 40, freeMemGb: 20 },
  });
  const event = (minutesAgo, fields) =>
    appendFileSync(
      paths.history,
      `${JSON.stringify({ at: iso(minutesAgo), event: "finished", ...fields })}\n`,
    );
  event(9 * 1440, {
    flaky: [{ step: "rust", test: "engine::settles" }],
    slowest: [{ step: "desktop", test: "states page", seconds: 900 }],
  });
  event(150, {
    outcome: "passed",
    steps: { tests: 1000, rust: 900 },
    flaky: [
      { step: "rust", test: "engine::settles" },
      { step: "repository", test: "heartbeat", passedAlone: true },
    ],
    slowest: [
      { step: "desktop", test: "states page", seconds: 280 },
      { step: "rust", test: "capture", seconds: 80 },
    ],
  });
  event(100, {
    outcome: "passed",
    steps: { tests: 1200 },
    flaky: [
      { step: "rust", test: "engine::settles" },
      { step: "repository", test: "heartbeat" },
    ],
    slowest: [{ step: "desktop", test: "states page", seconds: 260 }],
  });
  appendFileSync(paths.history, "a torn line\n");
  return root;
}

test("the snapshot shows the week's attempts with their lanes, the line in order, and the week's flaky and slow tests", async (t) => {
  const root = await queueRoot(t);
  const state = monitorState(root, { now });
  assert.equal(state.service.alive, true);
  assert.equal(state.service.lanes, 2);
  assert.deepEqual(
    state.runs.map((run) => [run.id, run.attempt, run.outcome, run.lane]),
    [
      ["000000002-bbbbbb", 1, "environment", 1],
      ["000000002-bbbbbb", 2, "passed", 1],
      ["000000004-dddddd", 1, "environment", null],
      ["000000003-cccccc", 1, "running", 2],
    ],
    "an attempt older than the week is left out, and each keeps its lane",
  );
  const running = state.runs.find((run) => run.outcome === "running");
  assert.deepEqual(
    running.steps.map((step) => [step.name, step.verdict, step.seconds]),
    [
      ["install", "PASS", 2],
      ["tests", "RUNNING", null],
      ["rust", "RUNNING", null],
    ],
    "a running attempt shows its steps from its receipt so far",
  );
  assert.deepEqual(
    [running.awakeMs, running.phase, running.head],
    [540_000, "verifying", head.slice(0, 12)],
  );
  assert.deepEqual(
    running.logs.map((log) => log.file),
    ["rust.log", "worker.log"],
    "its logs, the most recently written first",
  );
  assert.deepEqual(
    state.stepTimes.map((step) => [step.name, step.runs, step.medianSeconds]),
    [
      ["tests", 2, 1200],
      ["rust", 1, 900],
    ],
    "each step's median in the week's passing runs",
  );
  assert.equal(state.runs.find((run) => run.outcome === "passed").flaky, 1);
  assert.equal(state.typicalMs, 1_800_000);
  assert.deepEqual(
    state.queued.map((entry) => [entry.branch, entry.retry, entry.nightly]),
    [
      ["main (nightly)", false, true],
      ["again", true, false],
    ],
    "the nightly run goes first",
  );
  assert.equal(state.queued[1].waiting, "Docker did not answer. Retrying.");
  assert.deepEqual(
    state.flaky.map((item) => [item.test, item.flaky, item.passedAlone]),
    [
      ["heartbeat", 1, 1],
      ["engine::settles", 2, 0],
    ],
    "only this week's flaky tests count, and a test that passed alone, which would have failed the gate, counts apart and goes first",
  );
  assert.deepEqual(
    state.slowest.map((item) => [item.test, item.runs, item.totalSeconds]),
    [
      ["states page", 2, 540],
      ["capture", 1, 80],
    ],
  );
  assert.deepEqual(state.nightly, {
    id: "000000005-eeeeee",
    head: head.slice(0, 12),
    state: "queued",
    at: null,
  });
  assert.equal(state.lastNightlyPass, null);
});

test("run details show a failing step's test summary and never read a file outside the attempt", async (t) => {
  const root = await queueRoot(t);
  const folder = queuePaths(root).attempt("000000002-bbbbbb", 2);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "repository.log"),
    `${"✔ passes\n".repeat(500)}✖ failing tests:\n\ntest at scripts\\a.test.mjs:1:1\n\x1b[31m✖ the heartbeat keeps\x1b[39m\n`,
  );
  writeFileSync(join(root, "outside.log"), "a secret");
  await writeJson(join(folder, "result.json"), {
    verdict: "FAIL",
    error: "tests failed",
    steps: [
      { name: "tests", verdict: "FAIL", seconds: 1460.4, log: join(folder, "repository.log") },
      { name: "rust", verdict: "FAIL", log: join(root, "outside.log") },
      { name: "typecheck", verdict: "PASS", seconds: 30, log: join(folder, "repository.log") },
    ],
  });
  const details = runDetails(root, "000000002-bbbbbb", "2");
  assert.equal(details.branch, "done");
  assert.deepEqual(
    details.steps.map((step) => [step.name, step.verdict, step.seconds]),
    [
      ["tests", "FAIL", 1460],
      ["rust", "FAIL", null],
      ["typecheck", "PASS", 30],
    ],
  );
  assert.equal(
    details.steps[0].excerpt,
    "✖ failing tests:\n\ntest at scripts\\a.test.mjs:1:1\n✖ the heartbeat keeps\n",
    "the excerpt starts at the runner's summary, without colors",
  );
  assert.equal(details.steps[1].excerpt, null, "a log outside the attempt's folder is never read");
  assert.equal(details.steps[2].excerpt, null, "a passing step's log is not sent");
  assert.equal(runDetails(root, "../../000000002-bbbbbb", "2"), null);
  assert.equal(runDetails(root, "000000002-bbbbbb", "2/../../1"), null);
  assert.equal(
    runDetails(root, "000000009-ffffff", "1"),
    null,
    "a request that is gone has no details",
  );
});

function get(
  port,
  path,
  { host = `127.0.0.1:${port}`, method = "GET", headers = {}, body, chunked = false } = {},
) {
  return new Promise((done, fail) => {
    const call = httpRequest(
      { host: "127.0.0.1", port, path, method, headers: { host, ...headers } },
      (response) => {
        let text = "";
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () =>
          done({
            status: response.statusCode,
            type: response.headers["content-type"],
            headers: response.headers,
            body: text,
          }),
        );
      },
    );
    call.on("error", fail);
    if (chunked) {
      call.write(body.slice(0, 10));
      call.end(body.slice(10));
    } else call.end(body);
  });
}

test("the server answers reads only on this host's names and the tailnet", async (t) => {
  const root = await queueRoot(t);
  const server = startMonitor({ root, port: 0, now: () => now });
  t.after(() => server.close());
  if (!server.listening) await once(server, "listening");
  const { port } = server.address();
  const page = await get(port, "/");
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>Verification queue<\/title>/u);
  const state = await get(port, "/api/state");
  assert.equal(state.type, "application/json");
  assert.equal(JSON.parse(state.body).runs.length > 0, true);
  assert.equal(
    (await get(port, "/api/state", { host: "pc.example.ts.net:8446" })).status,
    200,
    "the tailnet name reaches the page",
  );
  assert.equal(
    (await get(port, "/api/state", { host: "attacker.example" })).status,
    403,
    "a name rebound to this host does not",
  );
  assert.equal(
    (
      await get(port, "/api/state", {
        host: "pc.example.ts.net:8446",
        headers: { "tailscale-funnel-request": "?1" },
      })
    ).status,
    403,
    "a request through Funnel does not",
  );
  assert.equal((await get(port, "/api/state", { method: "POST" })).status, 405);
  assert.equal((await get(port, "/api/run?id=000000002-bbbbbb&attempt=7")).status, 404);
  assert.equal((await get(port, "/elsewhere")).status, 404);
  const script = await get(port, "/app.js");
  assert.equal(script.status, 200);
  assert.match(script.type, /javascript/u);
  assert.doesNotMatch(
    script.body,
    /\/log\?/u,
    "uBlock Origin's default lists block URLs like /log?id=, so the page must not request one",
  );
  assert.equal(
    (await get(port, "/api/output?id=000000003-cccccc&attempt=1&file=..%2F..%2Fstatus.json"))
      .status,
    404,
  );
  assert.equal(
    JSON.parse((await get(port, "/api/output?id=000000003-cccccc&attempt=1&file=rust.log")).body)
      .text,
    "rust.log\n",
  );
  assert.equal(JSON.parse((await get(port, "/api/load?days=7")).body).samples.length, 288);
});

/** A throwaway verification slot root, so no test reads or changes the host's lanes. */
function slotRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "dohc-monitor-slots-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function monitor(t, root, options = {}) {
  const slots = "slotRoot" in options ? options.slotRoot : slotRoot(t);
  // A Mac refuses the lane switch; these tests choose, so they read the same on every host.
  const server = startMonitor({
    root,
    port: 0,
    now: () => now,
    oneLane: false,
    ...options,
    slotRoot: slots,
  });
  t.after(() => server.close());
  if (!server.listening) await once(server, "listening");
  const { port } = server.address();
  // A write as the page sends it: a JSON POST that names the page's origin, which each option can change. A GET carries no body, as from a browser.
  const write = (
    path,
    body,
    {
      host = `127.0.0.1:${port}`,
      origin = `http://${host}`,
      type = "application/json",
      method = "POST",
      chunked = false,
      headers = {},
    } = {},
  ) =>
    get(port, path, {
      host,
      method,
      chunked,
      body: typeof body === "string" || body === undefined ? body : JSON.stringify(body),
      headers: {
        ...(origin === null ? {} : { origin }),
        ...(type === null ? {} : { "content-type": type }),
        ...headers,
      },
    });
  const state = async () => JSON.parse((await get(port, "/api/state")).body);
  return { port, write, state, slots };
}

// Writes the server refuses before reading what they ask for: [name, body, options, status].
const refusals = [
  ["another site's origin", {}, { origin: "http://attacker.example" }, 403],
  ["another origin on this host", {}, { origin: "http://127.0.0.1:3000" }, 403],
  ["no origin", {}, { origin: null }, 403],
  ["an opaque origin", {}, { origin: "null" }, 403],
  ["a form's content type", "reason=x", { type: "application/x-www-form-urlencoded" }, 415],
  ["plain text", "{}", { type: "text/plain" }, 415],
  ["no content type", "{}", { type: null }, 415],
  ["a GET", undefined, { method: "GET" }, 405],
  ["a PUT", {}, { method: "PUT" }, 405],
  ["a body over the limit", { reason: "x".repeat(5000) }, {}, 413],
  [
    "a body over the limit sent without a length",
    { reason: "x".repeat(5000) },
    { chunked: true },
    413,
  ],
  ["a body that is not an object", "[]", {}, 400],
  ["a body that is not JSON", "{", {}, 400],
  ["a reason that is not text", { reason: { text: "x" } }, {}, 400],
  [
    "a name rebound to this host",
    {},
    { host: "attacker.example", origin: "http://attacker.example" },
    403,
  ],
  [
    "a request through Funnel",
    {},
    {
      host: "pc.example.ts.net",
      origin: "https://pc.example.ts.net",
      headers: { "tailscale-funnel-request": "?1" },
    },
    403,
  ],
];

test("a write is refused with a status, and changes nothing, unless it is a small JSON POST from the page's own origin on an allowed host", async (t) => {
  const root = await queueRoot(t);
  const { write } = await monitor(t, root);
  for (const [name, body, options, status] of refusals) {
    const answer = await write("/api/pause", body, options);
    assert.equal(answer.status, status, name);
    assert.equal(
      answer.headers.connection,
      options.method === "GET" ? "keep-alive" : "close",
      `${name} closes its connection unless it is a GET`,
    );
    assert.equal(readPause(root), null, `${name} must not pause the queue`);
  }
  assert.equal((await write("/api/pause", undefined, { method: "GET" })).headers.allow, "POST");
  const { pause } = await pauseQueue(root, { reason: "drivers" });
  for (const [name, body, options, status] of refusals) {
    assert.equal((await write("/api/resume", body, options)).status, status, name);
    assert.deepEqual(readPause(root), pause, `${name} must not resume the queue`);
  }
  // A cross-site JSON POST first asks with a preflight, which grants nothing.
  const preflight = await write("/api/pause", undefined, {
    method: "OPTIONS",
    origin: "http://attacker.example",
    type: null,
  });
  assert.equal(preflight.status, 405);
  assert.deepEqual(
    Object.keys(preflight.headers).filter((name) => name.startsWith("access-control-")),
    [],
    "no answer grants another origin",
  );
});
