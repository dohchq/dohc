import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { SecondCopyBucket } from "./secondCopyBucket";
import type { RelayCommit } from "./secondCopyCommits";
import { RelayFingerprint } from "./secondCopyFingerprint";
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
import { ServerLogError } from "./serverLogWords";
import { RelayHistoryChangedError } from "./storage/writeOwner";

export class SecondCopyTakenError extends RelayHistoryChangedError {}

/** The relay's commit number, and the random marker of that commit. */
export type RelayState = Pick<LogPlace, "stamp" | "nonce">;
/** A copy of the whole database file on this disk, and the relay's state in it. */
export interface RelayFullCopy extends RelayState {
  path: string;
  pageSize: number;
  /** The file could not be read or prepared for sending. Trying again makes a new copy. */
  failed?(error: unknown): void;
  remove(): void;
}
/** What this disk remembers about the objects that it may have sent. A failure here stops the second copy. */
export interface SentObjects {
  /** Notes the hash of an object's sealed bytes, and flushes the note to this disk before it returns. */
  add(name: string, hash: string): void;
  has(name: string, hash: string): boolean;
  /** This object is stored, so notes about places before it can go. All notes about its own place must stay. */
  stored(name: string): void;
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
 *
 * Each object is noted on this disk before it is sent. A disk that doesn't know the newest object of the log is an older
 * copy, or belongs to another server, and must not continue the log.
 */
export class SecondCopyLog {
  readonly #options;
  readonly #limits;
  readonly #stop = new AbortController();
  readonly #waiting: Waiting[] = [];
  #end: LogEnd | null;
  /** The relay's state after everything that was added. Null until a full copy was added, if one is needed first. */
  #added: RelayState | null;
  /** The fingerprint of what was sent so far. Only bytes that were sent count, never the live database. */
  #fingerprint: RelayFingerprint | null;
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
    sent: SentObjects;
    /** Where the log ends, or null to start one. The caller has checked that this disk may continue it. */
    end: LogEnd | null;
    /** The relay database, if it was compared and is equal to the end of the log. Without it, a full copy comes first. */
    fingerprint: RelayFingerprint | null;
    /**
     * Copies the database with everything added so far. Pages must keep their places. Each time, it must first make and
     * add a commit, so that no earlier snapshot has the same commit number as the copy. If it fails, it is called again.
     * It is never called inside another call of this class.
     */
    fullCopy: () => Promise<RelayFullCopy>;
    limits?: Partial<typeof LOG_LIMITS>;
  }) {
    const { end, fingerprint } = options;
    if (fingerprint && fingerprint.value !== end?.place.fingerprint)
      throw new Error("The relay database isn't equal to the end of its second copy.");
    this.#options = options;
    this.#limits = { ...LOG_LIMITS, ...options.limits };
    this.#end = end;
    this.#fingerprint = fingerprint;
    this.#added = fingerprint && end!.place;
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

  /** Whether something that was added is not stored yet. */
  get waits(): boolean {
    return this.#waiting.length > 0;
  }

  /** Why the last try failed. Undefined once something was stored after it. */
  get problem(): unknown {
    return this.#problem;
  }

  /**
   * Adds the commits that bring the relay to this state. They must follow what was added before. Their pages are kept
   * without a copy until they are stored, so nobody may change them after this.
   */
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

  /**
   * Puts a copy of the whole database next in the log, which brings the second copy to at least this state. A copy that
   * is being made only counts if it isn't `asked` to be a later one.
   */
  addFullCopy({ stamp, nonce }: RelayState, asked = true): void {
    this.stopped.throwIfAborted();
    const before = this.#added ?? this.#end?.place;
    if (before && (stamp < before.stamp || (stamp === before.stamp && nonce !== before.nonce)))
      throw new Error("The relay doesn't hold what was already added to its second copy.");
    this.#push({ kind: "full", asked, stamp, nonce, sinceMs: performance.now() });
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
    this.stop(new Error("The second copy was closed."));
    return this.#running;
  }

  /** Stops for good because of this error, without waiting. `fullCopy` can call it, but would wait for itself in `close`. */
  stop(error: unknown): void {
    if (this.stopped.aborted) return;
    this.#stop.abort(error);
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  #push(waiting: Waiting): void {
    this.#waiting.push(waiting);
    this.#added = { stamp: waiting.stamp, nonce: waiting.nonce };
    this.#addedCount += 1;
    if (!this.#sending) this.#running = this.#send();
  }

  async #send(): Promise<void> {
    this.#sending = true;
    try {
      while (this.#waiting.length) await this.#sendNext(this.#waiting[0]!);
    } catch (error) {
      this.stop(error);
    } finally {
      this.#sending = false;
    }
  }

  async #sendNext(first: Waiting): Promise<void> {
    if (first.kind === "full") {
      const { parts, state, fingerprint, before } = await this.#keepTrying(() => this.#sendParts());
      // The relay goes on while it is copied, so the copy can already hold commits that were added since.
      if (!this.#waiting.some((one) => one.stamp === state.stamp && one.nonce === state.nonce))
        throw new ServerLogError("The full copy doesn't match any state that was added.");
      if (state.stamp <= before.stamp)
        throw new ServerLogError("The full copy has no commit number of its own.");
      let covered = 0;
      for (const one of this.#waiting) {
        // A full copy that was asked for meanwhile has to be made after that.
        const later = covered >= before.count && one.kind === "full" && one.asked;
        if (later || one.stamp > state.stamp) break;
        covered += 1;
      }
      this.#fingerprint = fingerprint;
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
    for (const commit of commits) this.#fingerprint!.apply(commit);
    const from = last.stamp - commits.length;
    await this.#sendObject({ kind: "commits", from, commits }, last, covered);
  }

  /** Stores the next object of the log, which brings the second copy to this state and covers the first few waiting. */
  async #sendObject(content: LogContent, state: RelayState, covered: number): Promise<void> {
    const { key, namespace, generation, sent } = this.#options;
    const place: LogPlace = {
      namespace,
      generation,
      index: this.#nextIndex,
      previous: this.#end?.hash ?? "",
      stamp: state.stamp,
      nonce: state.nonce,
      fingerprint: this.#fingerprint!.value,
      fullCopy: content.kind === "full" ? this.#nextIndex : this.#end!.place.fullCopy,
    };
    const object: LogObject = { ...place, ...content };
    assertFollows(namespace, this.#end, object);
    const sealed = await sealLogObject(key, object);
    const name = logName(generation, place.index),
      hash = objectHash(sealed);
    this.stopped.throwIfAborted();
    // Before the first try, because any try can be stored without an answer.
    sent.add(name, hash);
    await this.#store(name, sealed);
    sent.stored(name);
    this.#end = { place, hash };
    this.#waiting.splice(0, covered);
    this.#storedCount += covered;
    const ready = this.#waiters.filter(({ count }) => count <= this.#storedCount);
    this.#waiters = this.#waiters.filter(({ count }) => count > this.#storedCount);
    for (const waiter of ready) waiter.resolve();
  }

  get #nextIndex(): number {
    return (this.#end?.place.index ?? 0) + 1;
  }

  async #sendParts() {
    const { key, generation, fullCopy } = this.#options;
    const { partBytes, partsAtOnce } = this.#limits;
    // The relay's own write can ask for a full copy, and has to end before the copy makes another one.
    await Promise.resolve();
    this.stopped.throwIfAborted();
    // The copy holds what is waiting now. Taken again for each try, because more can be added in between.
    const before = { count: this.#waiting.length, stamp: this.#added!.stamp };
    // A new name for each try, because each one can copy a newer database.
    const prefix = `${fullCopyPrefix(generation, this.#nextIndex)}${randomUUID()}/`;
    const copy = await fullCopy();
    try {
      this.stopped.throwIfAborted();
      const file = await open(copy.path);
      try {
        const { size } = await file.stat();
        const { pageSize, stamp, nonce } = copy;
        const fingerprint = new RelayFingerprint(key, pageSize, size / pageSize);
        const parts = Array.from({ length: Math.ceil(size / partBytes) }, (_, at) => ({
          name: prefix + String(at + 1).padStart(6, "0"),
          sha256: "",
        }));
        // After a failure, the others must not go on trying: the next try needs a new copy.
        const failed = new AbortController();
        const signal = AbortSignal.any([this.stopped, failed.signal]);
        let next = 0;
        const sendSome = async () => {
          while (next < parts.length && !signal.aborted) {
            const at = next++;
            const content = Buffer.allocUnsafe(Math.min(partBytes, size - at * partBytes));
            for (let read = 0; read < content.length;) {
              const { bytesRead } = await file.read(content, read, null, at * partBytes + read);
              if (bytesRead === 0)
                throw new ServerLogError("The full copy got shorter while it was sent.");
              read += bytesRead;
            }
            fingerprint.read((at * partBytes) / pageSize + 1, content);
            const part = parts[at]!;
            const sealed = await sealObject(key, part.name, content);
            await this.#store(part.name, sealed, signal);
            part.sha256 = objectHash(sealed);
          }
        };
        const sending = Array.from({ length: partsAtOnce }, () =>
          sendSome().catch((error: unknown) => failed.abort(error)),
        );
        await Promise.all(sending);
        signal.throwIfAborted();
        return { parts, state: { stamp, nonce }, fingerprint, before };
      } finally {
        await file.close().catch(() => {});
      }
    } catch (error) {
      copy.failed?.(error);
      throw error;
    } finally {
      // A copy that can't be removed must not hide an earlier error, or have everything sent again.
      try {
        copy.remove();
      } catch {}
    }
  }

  /** Stores these bytes under this name, however long it takes. Stops everything if the name holds other bytes. */
  #store(name: string, sealed: Buffer, signal = this.stopped): Promise<void> {
    return this.#keepTrying(async () => {
      const { bucket } = this.#options;
      if ((await bucket.put(name, sealed, signal)) === "exists") {
        const there = await bucket.get(name, signal);
        if (!there)
          throw new ServerLogError(`The storage says that ${name} exists, but doesn't return it.`);
        // Our own bytes are an earlier try whose answer was lost.
        if (!there.equals(sealed))
          this.stop(await this.#takenBy(there).catch((error: unknown) => error));
      }
      this.stopped.throwIfAborted();
      this.#problem = undefined;
    }, signal);
  }

  async #takenBy(sealed: Buffer): Promise<Error> {
    const { key, namespace, generation, sent } = this.#options;
    const index = this.#nextIndex;
    // An object that an earlier start sent just before it died can arrive after this start read the log.
    if (sent.has(logName(generation, index), objectHash(sealed)))
      try {
        assertFollows(namespace, this.#end, await openLogObject(key, generation, index, sealed));
        return new ServerLogError(
          "An object from this server's last run arrived late. Start the server again.",
        );
      } catch {}
    return new SecondCopyTakenError("Another server has taken over this relay's second copy.");
  }

  async #keepTrying<T>(attempt: () => Promise<T>, signal = this.stopped): Promise<T> {
    for (;;) {
      signal.throwIfAborted();
      try {
        return await attempt();
      } catch (error) {
        signal.throwIfAborted();
        this.#problem = error;
      }
      await delay(this.#limits.retryAfterMs, undefined, { signal });
    }
  }
}
