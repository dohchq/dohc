import { afterEach, expect, it, vi } from "vitest";
import { abortable, BrowserControlError, SessionControl } from "./browserSessionControl";

afterEach(() => {
  vi.useRealTimers();
});

const reason = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof BrowserControlError ? error.reason : String(error)),
  );

it("observes a later failure even when the caller already stopped waiting", async () => {
  const work = Promise.withResolvers<void>();
  const stopped = new Error("Stopped");
  await expect(abortable(work.promise, AbortSignal.abort(stopped))).rejects.toBe(stopped);
  work.reject(new Error("Late failure"));
  // Let an unhandled rejection surface before the test ends.
  await new Promise<void>((resolve) => setImmediate(resolve));
});

it("runs one agent's writes in order and keeps other agents out while it holds the page", async () => {
  const control = new SessionControl();
  const order: string[] = [];
  let release = () => {};
  const first = control.agent("a", async () => {
    order.push("first starts");
    await new Promise<void>((resolve) => (release = resolve));
    order.push("first ends");
    return 1;
  });
  const second = control.agent("a", async () => (order.push("second"), 2));
  await Promise.resolve();
  expect(control.controller).toBe("agent");
  release();
  expect(await Promise.all([first, second])).toEqual([1, 2]);
  expect(order).toEqual(["first starts", "first ends", "second"]);
  expect(control.agentId).toBe("a");
  expect(await reason(control.agent("b", async () => 0))).toBe("agentMismatch");
});

it("gives the page to the person at once, aborting the agent's running and queued writes", async () => {
  const onChange = vi.fn();
  const control = new SessionControl({ onChange });
  const seen: AbortSignal[] = [];
  const running = control.agent("a", (signal) => {
    seen.push(signal);
    return new Promise(() => {});
  });
  const queued = control.agent("a", async () => "never");
  await Promise.resolve();
  control.noteHumanInput();
  expect(await reason(running)).toBe("humanControl");
  expect(await reason(queued)).toBe("humanControl");
  expect(seen[0]!.aborted).toBe(true);
  expect(control.controller).toBe("human");
  expect(control.generation).toBe(1);
  expect(onChange).toHaveBeenLastCalledWith();
  expect(await reason(control.agent("a", async () => 0))).toBe("humanControl");
  // Reads go on while the person holds the page.
  expect(await control.observe(async () => "read")).toBe("read");
});

it("releases control after the page is left alone, so the next agent can pick it up", async () => {
  vi.useFakeTimers();
  const control = new SessionControl({ idleMs: 1_000 });
  await control.agent("a", async () => {});
  expect(control.controller).toBe("agent");
  vi.advanceTimersByTime(1_000);
  expect(control.controller).toBe("none");
  control.noteHumanInput();
  vi.advanceTimersByTime(999);
  expect(control.controller).toBe("human");
  vi.advanceTimersByTime(1);
  expect(control.controller).toBe("none");
  expect(await control.agent("b", async () => "handed over")).toBe("handed over");
  expect(control).toMatchObject({ controller: "agent", agentId: "b", generation: 1 });
  // A new document spoils reads and refs. A jump within the page and the person's input spoil only refs.
  control.bumpNavigation();
  expect(control).toMatchObject({ generation: 2, navigationGeneration: 1 });
  control.bumpNavigation(true);
  control.noteHumanInput();
  expect(control).toMatchObject({ generation: 4, navigationGeneration: 1 });
});

it("stops a write on its caller's signal or timeout, and every write once the page closes", async () => {
  const control = new SessionControl();
  const caller = new AbortController();
  const cancelled = control.agent("a", () => new Promise(() => {}), { signal: caller.signal });
  caller.abort(new BrowserControlError("interrupted"));
  expect(await reason(cancelled)).toBe("interrupted");
  const slow = control.agent("a", () => new Promise(() => {}), { timeoutMs: 5 });
  expect(await reason(slow)).toMatch(/TimeoutError|timed out|timeout/iu);
  const pending = control.agent("a", () => new Promise(() => {}));
  await Promise.resolve();
  control.close();
  expect(await reason(pending)).toBe("closed");
  expect(await reason(control.agent("a", async () => 0))).toBe("closed");
  expect(await reason(control.observe(async () => 0))).toBe("closed");
  control.noteHumanInput();
  expect(control.generation).toBe(0);
});
