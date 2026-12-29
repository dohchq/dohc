import type { ServerClient } from "./client";

export const PREFETCH_AT_ONCE = 2;

/**
 * The reads of its copy of a workspace that the relay serves at once. It counts them for each sign-in and again for the
 * whole account (ACCOUNT_VISITS_PER_CALLER and ACCOUNT_VISITS_PER_ACCOUNT in its serverCopies.ts), and answers 503 past
 * either. The account's other devices and this phone's writes count too and can't be seen here, so a read can still be
 * refused, and a busy read's retries stay.
 */
export const COPY_READS_AT_ONCE = 4;
/**
 * A read with no answer yet stops holding up the others after this long, as on a connection that died. The relay's place
 * lasts only as long as its own work, usually well under this, so a long round trip doesn't make it too short.
 */
export const COPY_READ_HOLDS_MS = 500;
/** How long a refused read waits for a place, as long as the relay waits for its copy to open (COPY_OPEN_MS). */
const COPY_WAITS_MS = 30_000;

/** Whose turn a copy read takes. The highest `order` goes first, as it stands when a place frees. */
export interface Turn {
  readonly order: number;
  /**
   * For a read mark: only one goes at a time, and it keeps its place until it is answered, however long. The relay holds
   * a place through two syncs of its copy for each, so a Room's worth at once has it refuse most, and the reads beside
   * them.
   */
  readonly alone?: true;
  /** Asked while it waits: once it answers false, the read is cancelled and never sent. */
  stillWanted?(): boolean;
}
let orders = 0;
/** An order past every one before it, for what a screen starts to show or a person asks for. */
export const nextOrder = () => ++orders;
/** The turn of a read asked for now. */
export const asked = (): Turn => ({ order: nextOrder() });

/**
 * `take` waits for a place among one sign-in's copy reads, and resolves what frees it. The relay's own place ends as its
 * answer starts, so the read frees this one at the headers, with their status. An abort frees it too. Resolves null when
 * the read is aborted, or no longer wanted, before its place comes: it must not be sent.
 */
export function createCopyTurns() {
  const held = new Set<{ readonly turn: Turn }>();
  // When each read with no answer yet was sent, whether or not it still has its place here.
  const out = new Map<object, number>();
  const working = () =>
    [...out.values()].some((sentAt) => performance.now() - sentAt >= COPY_READ_HOLDS_MS);
  const refused = new Set<{
    readonly turn: Turn;
    /** When it was first refused. No other read's answer renews its wait. */
    readonly since: number;
    go(again: boolean): void;
  }>();
  let asking: ReturnType<typeof setTimeout> | undefined;
  let askAt = Infinity;
  // Refused reads share a wait too, so that new ones and the store's retries don't add up when nothing answers. In wall
  // time, which goes on while the phone is locked. `firstRefusal` is 0 once the relay has answered a read since.
  let firstRefusal = 0;
  let lastRefusal = 0;
  const waitedOut = (since: number) =>
    performance.now() - since >= COPY_WAITS_MS ||
    (firstRefusal > 0 && Date.now() - firstRefusal >= COPY_WAITS_MS);
  /**
   * Sends the newest refused read again, and lets go those that waited too long. `take` drops one no longer wanted. If
   * the newest is aborted before it is sent, the next waits for the timer.
   */
  function wake() {
    for (const each of [...refused])
      if (each.turn.stillWanted?.() === false) each.go(true);
      else if (waitedOut(each.since)) each.go(false);
    const [newest] = [...refused].sort((a, b) => b.turn.order - a.turn.order);
    newest?.go(true);
  }
  const letGo = (again: boolean) => [...refused].forEach((each) => each.go(again));
  /** Asks after `ms`, or sooner if it was to already. */
  function askAfter(ms: number) {
    if (performance.now() + ms >= askAt) return;
    clearTimeout(asking);
    askAt = performance.now() + ms;
    asking = setTimeout(() => {
      askAt = Infinity;
      wake();
      if (refused.size > 0) askAfter(3000);
    }, ms);
  }
  const waiting: { readonly turn: Turn; readonly since: number; start(): void; free(): void }[] =
    [];
  let starts = 0;
  let draining = false;
  function drain() {
    draining = false;
    while (held.size < COPY_READS_AT_ONCE) {
      for (const each of [...waiting]) if (each.turn.stillWanted?.() === false) each.free();
      const taken = [...held].some((each) => each.turn.alone);
      const ready = waiting.filter((each) => !taken || !each.turn.alone);
      let next = ready[0];
      if (!next) return;
      starts += 1;
      // Newer screens can't keep the oldest read waiting for good: once it has waited a while, it gets one start in four.
      if (starts % 4 !== 0 || performance.now() - next.since < COPY_READ_HOLDS_MS)
        for (const each of ready) if (each.turn.order > next.turn.order) next = each;
      waiting.splice(waiting.indexOf(next), 1);
      next.start();
    }
  }
  // Reads that start together, as after a feed answer, are all in line before the first one goes.
  function drainSoon() {
    if (draining || waiting.length === 0) return;
    draining = true;
    void Promise.resolve().then(drain);
  }
  const take = (turn: Turn, signal: AbortSignal) =>
    new Promise<((status?: number) => void) | null>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const free = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", free);
        const at = waiting.indexOf(own);
        if (at >= 0) waiting.splice(at, 1);
        held.delete(own);
        resolve(null);
        drainSoon();
      };
      const own = {
        turn,
        free,
        since: performance.now(),
        start() {
          held.add(own);
          out.set(own, performance.now());
          if (!turn.alone) timer = setTimeout(free, COPY_READ_HOLDS_MS);
          resolve((status) => {
            free();
            if (!out.delete(own)) return;
            const answered = status !== undefined && status < 500;
            if (answered) firstRefusal = 0;
            if (!working()) letGo(answered);
            else if (answered || status === undefined) wake();
          });
        },
      };
      waiting.push(own);
      signal.addEventListener("abort", free);
      if (signal.aborted) free();
      drainSoon();
    });
  /**
   * Whether a read the relay was too busy for goes again. While others of this phone's are out, as when they all wait for
   * the relay to open its copy, it waits: each that ends sends one refused read again, unless the relay failed it, and the
   * newest also asks after 1 s and every 3 s. False once none is out, or COPY_WAITS_MS after its own first refusal, `since`, or theirs.
   */
  async function again(turn: Turn, signal: AbortSignal, tries: number, since: number) {
    const now = Date.now();
    // One long after the last belongs to another time, as does one before it, once the clock was set back.
    if (firstRefusal === 0 || now < lastRefusal || now - lastRefusal > COPY_WAITS_MS)
      firstRefusal = now;
    lastRefusal = now;
    if (waitedOut(since) || !working()) return false;
    return new Promise<boolean>((resolve) => {
      const own = {
        turn,
        since,
        go(goes: boolean) {
          refused.delete(own);
          if (refused.size === 0) {
            clearTimeout(asking);
            askAt = Infinity;
          }
          signal.removeEventListener("abort", stop);
          resolve(goes);
        },
      };
      const stop = () => own.go(true);
      refused.add(own);
      askAfter(tries === 0 ? 1000 : 3000);
      signal.addEventListener("abort", stop);
      if (signal.aborted) stop();
    });
  }
  return { take, again };
}

export interface ReadLane {
  screen<T>(read: () => Promise<T>, byPerson: boolean): Promise<T>;
  ahead<T>(
    signal: AbortSignal,
    read: (signal: AbortSignal, promote: () => boolean) => Promise<T>,
  ): Promise<T>;
  free(): boolean;
  onFree(listener: () => void): () => void;
}

const lanes = new WeakMap<object, ReadLane>();

async function start<T>(read: () => Promise<T>): Promise<T> {
  return read();
}

export function readLane(
  signIn: object & { readonly client?: Pick<ServerClient, "slowLink" | "onLinkChange"> },
): ReadLane {
  const found = lanes.get(signIn);
  if (found) return found;
  let screens = 0;
  const ahead = new Set<AbortController>();
  const listeners = new Set<() => void>();
  const settled = () => {
    for (const listener of [...listeners]) listener();
  };
  const isSlow = () => signIn.client?.slowLink?.() === true;
  signIn.client?.onLinkChange?.(() => {
    if (!isSlow()) settled();
  });
  const lane: ReadLane = {
    screen(read, byPerson) {
      screens += 1;
      if (byPerson) for (const controller of ahead) controller.abort();
      return start(read).finally(() => {
        screens -= 1;
        settled();
      });
    },
    ahead(signal, read) {
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort);
      if (signal.aborted) abort();
      ahead.add(controller);
      let promoted = false;
      let finished = false;
      const promote = () => {
        if (finished || promoted || controller.signal.aborted) return false;
        promoted = true;
        ahead.delete(controller);
        screens += 1;
        for (const other of ahead) other.abort();
        return true;
      };
      return start(() => read(controller.signal, promote)).finally(() => {
        finished = true;
        signal.removeEventListener("abort", abort);
        if (promoted) screens -= 1;
        else ahead.delete(controller);
        settled();
      });
    },
    free: () => screens === 0 && !isSlow() && ahead.size < PREFETCH_AT_ONCE,
    onFree(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  lanes.set(signIn, lane);
  return lane;
}
