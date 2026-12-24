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
    goIdle(user: User) {
      user.active = false;
      user.idleSince = performance.now();
      turns.idle();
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

it("stops one busy worker for one waiting account, however many could give theirs up", () => {
  const p = pool(4);
  const busy = ["a1", "a2", "a3", "a4"].map(p.ask);
  p.ask("b1");
  expect(busy.map((user) => p.turns.turnOver(user))).toEqual([true, true, true, true]);
  p.stop(busy[0]!);
  expect(busy.slice(1).map((user) => p.turns.turnOver(user))).toEqual([false, false, false]);
  p.finishStops();
  expect(p.given.at(-1)).toBe("b1");
});

it("passes a stopping worker on when the account waiting for it leaves", () => {
  const p = pool(1);
  const a = p.ask("a1"),
    b = p.ask("b1");
  p.ask("c1");
  p.stop(a);
  p.turns.leave(b);
  p.finishStops();
  expect(p.given).toEqual(["a1", "c1"]);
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

it("leaves an account its only worker through short pauses while another wants one more", () => {
  const p = pool(4);
  const b = ["a1", "a2", "a3", "b1"].map(p.ask)[3]!;
  p.ask("a4");
  for (let read = 0; read < 10; read++) {
    p.goIdle(b);
    vi.advanceTimersByTime(1_000);
    b.active = true;
  }
  expect(b.worker).toBeDefined();
  p.goIdle(b);
  vi.advanceTimersByTime(2_000);
  p.finishStops();
  expect(p.given.at(-1)).toBe("a4");
});

it("gives an idle worker to an account without one after a short pause, or at the end of its turn", () => {
  const p = pool(1);
  const a = p.ask("a1");
  p.ask("b1");
  p.goIdle(a);
  vi.advanceTimersByTime(199);
  expect(a.worker).toBeDefined();
  vi.advanceTimersByTime(1);
  p.finishStops();
  expect(p.given).toEqual(["a1", "b1"]);

  const q = pool(1);
  const c = q.ask("c1");
  q.ask("d1");
  vi.advanceTimersByTime(1_950);
  q.goIdle(c);
  vi.advanceTimersByTime(50);
  q.finishStops();
  expect(q.given).toEqual(["c1", "d1"]);
});

it("gives an account its own idle worker at once, unless an account without one waits", () => {
  const p = pool(2);
  const [a1, a2] = ["a1", "a2"].map(p.ask);
  p.ask("a3");
  p.goIdle(a1!);
  p.finishStops();
  expect(p.given).toEqual(["a1", "a2", "a3"]);
  p.ask("a4");
  p.ask("b1");
  p.goIdle(a2!);
  p.finishStops();
  expect(p.given.at(-1)).toBe("b1");
});

it("takes the idle worker unused longest from the account that holds the most", () => {
  const p = pool(4);
  const [a, b1, b2] = ["a1", "b1", "b2", "b3"].map(p.ask);
  for (const user of [a!, b2!, b1!]) {
    p.goIdle(user);
    vi.advanceTimersByTime(3_000);
  }
  p.ask("c1");
  expect([a, b1, b2].map((user) => Boolean(user!.worker))).toEqual([true, true, false]);
});

it("gives an account its own idle worker once the account ahead of it stops waiting", () => {
  const p = pool(2);
  const [a1] = ["a1", "c1"].map(p.ask);
  p.ask("a2");
  const b = p.ask("b1");
  p.goIdle(a1!);
  expect(a1!.worker).toBeDefined();
  p.turns.leave(b);
  p.finishStops();
  expect(p.given).toEqual(["a1", "c1", "a2"]);
});
