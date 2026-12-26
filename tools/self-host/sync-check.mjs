#!/usr/bin/env node
// Checks from outside that an edit saved by one device reaches another, and pings a monitor. See "Get an alert when
// edits stop arriving" in docs/how-to/self-host.md. It needs only Node 22 or later, so this file can run on any computer.
import { randomBytes } from "node:crypto";
import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const usage = `node sync-check.mjs sign-in --server https://HOST --state FILE
node sync-check.mjs run --state FILE
node sync-check.mjs sign-out --state FILE

sign-in   Signs in twice as the test account, through the server's own approval page, and writes FILE.
run       Saves one small edit as the first device and waits for the second to receive it. Run it every 5 minutes.
sign-out  Ends both sign-ins and deletes FILE. Stop the schedule and pause the monitor first.

FILE holds both sign-ins and the monitor's ping address. Keep it private.`;

const clientId = "dohc-desktop",
  // The relay API version whose sign-in, log and held read this file uses (packages/workspace-contracts/src/relayValues.ts).
  apiVersion = "5",
  // The relay stores a kind it doesn't know as it is. No dohc device writes or reads this one.
  editKind = "sync-check",
  homePrefix = "check-";
/** Failed runs in a row before the monitor hears a failure. */
export const failuresBeforeAlert = 3;

/** Milliseconds. The gateway holds a request for up to 30 s while a service restarts, and `request` outlasts that. */
export const defaultTimes = {
  request: 35_000,
  /** The whole check, so a run ends long before the next one starts. */
  run: 150_000,
  /** How long the second device waits before the first one saves, so its read is already open. */
  park: 1_000,
  hold: 25_000,
  /** A server that no longer tells waiting devices answers only when `hold` ends, which is later than this. */
  late: 10_000,
  ping: 10_000,
};

const checkFirst = {
  address:
    "that the server is on, then its DNS record, its certificate and anything in front of it, such as Cloudflare",
  account: "the workspace-api service and its log, then the accounts database",
  // After a write fails for lack of space, the relay refuses everything and restarts once its disk has room.
  sync: "the sync-relay service and its log, then free disk space and the accounts database. After a full disk, make room, and sync-relay then restarts by itself",
  signIn:
    "whether someone ended the test account's sign-ins or changed its password. Run sign-out, then sign-in again",
  checker: "for a newer sync-check.mjs in the server's release bundle",
};

/** Something that stopped working, in words for the person who runs the server, and where to look first. */
export class Trouble extends Error {
  constructor(what, look) {
    super(what);
    this.look = look;
  }
}

/** Sends one request. An error never carries the address's secrets or a sign-in. */
async function send(server, token, path, options = {}) {
  const {
    method = "GET",
    body,
    signal,
    times = defaultTimes,
    silent = [server, "address"],
  } = options;
  let response, text;
  try {
    response = await fetch(new URL(path, server), {
      method,
      redirect: "manual",
      headers: {
        "user-agent": "dohc-sync-check",
        "x-dohc-api-version": apiVersion,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(times.request), ...(signal ? [signal] : [])]),
    });
    text = await response.text();
  } catch (error) {
    const reason =
      error.name === "TimeoutError"
        ? "no answer in time"
        : (error.cause?.code ?? "connection failed");
    throw new Trouble(`${silent[0]} did not answer (${reason}).`, silent[1]);
  }
  // Cloudflare's own answers when it cannot reach the server behind it.
  if (response.status >= 520 && response.status <= 530)
    throw new Trouble(
      `Cloudflare could not reach ${server} (status ${response.status}).`,
      "address",
    );
  let answer = null;
  try {
    answer = JSON.parse(text);
  } catch {
    /* A gateway's own error page. */
  }
  return { status: response.status, answer };
}

/** Sends a request to the sync service, and says what `doing` failed on any other answer. */
async function sync(state, token, path, doing, options) {
  // The account service answered at the same address just before.
  const silent = ["The sync service", "sync"],
    { status, answer } = await send(state.server, token, path, { ...options, silent });
  if (status === 200 && answer) return answer;
  if (status === 401) throw new Trouble("The test account's sign-in has ended.", "signIn");
  const code = /^[a-z_-]{1,64}$/.test(answer?.code ?? "") ? `, ${answer.code}` : "";
  throw new Trouble(
    `The sync service could not ${doing} (status ${status}${code}).`,
    code.includes("api_version") ? "checker" : "sync",
  );
}

async function session(server, token, options) {
  const { status, answer } = await send(server, token, "/api/auth/get-session", options);
  if (status !== 200)
    throw new Trouble(
      `The account service could not check a sign-in (status ${status}).`,
      "account",
    );
  // An ended sign-in answers 200 with null.
  if (!answer?.user?.id || !answer.session?.id)
    throw new Trouble("The test account's sign-in has ended.", "signIn");
  return answer;
}

/** Saves one edit as the first device, and returns once the second device has heard of it and read it. */
async function checkOnce(state, times) {
  const [writer, reader] = state.tokens,
    log = `/sync/${state.home}/log`,
    stop = new AbortController(),
    options = { times, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(times.run)]) };
  // The sync service checks sign-ins itself, so only this request notices a stopped account service.
  await session(state.server, writer, options);

  // Reads to the end and says whether an edit from `device` was there. Progress survives a read that is cut short.
  const readOn = async (device) => {
    for (let found = false; ;) {
      const page = await sync(
        state,
        reader,
        `${log}?since=${state.since}&limit=500&includeReferences=false`,
        "read edits",
        options,
      );
      found ||= page.ops.some((op) => op.originId === device && op.opKind === editKind);
      state.since = page.nextCursor;
      if (!page.hasMore) return found;
    }
  };

  try {
    // Edits that an earlier failed run left behind.
    await readOn();
    const heard = sync(
      state,
      reader,
      `${log}?since=${state.since}&hold=${times.hold}`,
      "tell a waiting device about an edit",
      options,
    ).then(({ hasMore }) => ({ told: hasMore, at: performance.now() }));
    heard.catch(() => {});
    await sleep(times.park);
    // A new device name each time: an edit whose answer was lost can never clash with the next run's.
    const device = randomBytes(6).toString("hex"),
      sent = performance.now();
    await sync(state, writer, log, "save an edit", {
      ...options,
      method: "POST",
      body: {
        originId: device,
        ops: [{ originSeq: 0, opKind: editKind, payload: {}, recordedAtMs: Date.now() }],
      },
    });
    const saving = performance.now() - sent,
      { told, at } = await heard,
      seconds = (ms) => `${Math.round(ms / 1000)} seconds`;
    if (!(await readOn(device))) {
      // A server restored from a backup numbers its edits from an earlier point. Read from the start next time.
      state.since = 0;
      throw new Trouble("The server saved an edit, but a second device cannot read it.", "sync");
    }
    if (saving > times.late)
      throw new Trouble(`The server took ${seconds(saving)} to save an edit.`, "sync");
    // The relay also answers early, with nothing, when it cannot keep a device waiting.
    if (!told)
      throw new Trouble("The server saved an edit, but did not tell a waiting device.", "sync");
    if (at - sent > times.late)
      throw new Trouble(`An edit took ${seconds(at - sent)} to reach a waiting device.`, "sync");
    return Math.max(0, Math.round(at - sent));
  } finally {
    stop.abort();
  }
}

function readState(file) {
  const stats = statSync(file, { throwIfNoEntry: false });
  if (!stats?.isFile()) throw new Error(`${file} does not exist. Run sign-in first.`);
  if (process.platform !== "win32" && stats.mode & 0o077)
    throw new Error(`${file} holds sign-ins. Make it private with chmod 600, then try again.`);
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Replaces the file in one step, so an interrupted run never loses the sign-ins. */
function writeState(file, state) {
  const next = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(next, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(next, file);
  } finally {
    rmSync(next, { force: true });
  }
}

/** Tells the monitor, with up to three tries. Its address is a secret, so no error names it. */
async function ping(address, failed, text, times) {
  const url = new URL(address);
  if (failed) url.pathname = `${url.pathname.replace(/\/$/, "")}/fail`;
  for (let tries = 1; tries <= 3; tries++) {
    if (tries > 1) await sleep(times.park);
    try {
      const { ok } = await fetch(url, {
        method: "POST",
        body: text,
        signal: AbortSignal.timeout(times.ping),
      });
      if (ok) return true;
    } catch {
      /* Tried again below. */
    }
  }
  return false;
}

/** One scheduled check. Returns whether edits arrive and the monitor knows. */
export async function runCheck(file, { times = defaultTimes, say = console.log } = {}) {
  const state = readState(file);
  let text, trouble;
  try {
    const waited = await checkOnce(state, times);
    text = `Edits arrive on ${state.server}. The second device heard of this one ${waited} ms after it was sent.`;
    state.failures = 0;
    state.failingSince = null;
  } catch (error) {
    if (!(error instanceof Trouble)) throw error;
    trouble = error;
    state.failures += 1;
    state.failingSince ??= new Date().toISOString();
    text =
      `Syncing is not working on ${state.server}. ${error.message}\n` +
      `Failing since ${state.failingSince}, ${state.failures} ${state.failures === 1 ? "check" : "checks"} in a row.\n` +
      `Check first: ${checkFirst[error.look]}.`;
  }
  writeState(file, state);
  say(text);
  if (trouble && state.failures < failuresBeforeAlert) return false;
  if (await ping(state.ping, Boolean(trouble), text, times)) return !trouble;
  say("The monitor did not accept this report. It alerts when reports stop.");
  return false;
}

async function approve(server, name, host) {
  const start = await send(server, null, "/api/auth/device/code", {
    method: "POST",
    body: { client_id: clientId },
  });
  if (start.status !== 200 || !start.answer?.device_code || !start.answer.user_code)
    throw new Error(`${server} did not start a sign-in (status ${start.status}).`);
  const page = new URL("/device", server);
  page.searchParams.set("user_code", start.answer.user_code);
  host.say(`Sign in as the test account, then approve the ${name} device: ${page.href}`);
  const ends = Date.now() + start.answer.expires_in * 1000;
  let interval = (start.answer.interval ?? 5) * 1000;
  while (Date.now() < ends) {
    await host.sleep(interval);
    const { status, answer } = await send(server, null, "/api/auth/device/token", {
      method: "POST",
      body: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: start.answer.device_code,
        client_id: clientId,
      },
    });
    if (status === 200 && answer?.access_token) return answer.access_token;
    if (answer?.error === "slow_down") interval += 5_000;
    else if (answer?.error !== "authorization_pending")
      throw new Error(
        `The ${name} device was not approved (${answer?.error ?? `status ${status}`}).`,
      );
  }
  throw new Error(`The ${name} device was not approved in time.`);
}

const signOutOnce = async (server, token) => {
  const { status } = await send(server, token, "/api/auth/sign-out", { method: "POST", body: {} });
  // An already ended sign-in is refused, which is as good.
  if (status !== 200 && status !== 401)
    throw new Error(`${server} did not end a sign-in (status ${status}). Try sign-out again.`);
};

function serverAddress(value) {
  const url = URL.canParse(value) ? new URL(value) : undefined,
    local = ["localhost", "127.0.0.1"].includes(url?.hostname);
  if (url?.origin !== value || (url.protocol !== "https:" && !(local && url.protocol === "http:")))
    throw new Error(
      "Set --server to the server's public address, such as https://dohc.your-domain.com.",
    );
  return value;
}

export async function signIn(file, address, host) {
  const server = serverAddress(address);
  if (existsSync(file)) throw new Error(`${file} already exists. Run sign-out first.`);
  const monitor = (await host.ask("Monitor's ping address: ")).trim(),
    monitorUrl = URL.canParse(monitor) ? new URL(monitor) : undefined;
  if (monitorUrl?.protocol !== "https:" && monitorUrl?.hostname !== "127.0.0.1")
    throw new Error("The ping address must start with https://.");
  const tokens = [];
  try {
    const seen = [];
    for (const name of ["first", "second"]) {
      const token = await approve(server, name, host);
      tokens.push(token);
      seen.push(await session(server, token));
    }
    const [first, second] = seen;
    if (first.user.id !== second.user.id || first.session.id === second.session.id)
      throw new Error("Approve both devices from the same test account.");
    // The browser may hold the operator's own sign-in. These two would reach everything that account owns.
    const answer = await host.ask(
      `Both devices are signed in as ${first.user.email}. Type that address if it is the test account: `,
    );
    if (answer.trim().toLowerCase() !== first.user.email.toLowerCase())
      throw new Error("Stopped. Sign in to the server as the test account, then try again.");
    const { workspaces } = await sync(
      { server },
      tokens[0],
      "/sync/account/workspaces",
      "list homes",
    );
    const { received, nextCursor } = await sync(
      { server },
      tokens[0],
      "/sync/shares?received=true",
      "list received shares",
    );
    if (
      received.length ||
      // Only an account with a long sharing history has a second page.
      nextCursor ||
      workspaces.some(({ workspaceId }) => !workspaceId.startsWith(homePrefix))
    )
      throw new Error(
        `${first.user.email} has work of its own or shared with it. Use an account made only for this check.`,
      );
    const home = workspaces[0]?.workspaceId ?? `${homePrefix}${randomBytes(5).toString("hex")}`;
    await sync({ server }, tokens[0], "/sync/workspaces", "create the test home", {
      method: "POST",
      body: { workspaceId: home },
    });
    writeState(file, {
      server,
      ping: monitor,
      home,
      tokens,
      since: 0,
      failures: 0,
      failingSince: null,
    });
    host.say(`The test account's user ID is ${first.user.id}.`);
  } catch (error) {
    for (const token of tokens)
      await signOutOnce(server, token).catch((problem) => host.say(problem.message));
    throw error;
  }
  host.say(`Wrote ${file}. Try it with run, then schedule run every 5 minutes.`);
}

export async function signOut(file, host) {
  const state = readState(file);
  // The file stays until both sign-ins have ended, so a failure here can be tried again.
  for (const token of state.tokens) await signOutOnce(state.server, token);
  rmSync(file);
  host.say(`Ended both sign-ins and deleted ${file}.`);
}

async function main(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { server: { type: "string" }, state: { type: "string" } },
    });
  } catch {
    throw new Error(usage);
  }
  const { positionals, values } = parsed,
    [command] = positionals;
  if (
    positionals.length !== 1 ||
    !["sign-in", "run", "sign-out"].includes(command) ||
    !values.state ||
    (command === "sign-in") !== Boolean(values.server)
  )
    throw new Error(usage);
  const file = resolve(values.state);
  if (command === "run") return await runCheck(file);
  const lines = createInterface({ input: process.stdin, output: process.stdout }),
    host = { say: console.log, ask: (question) => lines.question(question), sleep };
  try {
    if (command === "sign-in") await signIn(file, values.server, host);
    else await signOut(file, host);
  } finally {
    lines.close();
  }
  return true;
}

// Standalone copies also support Node 22 before import.meta.main.
if (
  import.meta.main ??
  (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)
) {
  try {
    if (!(await main(process.argv.slice(2)))) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
