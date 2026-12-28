import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkerTurns, type WorkerUser } from "./worker-turns.js";

type User = WorkerUser & { name: string };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Workers that open at once and take until `finishStops` to stop. */
function pool(maxWorkers: number) {
  const stops: (() => void)[] = [],
    given: string[] = [];
  const turns = createWorkerTurns<User>({ maxWorkers, stopIdle: stop });
  function stop(user: User) {
    user.worker = undefined;
    stops.push(turns.stopping(user));
  }
  return {
    turns,
    given,
    stop,
    finishStops: () => stops.splice(0).forEach((stopped) => stopped()),
    ask(name: string): User {
      const user: User = { name, account: name[0]!, active: true, idleSince: 0 };
      turns.ask(user, () => {
        given.push(name);
        user.worker = { readyAt: performance.now() };
      });
      return user;
    },
  };
}

it("gives a free worker to the account with the fewest, then the one served longest ago, then the first to ask", () => {
  const p = pool(3);
  const [a1, a2, b1] = ["a1", "a2", "b1"].map(p.ask);
  for (const name of ["a3", "b2", "d1", "c1"]) p.ask(name);
  p.stop(a1!);
  p.finishStops();
  // Neither d nor c has had one, and d asked first.
  expect(p.given.slice(3)).toEqual(["d1"]);
  p.stop(b1!);
  p.finishStops();
  p.stop(a2!);
  p.finishStops();
  // Now a and b hold none, and a was given one longer ago.
  expect(p.given.slice(3)).toEqual(["d1", "c1", "a3"]);
});

it("keeps every worker when a stopping worker's only waiter leaves, or an open fails", () => {
  const p = pool(1);
  const a = p.ask("a1"),
    b = p.ask("b1");
  p.stop(a);
  p.turns.leave(b);
  p.finishStops();
  const c = p.ask("c1");
  p.ask("d1");
  p.turns.release(c);
  p.turns.release(c);
  p.ask("e1");
  expect(p.given).toEqual(["a1", "c1", "d1"]);
});

it("reconsiders waiters when a worker goes idle and when the next account in line leaves", () => {
  const p = pool(2);
  const a = p.ask("a1"),
    b = p.ask("b1");
  p.ask("b2");
  const c = p.ask("c1");
  expect(vi.getTimerCount()).toBe(0);

  b.active = false;
  p.turns.idle();
  // c has no worker, so b2 must wait even though b1 could give it one immediately.
  vi.advanceTimersByTime(199);
  expect(p.turns.holds(b)).toBe(true);
  expect(vi.getTimerCount()).toBe(1);
  p.turns.leave(c);
  expect(p.turns.holds(b)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  p.finishStops();
  expect(p.turns.holds(a)).toBe(true);
  expect(p.given).toEqual(["a1", "b1", "b2"]);
});

it("stops every idle worker needed when several readers' pauses end together", () => {
  const p = pool(2);
  const a = p.ask("a1"),
    b = p.ask("b1");
  for (const name of ["c1", "d1", "e1"]) p.ask(name);
  a.active = false;
  p.turns.idle();
  b.active = false;
  p.turns.idle();
  vi.advanceTimersByTime(200);
  expect(p.turns.holds(a)).toBe(false);
  expect(p.turns.holds(b)).toBe(false);
  p.finishStops();
  expect(p.given).toEqual(["a1", "b1", "c1", "d1"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("ends a busy worker's turn two seconds after it was ready, and only for an account without one", () => {
  const p = pool(3);
  const users = ["a1", "a2", "b1"].map(p.ask);
  p.ask("b2");
  vi.advanceTimersByTime(60_000);
  // Swapping would only move the odd worker from a to b and back.
  expect(users.map((user) => p.turns.turnOver(user))).toEqual([false, false, false]);
  users[2]!.worker!.readyAt = performance.now();
  p.stop(users[1]!);
  p.finishStops();
  p.ask("c1");
  const b = users[2]!;
  vi.advanceTimersByTime(1_999);
  expect(p.turns.turnOver(b)).toBe(true); // b holds two now.
  p.stop(b);
  p.finishStops();
  p.ask("d1");
  users[0]!.worker!.readyAt = performance.now();
  vi.advanceTimersByTime(1_999);
  expect(p.turns.turnOver(users[0]!)).toBe(false);
  vi.advanceTimersByTime(1);
  expect(p.turns.turnOver(users[0]!)).toBe(true);
});
