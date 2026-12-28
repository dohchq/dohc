/** How long a Collection keeps its worker once others wait: a swap costs about half a second. */
const TURN_MS = 2_000,
  /** The pause between one reader's requests that does not yet count as being done with a worker. */
  PAUSE_MS = 200;

/** A Collection as the workers' turns see it. */
export interface WorkerUser {
  /** Who the Collection's work counts for. */
  readonly account: string;
  /** Whether a request is using the Collection now. */
  active: boolean;
  /** When its last request ended, on the `performance.now()` clock. */
  idleSince: number;
  /** Its open worker, and when that worker was ready to serve. */
  worker?: { readyAt: number };
}

/**
 * Shares a fixed number of workers between accounts. A free worker goes to the waiting account that holds the fewest,
 * then to the one given a worker longest ago, then to the first to ask. When none is free, an account gives one up
 * between requests: at once if it holds at least two more than the waiting account, or at the end of a turn if the
 * waiting account has none.
 */
export function createWorkerTurns<User extends WorkerUser>(options: {
  maxWorkers: number;
  /** Stops an idle Collection's worker, through `stopping`. */
  stopIdle(user: User): void;
}) {
  const holding = new Set<User>(),
    // In the order they asked.
    waiting = new Map<User, () => void>(),
    // The accounts given a worker most recently, longest ago first. An account that dropped off counts as never.
    given = new Map<string, number>();
  let givenCount = 0,
    stoppingCount = 0,
    timer: ReturnType<typeof setTimeout> | undefined;

  const add = (held: Map<string, number>, account: string, by: number) =>
    held.set(account, (held.get(account) ?? 0) + by);
  function next(users: Iterable<User>, held: Map<string, number>): User | undefined {
    let best: User | undefined;
    for (const user of users) {
      const order =
        best &&
        ((held.get(user.account) ?? 0) - (held.get(best.account) ?? 0) ||
          (given.get(user.account) ?? 0) - (given.get(best.account) ?? 0));
      if (order === undefined || order < 0) best = user;
    }
    return best;
  }
  /** The workers each account holds, and who still waits once every worker that is stopping has gone to someone. */
  function shares() {
    const held = new Map<string, number>(),
      left = new Set(waiting.keys());
    for (const user of holding) add(held, user.account, 1);
    for (let index = 0; index < stoppingCount; index++) {
      const user = next(left, held);
      if (!user) break;
      left.delete(user);
      add(held, user.account, 1);
    }
    return { held, left };
  }
  /** How long until `account` may take this Collection's worker. Infinity: not before something else changes. */
  function waitFor(user: User, account: string, held: Map<string, number>): number {
    const theirs = held.get(account) ?? 0,
      now = performance.now(),
      turn = user.worker!.readyAt + TURN_MS - now;
    if (held.get(user.account)! - theirs >= 2) return 0;
    if (user.active) return theirs ? Infinity : Math.max(turn, 0);
    if (user.account === account) return 0;
    const pause = user.idleSince - now;
    return Math.max(theirs ? pause + TURN_MS : Math.min(turn, pause + PAUSE_MS), 0);
  }
  function hasIdleWorker(): boolean {
    for (const user of holding) if (!user.active && user.worker) return true;
    return false;
  }
  /** Gives out free workers, then stops idle ones for whoever still waits. */
  function serve(): void {
    clearTimeout(timer);
    while (waiting.size && holding.size + stoppingCount < options.maxWorkers) {
      const held = new Map<string, number>();
      for (const user of holding) add(held, user.account, 1);
      const user = next(waiting.keys(), held)!,
        ready = waiting.get(user)!;
      waiting.delete(user);
      holding.add(user);
      given.delete(user.account);
      given.set(user.account, ++givenCount);
      if (given.size > 1024) given.delete(given.keys().next().value!);
      ready();
    }
    // Only idle workers can be stopped or set a deadline. Busy ones call back between requests.
    if (!waiting.size || !hasIdleWorker()) return;
    const { held, left } = shares();
    let soonest = Infinity;
    for (let user = next(left, held); user; user = next(left, held)) {
      left.delete(user);
      let idle: User | undefined;
      for (const other of holding) {
        if (other.active || !other.worker) continue;
        const wait = waitFor(other, user.account, held);
        soonest = Math.min(soonest, wait || Infinity);
        if (wait) continue;
        const order =
          idle &&
          (held.get(idle.account)! - held.get(other.account)! || other.idleSince - idle.idleSince);
        if (order === undefined || order < 0) idle = other;
      }
      if (idle) {
        add(held, idle.account, -1);
        add(held, user.account, 1);
        options.stopIdle(idle);
        if (!left.size || !hasIdleWorker()) break;
      } else if (!held.get(user.account)) break; // An account without a worker goes before the rest.
    }
    if (soonest < Infinity) {
      timer = setTimeout(serve, Math.ceil(soonest));
      timer.unref();
    }
  }
  return {
    /** Whether a worker is this Collection's, from being given it until giving it up. */
    holds: (user: User) => holding.has(user),
    /** Asks for a worker, and calls `ready` when it is given, at once when one is free. */
    ask(user: User, ready: () => void): void {
      waiting.set(user, ready);
      serve();
    },
    /** Stops waiting, so the next one may be served. A worker already given stays given. */
    leave(user: User): void {
      if (waiting.delete(user)) serve();
    },
    /** Whether a Collection between requests must give its worker to someone waiting. */
    turnOver(user: User): boolean {
      if (!waiting.size) return false;
      const { held, left } = shares(),
        waiter = next(left, held);
      return waiter !== undefined && waitFor(user, waiter.account, held) === 0;
    },
    /** Gives up a worker that has stopped, or never started. */
    release(user: User): void {
      if (holding.delete(user)) serve();
    },
    /** Gives up a worker that is about to stop. Call the result once it has. */
    stopping(user: User): () => void {
      holding.delete(user);
      stoppingCount++;
      return () => {
        stoppingCount--;
        serve();
      };
    },
    /** A Collection's requests ended, so a waiting one may take its worker. */
    idle: serve,
  };
}
