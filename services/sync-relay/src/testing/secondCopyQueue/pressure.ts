import type { RelayCommit } from "../../secondCopyCommits";
import type { RelayState } from "../../secondCopyLog";

const MiB = 1024 * 1024;
export const senderLimits = {
  bytes: 64 * MiB,
  records: 2048,
  waiters: 512,
  addition: 128 * MiB,
  safetyBytes: 32 * MiB,
  safetyRecords: 128,
};
export type Limits = typeof senderLimits;
type Change = RelayState & { commits: RelayCommit[]; fingerprint: string };
type Cost = { through: number; since: number; bytes: number; records: number; safety: number };
export type Work = Cost &
  ({ kind: "commits"; change: Change } | { kind: "full"; started: boolean });
type Lane = "ordinary" | "safety" | "opening" | "shutdown" | "notification" | "maintenance";
export type Wait = { signal?: AbortSignal; lane?: Lane; timeoutMs?: number };
type Registration = { lane: Lane; through: number; end: (error?: unknown) => void };
export class CopyBusy extends Error {}

function plus(a: number, b: number) {
  const result = a + b;
  if (!Number.isSafeInteger(result) || b < 0) throw new RangeError("Invalid second copy counter.");
  return result;
}

/** One FIFO. `through` is a logical position, even when the physical stamp did not advance.
 * The head stays charged until the verified receipt is durable and its predecessor retired. */
export class Pressure {
  readonly #pending: Work[] = [];
  readonly #waiting = new Set<Registration>();
  readonly #stop = new AbortController();
  #position = 0;
  #paused = false;
  #bytes = 0;
  #records = 0;
  #ordinaryWaiters = 0;
  #safetyRecords = 0;
  #safetyBytes = 0;
  #overflow = false;
  #barriers = 0;
  #requested = 0;
  #safetyPending = 0;
  readonly limits: Limits;

  constructor(limits: Partial<Limits> = {}) {
    this.limits = Object.freeze({ ...senderLimits, ...limits });
    for (const key of Object.keys(senderLimits) as (keyof Limits)[]) {
      const n = this.limits[key];
      if (!Number.isSafeInteger(n) || n < 1 || n > senderLimits[key])
        throw new RangeError("Invalid sender limit.");
    }
  }
  get stopped() {
    return this.#stop.signal;
  }
  get paused() {
    return this.#paused || this.stopped.aborted;
  }
  get usage() {
    return {
      bytes: this.#bytes,
      records: this.#records,
      waiters: this.#ordinaryWaiters,
      safetyRecords: this.#safetyRecords,
      safetyBytes: this.#safetyBytes,
      overflow: this.#overflow,
      waiting: this.#pending.length,
      oldest: this.#pending[0]?.since,
    };
  }

  #update() {
    const { bytes, records, waiters } = this.limits;
    if (
      this.#barriers ||
      this.#safetyPending ||
      this.#bytes >= bytes ||
      this.#records >= records ||
      this.#ordinaryWaiters >= waiters
    ) {
      this.#paused = true;
    } else if (
      this.#paused &&
      this.#bytes <= bytes / 2 &&
      this.#records <= records / 2 &&
      this.#ordinaryWaiters <= waiters / 2
    ) {
      this.#paused = false;
      this.#safetyRecords = this.#safetyBytes = 0;
      this.#requested = 0;
      this.#overflow = false;
    }
  }

  canAddSafety(bytes: number, records = 1) {
    if (
      this.stopped.aborted ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      !Number.isSafeInteger(records) ||
      records < 1
    )
      return false;
    return (
      this.#safetyRecords + records <= this.limits.safetyRecords &&
      ((bytes <= this.limits.addition && this.#safetyBytes + bytes <= this.limits.safetyBytes) ||
        !this.#overflow)
    );
  }

  oversized(safety: boolean) {
    this.stopped.throwIfAborted();
    if (safety) {
      if (this.#overflow || this.#safetyRecords >= this.limits.safetyRecords)
        throw new CopyBusy("No safety overflow left.");
      this.#overflow = true;
      this.#safetyRecords++;
      this.#safetyPending++;
    } else if (this.paused) throw new CopyBusy("The second copy is catching up.");
    this.#range(safety ? 0 : 1, safety ? 1 : 0);
  }

  add(change: Change, safety = false) {
    this.stopped.throwIfAborted();
    const records = Math.max(1, change.commits.length);
    let bytes = 0;
    for (const c of change.commits)
      for (const page of c.pages.values()) bytes = plus(bytes, page.byteLength);
    if (safety) {
      if (!this.canAddSafety(bytes, records)) throw new CopyBusy("No second copy safety capacity.");
    } else if (this.paused || records > this.limits.records - this.#records) {
      throw new CopyBusy("The second copy is catching up.");
    }
    const tail = this.#pending.at(-1);
    const absorbed = safety && tail?.kind === "full" && !tail.started;
    const overflow =
      safety &&
      (bytes > this.limits.addition || bytes + this.#safetyBytes > this.limits.safetyBytes);
    if (safety) {
      this.#safetyRecords += records;
      this.#safetyPending += records;
      if (overflow) this.#overflow = true;
      else this.#safetyBytes += bytes;
    }
    if (overflow || absorbed || bytes > this.limits.addition) {
      this.#range(safety ? 0 : records, safety ? records : 0);
      return;
    }
    const ordinary = safety ? 0 : records;
    this.#records += ordinary;
    if (!safety) this.#bytes += bytes;
    this.#pending.push({
      kind: "commits",
      change,
      through: this.#advance(),
      since: performance.now(),
      bytes: safety ? 0 : bytes,
      records: ordinary,
      safety: safety ? records : 0,
    });
    this.#update();
  }

  full(reason: "mandatory" | "explicit") {
    this.stopped.throwIfAborted();
    if (
      reason === "explicit" &&
      (this.#records >= this.limits.records || this.#requested >= this.limits.records)
    )
      throw new CopyBusy("The second copy has no room for another request.");
    if (reason === "explicit") this.#requested++;
    this.#range(reason === "explicit" ? 1 : 0, 0);
  }

  #advance() {
    return (this.#position = plus(this.#position, 1));
  }
  #range(records: number, safety: number) {
    const tail = this.#pending.at(-1);
    const through = this.#advance();
    if (tail?.kind === "full" && !tail.started) {
      tail.through = through;
      tail.records += records;
      tail.safety += safety;
    } else {
      this.#pending.push({
        kind: "full",
        started: false,
        through,
        since: performance.now(),
        bytes: 0,
        records,
        safety,
      });
      this.#barriers++;
    }
    this.#records += records;
    this.#update();
  }

  /** Start local protection without waiting for the head's remote send. */
  nextCapture() {
    const full = this.#pending.find((work) => work.kind === "full");
    if (full && !full.started) {
      full.started = true;
      return full;
    }
    return undefined;
  }
  take() {
    const head = this.#pending[0];
    if (head?.kind === "full") head.started = true;
    return head;
  }
  finish(work: Work) {
    this.stopped.throwIfAborted();
    if (this.#pending[0] !== work) throw new Error("Out-of-order second copy confirmation.");
    this.#pending.shift();
    this.#bytes -= work.bytes;
    this.#records -= work.records;
    this.#safetyPending -= work.safety;
    if (work.kind === "full") this.#barriers--;
    for (const w of this.#waiting) if (w.through <= work.through) w.end();
    this.#update();
  }

  saved({ signal, lane = "ordinary", timeoutMs }: Wait = {}): Promise<void> {
    if (this.stopped.aborted) return Promise.reject(this.stopped.reason);
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.#pending.length) return Promise.resolve();
    const limit = lane === "ordinary" ? this.limits.waiters : lane === "safety" ? 8 : 1;
    let count = 0;
    for (const w of this.#waiting) if (w.lane === lane) count++;
    if (count >= limit)
      return Promise.reject(new CopyBusy("Second copy confirmation unavailable."));
    return new Promise((resolve, reject) => {
      const abort = () => waiter.end(signal!.reason);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter: Registration = {
        lane,
        through: this.#position,
        end: (error) => {
          if (!this.#waiting.delete(waiter)) return;
          if (lane === "ordinary") this.#ordinaryWaiters--;
          signal?.removeEventListener("abort", abort);
          clearTimeout(timer);
          this.#update();
          if (error === undefined) resolve();
          else reject(error);
        },
      };
      this.#waiting.add(waiter);
      if (lane === "ordinary") this.#ordinaryWaiters++;
      this.#update();
      signal?.addEventListener("abort", abort, { once: true });
      if (timeoutMs !== undefined)
        timer = setTimeout(
          () => waiter.end(new Error("Second copy confirmation timed out.")),
          timeoutMs,
        );
    });
  }
  stop(reason: unknown) {
    if (this.stopped.aborted) return;
    this.#stop.abort(reason);
    for (const w of this.#waiting) w.end(this.stopped.reason);
  }
}
