import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { SecondCopyBucket } from "./secondCopyBucket";
import type { RelayCommit } from "./secondCopyCommits";
import {
  assertFollows,
  fullCopyPrefix,
  logName,
  objectHash,
  openLogObject,
  sealLogObject,
  sealObject,
  type LogContent,
  type LogObject,
  type LogPlace,
} from "./secondCopyFormat";
import { RelayHistoryChangedError } from "./storage/writeOwner";

/** The relay's commit number, and the random marker of that commit. */
export type RelayState = Pick<LogPlace, "stamp" | "nonce">;
/** A copy of the whole database file on this disk, and the relay's state in it. */
export interface RelayFullCopy extends RelayState {
  path: string;
  remove(): void;
}
/** The newest object of a log, and the hash of its sealed bytes. */
export interface LogEnd {
  place: LogPlace;
  hash: string;
}
/** Only commits that wait keep their pages in memory. */
type WaitingCommits = { kind: "commits"; commits: RelayCommit[]; bytes: number };
/** Asked for, or in place of commits that were too large. A copy that is being made can already hold those. */
type WaitingFullCopy = { kind: "full"; asked: boolean };
type Waiting = RelayState & { sinceMs: number } & (WaitingCommits | WaitingFullCopy);

const MiB = 1024 * 1024;
export const LOG_LIMITS = {
  /** Commits that wait are sent together, up to about this much. */
  batchBytes: 16 * MiB,
  /** Commits that were added together go into one object. Above this, a full copy takes their place. */
  commitsBytes: 128 * MiB,
  /** A full copy is sent in parts of this size, a few at a time. */
  partBytes: 8 * MiB,
  partsAtOnce: 4,
  retryAfterMs: 1_000,
};

/**
 * Sends the relay's commits to the second copy, in order (docs/engineering/adr/0026-saved-means-two-places.md).
 *
 * One object is on its way at a time, and everything that waits goes into the next one. Filling places strictly in
 * order is what shuts out a server that was replaced: whoever takes the next place owns the log. A failure is tried
 * again until it works, always with the same bytes under the same name, so an earlier try that arrives late changes
 * nothing.
 */
export class SecondCopyLog {
  readonly #options;
  readonly #limits;
  readonly #stop = new AbortController();
  readonly #waiting: Waiting[] = [];
  #end: LogEnd | null;
  /** The relay's state after everything that was added. */
  #added: RelayState | null;
  #addedCount = 0;
  #storedCount = 0;
  #waiters: { count: number; resolve: () => void; reject: (error: unknown) => void }[] = [];
  #sending = false;
  /** Settles when the sender has nothing left to do, and never rejects. */
  #running: Promise<void> = Promise.resolve();
  #problem: unknown;

  constructor(options: {
    bucket: SecondCopyBucket;
    key: Buffer;
    namespace: string;
    generation: number;
    /** The id of this server start. It must be on this disk before the first object is sent. */
    writer: string;
    /** The ids of this disk's starts. This start's own id may be among them. */
    writers: ReadonlySet<string>;
    /** Where the log ends, or null to start one. The caller has checked that this disk may continue it. */
    end: LogEnd | null;
    /** Copies the database with everything added so far. Pages must keep their places. */
    fullCopy: () => Promise<RelayFullCopy>;
    limits?: Partial<typeof LOG_LIMITS>;
  }) {
    this.#options = options;
    this.#limits = { ...LOG_LIMITS, ...options.limits };
    this.#end = options.end;
    this.#added = options.end?.place ?? null;
  }

  /** Aborted once nothing more can be sent. The reason is a `RelayHistoryChangedError` if another server took over. */
  get stopped(): AbortSignal {
    return this.#stop.signal;
  }

  /** How long the oldest change has waited. It keeps counting while a send is being tried again. */
  behindForMs(): number {
    const oldest = this.#waiting[0];
    return oldest ? performance.now() - oldest.sinceMs : 0;
  }

  /** Why the last try failed. Undefined once something was stored after it. */
  get problem(): unknown {
    return this.#problem;
  }

  /** Adds the commits that bring the relay to this state. They must follow what was added before. */
  add(commits: RelayCommit[], { stamp, nonce }: RelayState): void {
    this.stopped.throwIfAborted();
    // Every commit raises the relay's commit number by one, so counting finds a missing one.
    if (
      !this.#added ||
      stamp !== this.#added.stamp + commits.length ||
      (!commits.length && nonce !== this.#added.nonce)
    )
      throw new Error("The second copy needs a full copy before these commits.");
    let bytes = 0;
    for (const { pages } of commits) for (const page of pages.values()) bytes += page.length;
    const added = { stamp, nonce, sinceMs: performance.now() };
    if (bytes > this.#limits.commitsBytes) this.#push({ kind: "full", asked: false, ...added });
    else this.#push({ kind: "commits", commits, bytes, ...added });
  }

  /** Puts a copy of the whole database next in the log, which brings the second copy to at least this state. */
  addFullCopy({ stamp, nonce }: RelayState): void {
    this.stopped.throwIfAborted();
    const before = this.#added;
    if (before && (stamp < before.stamp || (stamp === before.stamp && nonce !== before.nonce)))
      throw new Error("The relay doesn't hold what was already added to its second copy.");
    this.#push({ kind: "full", asked: true, stamp, nonce, sinceMs: performance.now() });
  }

  /**
   * Resolves once everything added so far is stored. Rejects when that can no longer happen. Commit numbers can't tell:
   * a full copy can be asked for without a new commit.
   */
  saved(): Promise<void> {
    if (this.stopped.aborted) return Promise.reject(this.stopped.reason);
    if (this.#storedCount === this.#addedCount) return Promise.resolve();
    return new Promise((resolve, reject) =>
      this.#waiters.push({ count: this.#addedCount, resolve, reject }),
    );
  }

  /**
   * Stops sending. What was not stored yet stays in the relay's own log. Resolves once no request is on its way and
   * no full copy is on this disk.
   */
  close(): Promise<void> {
    this.#stopWith(new Error("The second copy was closed."));
    return this.#running;
  }

  #push(waiting: Waiting): void {
    this.#waiting.push(waiting);
    this.#added = { stamp: waiting.stamp, nonce: waiting.nonce };
    this.#addedCount += 1;
    if (!this.#sending) this.#running = this.#send();
  }

  #stopWith(error: unknown): void {
    if (this.stopped.aborted) return;
    this.#stop.abort(error);
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  async #send(): Promise<void> {
    this.#sending = true;
    try {
      while (this.#waiting.length) await this.#sendNext(this.#waiting[0]!);
    } catch (error) {
      this.#stopWith(error);
    } finally {
      this.#sending = false;
    }
  }

  async #sendNext(first: Waiting): Promise<void> {
    if (first.kind === "full") {
      const before = this.#waiting.length;
      const { parts, ...state } = await this.#keepTrying(() => this.#sendParts());
      // The relay goes on while it is copied, so the copy can already hold commits that were added since.
      if (!this.#waiting.some((one) => one.stamp === state.stamp && one.nonce === state.nonce))
        throw new Error("The full copy doesn't match any state that was added.");
      let covered = 0;
      for (const one of this.#waiting) {
        // A full copy that was asked for meanwhile has to be made after that.
        const later = covered >= before && one.kind === "full" && one.asked;
        if (later || one.stamp > state.stamp) break;
        covered += 1;
      }
      if (covered < before) throw new Error("The full copy is older than the relay.");
      return this.#sendObject({ kind: "full", parts }, state, covered);
    }
    const commits: RelayCommit[] = [];
    let covered = 0,
      bytes = 0,
      last: Waiting = first;
    for (const waiting of this.#waiting) {
      if (waiting.kind === "full") break;
      if (covered > 0 && bytes + waiting.bytes > this.#limits.batchBytes) break;
      commits.push(...waiting.commits);
      bytes += waiting.bytes;
      covered += 1;
      last = waiting;
    }
    const from = last.stamp - commits.length;
    await this.#sendObject({ kind: "commits", from, commits }, last, covered);
  }

  /** Stores the next object of the log, which brings the second copy to this state and covers the first few waiting. */
  async #sendObject(content: LogContent, state: RelayState, covered: number): Promise<void> {
    const { key, namespace, generation, writer } = this.#options;
    const place: LogPlace = {
      namespace,
      generation,
      index: this.#nextIndex,
      writer,
      previous: this.#end?.hash ?? "",
      stamp: state.stamp,
      nonce: state.nonce,
    };
    const object: LogObject = { ...place, ...content };
    assertFollows(namespace, this.#end, object);
    const sealed = await sealLogObject(key, object);
    await this.#store(logName(generation, place.index), sealed);
    this.#end = { place, hash: objectHash(sealed) };
    this.#waiting.splice(0, covered);
    this.#storedCount += covered;
    const ready = this.#waiters.filter(({ count }) => count <= this.#storedCount);
    this.#waiters = this.#waiters.filter(({ count }) => count > this.#storedCount);
    for (const waiter of ready) waiter.resolve();
  }

  get #nextIndex(): number {
    return (this.#end?.place.index ?? 0) + 1;
  }

  async #sendParts(): Promise<RelayState & { parts: { name: string; sha256: string }[] }> {
    const { key, generation, fullCopy } = this.#options;
    const { partBytes, partsAtOnce } = this.#limits;
    // A new name for each try, because each one can copy a newer database.
    const prefix = `${fullCopyPrefix(generation, this.#nextIndex)}${randomUUID()}/`;
    const copy = await fullCopy();
    try {
      this.stopped.throwIfAborted();
      const file = await open(copy.path);
      try {
        const { size } = await file.stat();
        const parts = Array.from({ length: Math.ceil(size / partBytes) }, (_, at) => ({
          name: prefix + String(at + 1).padStart(6, "0"),
          sha256: "",
        }));
        let next = 0;
        const sendSome = async () => {
          while (next < parts.length) {
            const at = next++;
            const content = Buffer.allocUnsafe(Math.min(partBytes, size - at * partBytes));
            for (let read = 0; read < content.length;) {
              const { bytesRead } = await file.read(content, read, null, at * partBytes + read);
              if (bytesRead === 0) throw new Error("The full copy got shorter while it was sent.");
              read += bytesRead;
            }
            const part = parts[at]!;
            const sealed = await sealObject(key, part.name, content);
            await this.#store(part.name, sealed);
            part.sha256 = objectHash(sealed);
          }
        };
        // After a failure, the others only finish the part they are at.
        const failures: unknown[] = [];
        const sending = Array.from({ length: partsAtOnce }, () =>
          sendSome().catch((error: unknown) => {
            failures.push(error);
            next = parts.length;
          }),
        );
        await Promise.all(sending);
        if (failures.length) throw failures[0];
        return { parts, stamp: copy.stamp, nonce: copy.nonce };
      } finally {
        await file.close().catch(() => {});
      }
    } finally {
      // A copy that can't be removed must not hide an earlier error, or have everything sent again.
      try {
        copy.remove();
      } catch {}
    }
  }

  /** Stores these bytes under this name, however long it takes. Stops everything if the name holds other bytes. */
  #store(name: string, sealed: Buffer): Promise<void> {
    return this.#keepTrying(async () => {
      const { bucket } = this.#options;
      if ((await bucket.put(name, sealed, this.stopped)) === "exists") {
        const there = await bucket.get(name, this.stopped);
        if (!there) throw new Error(`The storage says that ${name} exists, but doesn't return it.`);
        // Our own bytes are an earlier try whose answer was lost.
        if (!there.equals(sealed)) this.#stopWith(await this.#takenBy(there));
      }
      this.stopped.throwIfAborted();
      this.#problem = undefined;
    });
  }

  async #takenBy(sealed: Buffer): Promise<Error> {
    const { key, namespace, generation, writer, writers } = this.#options;
    let earlier: string | undefined;
    try {
      const other = await openLogObject(key, generation, this.#nextIndex, sealed);
      assertFollows(namespace, this.#end, other);
      earlier = other.writer;
    } catch {}
    // An object that an earlier start sent just before it died can arrive after this start read the log. This start
    // never uses its own id for two objects in one place, so its own id means that a copy of this server is running.
    if (earlier !== undefined && earlier !== writer && writers.has(earlier))
      return new Error(
        "An object from this server's last run arrived late. Start the server again.",
      );
    return new RelayHistoryChangedError("Another server has taken over this relay's second copy.");
  }

  async #keepTrying<T>(attempt: () => Promise<T>): Promise<T> {
    for (;;) {
      this.stopped.throwIfAborted();
      try {
        return await attempt();
      } catch (error) {
        this.stopped.throwIfAborted();
        this.#problem = error;
      }
      await delay(this.#limits.retryAfterMs, undefined, { signal: this.stopped });
    }
  }
}
