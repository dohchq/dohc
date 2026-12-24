import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { EngineRequestDeadlineError } from "@dohc/workspace-engine-client/daemon";
import {
  RelayClaimRefusedError,
  RelayConflictError,
  RelayUnauthorizedError,
  RelayUnreachableError,
} from "@dohc/workspace-contracts/relay";
import { CollectionMoveUnfinishedError } from "../ipc/errorWords";
import { RelayBusyError, RelayLimitReachedError } from "./engineRelayClient";
import { keepRetryAfter } from "./retryAfter";
import { collectionStopped, createSetupRetry, failureCode, setupStopped } from "./setupRetry";

const host = "sync.example.test";
const refused = (status: number, retryAfter?: string) =>
  keepRetryAfter(
    Object.assign(new Error(`refused ${status}`), { status }),
    new Response(null, { headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } }),
  );
const engine = (code: string, message: string) =>
  new DaemonRefusalError({ code, message, retry: "no" } as never, undefined);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const controller = new AbortController();
  const assertCurrent = vi.fn(async () => {});
  const retry = createSetupRetry({ signal: controller.signal, assertCurrent });
  const startedAt = Date.now();
  /** Runs a request that fails with each error in turn, then works. Answers how it ended, and when each try started. */
  const run = (errors: readonly unknown[], always = false) => {
    const tries: number[] = [];
    const outcome = retry
      .run(async () => {
        tries.push(Date.now() - startedAt);
        const error = always ? errors[0] : errors[tries.length - 1];
        if (error !== undefined) throw error;
        return "done";
      })
      .then(
        (value) => ({ value, at: Date.now() - startedAt }),
        (error: unknown) => ({ error, at: Date.now() - startedAt }),
      );
    return { outcome, tries };
  };
  return { controller, assertCurrent, run };
}

describe("a request of sync setup", () => {
  it.each([
    ["a full server", refused(429)],
    ["a proxy's timeout", refused(408)],
    ["a server fault", refused(500)],
    ["a server restarting", refused(503)],
    ["no connection", new TypeError("fetch failed")],
    ["a dropped answer", new TypeError("terminated")],
    ["a slow answer", new DOMException("timed out", "TimeoutError")],
    ["the engine finding the server busy", new RelayBusyError()],
    ["the engine not reaching the server", new RelayUnreachableError()],
    ["the engine not answering in time", new EngineRequestDeadlineError(1, "sync.claim", 1)],
    ["the engine meeting a server fault", engine("INTERNAL", "relay-server-internal")],
    ["the engine not reading the answer", engine("RELAY_INVALID_RESPONSE", "unreadable")],
    [
      "a Collection's move meeting any of these",
      new CollectionMoveUnfinishedError(host, { cause: refused(500) }),
    ],
  ])("goes again after %s", async (_what, error) => {
    const { run } = setup();
    const { outcome, tries } = run([error, error]);
    await vi.runAllTimersAsync();
    expect(await outcome).toEqual({ value: "done", at: 3_000 });
    expect(tries).toEqual([0, 1_000, 3_000]);
  });

  it.each([
    ["lost access", refused(403)],
    ["a missing home", refused(404)],
    ["a conflict", refused(409)],
    ["a full account", refused(413)],
    ["a full account, from the engine", new RelayLimitReachedError()],
    ["an ended sign-in", new RelayUnauthorizedError()],
    ["a refused claim", new RelayClaimRefusedError("Sync stopped.")],
    ["a changed key copy", new RelayConflictError()],
    ["the engine's own fault", engine("INTERNAL", "workspace operation failed")],
    ["a mistake in dohc", new TypeError("x is not a function")],
    [
      "a Collection the server refused",
      new CollectionMoveUnfinishedError(host, { cause: refused(413) }),
    ],
  ])("isn't sent again after %s", async (_what, error) => {
    const { run } = setup();
    const { outcome, tries } = run([error]);
    expect(await outcome).toEqual({ error, at: 0 });
    expect(tries).toEqual([0]);
    expect(setupStopped(error, { server: host })).toBeNull();
  });

  it("ends with the last failure when 30 seconds of tries don't help", async () => {
    const { run } = setup();
    const error = refused(503);
    const { outcome, tries } = run([error], true);
    await vi.runAllTimersAsync();
    expect(await outcome).toEqual({ error, at: 23_000 });
    expect(tries).toEqual([0, 1_000, 3_000, 7_000, 15_000, 23_000]);
  });

  it("waits as long as the server asks, in seconds or until a date", async () => {
    const { run } = setup();
    const date = new Date(Math.ceil(Date.now() / 1000) * 1000 + 30_000);
    const { outcome, tries } = run([refused(429, "12"), refused(429, "0")]);
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ value: "done" });
    // A server that asks for no wait still isn't asked again at once.
    expect(tries).toEqual([0, 12_000, 14_000]);

    const dated = setup();
    const next = dated.run([refused(503, date.toUTCString())]);
    await vi.runAllTimersAsync();
    expect(await next.outcome).toMatchObject({ value: "done" });
    expect(next.tries[1]).toBeGreaterThan(14_000);
  });

  it.each([
    ["31", "Wait a minute"],
    ["300", "Wait 5 minutes"],
    ["7200", "Wait 2 hours"],
  ])(
    "ends at once when the server asks for a wait of %s s, and says how long",
    async (after, words) => {
      const { run } = setup();
      const error = refused(429, after);
      const { outcome, tries } = run([error]);
      expect(await outcome).toEqual({ error, at: 0 });
      expect(tries).toEqual([0]);
      expect(setupStopped(error, { server: host })?.message).toBe(
        `dohc couldn't turn on sync because ${host} is busy. ${words}, then turn on sync again.`,
      );
    },
  );

  it("stops within a second when the window or the sign-in changes during a wait", async () => {
    const { run, assertCurrent } = setup();
    const { outcome, tries } = run([refused(429, "20")]);
    await vi.advanceTimersByTimeAsync(4_500);
    const signedOut = new Error("signed out");
    assertCurrent.mockRejectedValue(signedOut);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toEqual({ error: signedOut, at: 5_000 });
    expect(tries).toEqual([0]);
  });

  it("sends nothing once the window or the sign-in changed, not even a first try", async () => {
    const { run, assertCurrent, controller } = setup();
    const changed = new Error("changed");
    assertCurrent.mockRejectedValueOnce(changed);
    const first = run([]);
    expect(await first.outcome).toEqual({ error: changed, at: 0 });
    expect(first.tries).toEqual([]);

    controller.abort(changed);
    const second = run([]);
    expect(await second.outcome).toEqual({ error: changed, at: 0 });
    expect(second.tries).toEqual([]);
  });

  it("stops a wait at once when the home closes", async () => {
    const { run, controller } = setup();
    const { outcome, tries } = run([refused(429, "20")]);
    await vi.advanceTimersByTimeAsync(4_500);
    const closed = new Error("closed");
    controller.abort(closed);
    await vi.advanceTimersByTimeAsync(0);
    expect(await outcome).toEqual({ error: closed, at: 4_500 });
    expect(tries).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("says why setup stopped, what to do, and which Collection can't change until it moves", () => {
  const words = (error: unknown, readOnly?: string) =>
    setupStopped(error, { server: host, ...(readOnly ? { readOnly } : {}) })?.message;
  expect(words(new CollectionMoveUnfinishedError(host, { cause: refused(429) }), "Tasks")).toBe(
    `dohc couldn't turn on sync because ${host} is busy. Wait a minute, then turn on sync again. “Tasks” is read-only until then.`,
  );
  expect(words(refused(500))).toBe(
    `dohc couldn't turn on sync because ${host} had a problem. Wait a minute, then turn on sync again.`,
  );
  expect(words(new RelayUnreachableError())).toBe(
    `dohc couldn't turn on sync because it can't reach ${host}. Check your connection, then turn on sync again.`,
  );
});

it("says a Collection is read-only whatever stopped its move", () => {
  const words = (error: unknown, readOnly: boolean) =>
    collectionStopped(error, { server: host, name: "Tasks", readOnly }).message;
  expect(words(refused(429), true)).toBe(
    `dohc couldn't turn on sync because ${host} is busy. Wait a minute, then turn on sync again. “Tasks” is read-only until then.`,
  );
  const full = new Error("The server is full.");
  expect(words(full, false)).toBe(
    `dohc could not start syncing this workspace because it could not move Collection "Tasks" to ${host}. The server is full.`,
  );
  expect(words(full, true)).toBe(`${words(full, false)} “Tasks” is read-only until it moves.`);
  expect(collectionStopped(full, { server: host, name: "Tasks", readOnly: true }).cause).toBe(full);
});

it("logs a failure's kind and codes, never its words", () => {
  const cause = Object.assign(new Error("“Payroll” at C:/Users/person refused with token abc"), {
    status: 429,
  });
  expect(failureCode(new CollectionMoveUnfinishedError(host, { cause }))).toBe(
    "error=CollectionMoveUnfinishedError cause(error=Error status=429)",
  );
  expect(failureCode(engine("INTERNAL", "relay-server-internal"))).toBe(
    "error=DaemonRefusalError code=INTERNAL",
  );
});
