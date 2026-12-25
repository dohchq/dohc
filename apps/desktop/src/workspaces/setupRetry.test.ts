import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { RelayUnauthorizedError } from "@dohc/workspace-contracts/relay";
import { CollectionMoveUnfinishedError } from "../ipc/errorWords";
import { keepRetryAfter } from "./retryAfter";
import { createSetupRetry, failureCode, setupStopped } from "./setupRetry";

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
  const run = (errors: readonly unknown[]) => {
    const tries: number[] = [];
    const outcome = retry
      .run(async () => {
        tries.push(Date.now() - startedAt);
        const error = errors[tries.length - 1];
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
  it.each([["a server restarting", refused(503)]])("goes again after %s", async (_what, error) => {
    const { run } = setup();
    const { outcome, tries } = run([error, error]);
    await vi.runAllTimersAsync();
    expect(await outcome).toEqual({ value: "done", at: 3_000 });
    expect(tries).toEqual([0, 1_000, 3_000]);
  });

  it.each([["an ended sign-in", new RelayUnauthorizedError()]])(
    "isn't sent again after %s",
    async (_what, error) => {
      const { run } = setup();
      const { outcome, tries } = run([error]);
      expect(await outcome).toEqual({ error, at: 0 });
      expect(tries).toEqual([0]);
      expect(setupStopped(error, { server: host })).toBeNull();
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
