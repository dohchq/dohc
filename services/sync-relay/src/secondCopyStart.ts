import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { filesystemSpace } from "./relaySnapshot";
import { checkSecondCopyBucket, type SecondCopyBucket } from "./secondCopyBucket";
import { RelayCommitReader, RelayCommitsMissedError, type RelayCommit } from "./secondCopyCommits";
import { RelayFingerprint } from "./secondCopyFingerprint";
import {
  fullCopyPrefix,
  logName,
  logPrefix,
  objectHash,
  openLogObject,
  type LogObject,
} from "./secondCopyFormat";
import {
  LOG_LIMITS,
  SecondCopyLog,
  type LogEnd,
  type RelayFullCopy,
  type RelayState,
  type SentObjects,
} from "./secondCopyLog";
import { ServerLogError, serverLogLine } from "./serverLogWords";
import type { SqliteDb } from "./storage/types";
import { RelayHistoryChangedError, type RelayWriteOwner } from "./storage/writeOwner";

/** The same as SQLite's own limit. This clears the log instead of SQLite, after every commit in it was read. */
const CLEAR_AT_PAGES = 1_000;
const DAY_MS = 24 * 60 * 60_000;
/** Nothing in dohc writes to a running relay's database from outside, so the healthy number is 0. */
const OUTSIDE_CHANGES_PER_DAY = 10;
const QUIET_MS = 60_000;
/** Making a full copy takes a commit each time, so one that keeps failing must not be tried every second. */
const AFTER_FAILED_COPY_MS = 60_000;
const TELL_EVERY_MS = 30_000;
const READ_BYTES = 1024 * 1024;

/** What the second copy waits for or stopped at, in words for a person. A start or a running relay can go on after it. */
export class SecondCopyProblem extends ServerLogError {}
const tell = (words: string) => console.error(`[sync-relay] ${words}`);

export interface SecondCopySource {
  relayPath: string;
  /**
   * The database file, open for reading and writing. On Linux, closing it drops SQLite's locks on it, so nothing else
   * may open the file directly, and it may only be closed after the database.
   */
  file: number;
  namespace: string;
  generation: number;
  bucket: SecondCopyBucket;
  key: Buffer;
  notes: SecondCopyNotes;
  /** Reads the relay's state from an open database, and refuses one that belongs to another deployment. */
  marker: (db: DatabaseSync) => RelayState;
}

/**
 * What this disk remembers about its second copy, next to the relay's continuity record. No note makes a start skip a
 * full copy.
 * - `sent`: the name and hash of each object that this disk may have sent, from the newest confirmed one on.
 * - `log`: each generation whose log this disk has stored something in.
 * - `copying`: the name of a full copy that this disk made and may not have removed yet.
 * - `outside`: when a full copy was needed because another program changed the running relay's database.
 */
type Note = "sent" | "log" | "copying" | "outside";
export class SecondCopyNotes implements SentObjects {
  readonly #record: DatabaseSync;
  constructor(record: DatabaseSync) {
    this.#record = record;
    record.exec(
      "CREATE TABLE IF NOT EXISTS second_copy(note TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(note, value)) STRICT",
    );
  }

  /** Whether this disk has sent something to a second copy, or tried to. */
  static everUsed(record: DatabaseSync): boolean {
    const table = record.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'second_copy'").get();
    return (
      !!table &&
      !!record.prepare("SELECT 1 FROM second_copy WHERE note IN ('sent', 'log') LIMIT 1").get()
    );
  }

  all(note: Note): string[] {
    const rows = this.#record
      .prepare("SELECT value FROM second_copy WHERE note = ? ORDER BY value")
      .all(note);
    return rows.map(({ value }) => String(value));
  }
  note(note: Note, value: string): void {
    this.#record.prepare("INSERT OR IGNORE INTO second_copy VALUES (?, ?)").run(note, value);
  }
  remove(note: Note, value: string): void {
    this.#record.prepare("DELETE FROM second_copy WHERE note = ? AND value = ?").run(note, value);
  }

  add(name: string, hash: string): void {
    this.note("sent", `${name} ${hash}`);
  }
  has(name: string, hash: string): boolean {
    return this.all("sent").includes(`${name} ${hash}`);
  }
  /** An earlier try for the same place can still arrive, so only the notes for places before it go. */
  stored(name: string): void {
    const log = name.slice(0, name.lastIndexOf("/") + 1);
    this.#together(() => {
      this.note("log", log);
      for (const sent of this.all("sent"))
        if (sent.startsWith(log) && sent < name) this.remove("sent", sent);
    });
  }

  /** When another program caused a full copy in the last 24 hours, the oldest first. */
  outside(now: number): number[] {
    const times: number[] = [];
    this.#together(() => {
      for (const note of this.all("outside")) {
        const [time, id] = note.split(" ");
        // A clock that was wrong and got set back would otherwise count this one for longer than a day.
        const at = Math.min(Number(time), now);
        if (String(at) !== time || at <= now - DAY_MS) this.remove("outside", note);
        if (at <= now - DAY_MS) continue;
        if (String(at) !== time) this.note("outside", `${at} ${id}`);
        times.push(at);
      }
    });
    return times.sort((one, other) => one - other);
  }
  /** Two of them can have the same time. */
  addOutside(now: number): void {
    this.note("outside", `${now} ${randomUUID()}`);
  }

  #together(change: () => void): void {
    this.#record.exec("BEGIN IMMEDIATE");
    try {
      change();
      this.#record.exec("COMMIT");
    } catch (error) {
      try {
        this.#record.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }
}

function readOnly(path: string, immutable = false): DatabaseSync {
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", "ro");
  if (immutable) uri.searchParams.set("immutable", "1");
  return new DatabaseSync(uri.href, { readOnly: true });
}

const ON_THIS_DISK = "All work that was on this disk is still there.";
const lostObjects = () =>
  new Error(
    `The storage lost objects of this relay's second copy, so the relay can't start. ${ON_THIS_DISK} Bring the objects back if the storage can do that, then start the relay again.`,
  );

/**
 * Finds the end of the second copy, and checks that this disk may continue it. Null if nothing was ever stored. Call it
 * before the database is opened.
 */
export async function findSecondCopyEnd(source: SecondCopySource): Promise<LogEnd | null> {
  const { bucket, key, namespace, generation, notes } = source;
  removeCopies(source);
  await checkSecondCopyBucket(bucket);
  const prefix = logPrefix(generation);
  // Names after every place in this generation's log belong to a newer one.
  if ((await bucket.list("log/", `${prefix}z`)).length)
    throw new RelayHistoryChangedError(
      `The second copy was continued by a newer server, so this one can't start. ${ON_THIS_DISK}`,
    );

  const names = await bucket.list(prefix),
    newest = names.at(-1);
  if (newest === undefined) {
    if (notes.all("log").includes(prefix))
      throw new Error(
        `This relay has used its second copy before, but the storage holds nothing of it. ${ON_THIS_DISK} Check the storage's address and the bucket's name in the settings. If they are right, the objects were deleted.`,
      );
    return null;
  }
  const read = async (index: number) => {
    const sealed = await bucket.get(logName(generation, index));
    if (!sealed) throw lostObjects();
    return {
      object: await openLogObject(key, generation, index, sealed),
      hash: objectHash(sealed),
    };
  };
  const index = Number(newest.slice(prefix.length));
  if (!Number.isSafeInteger(index) || index < 1 || logName(generation, index) !== newest)
    throw new Error(`The second copy holds an object that isn't part of a log: ${newest}`);
  const { object, hash } = await read(index);
  if (object.namespace !== namespace)
    throw new Error(
      "This bucket holds the second copy of another relay. Check the bucket's name in the settings.",
    );
  if (!notes.has(newest, hash)) {
    // The newest object that this disk knows to be stored is always noted, so the log can't end before it.
    const [oldest] = notes.all("sent").filter((sent) => sent.startsWith(prefix));
    if (oldest !== undefined && newest < oldest.split(" ")[0]!) throw lostObjects();
    throw new RelayHistoryChangedError(
      `Another server has continued this relay's second copy, or this is an older copy of its disk, so this server can't start. ${ON_THIS_DISK}`,
    );
  }

  // Storage that was emptied while the relay ran holds a newest object that is right, and nothing to rebuild it with.
  const full: LogObject = object.fullCopy === index ? object : (await read(object.fullCopy)).object;
  if (full.kind !== "full") throw new Error("The second copy doesn't say where it starts.");
  const there = new Set(names);
  for (let at = full.index; at < index; at += 1)
    if (!there.has(logName(generation, at))) throw lostObjects();
  const parts = new Set(await bucket.list(fullCopyPrefix(generation, full.index)));
  if (!full.parts.every(({ name }) => parts.has(name))) throw lostObjects();

  // The process that sent it may have died before it could note that it was stored.
  notes.stored(newest);
  const { previous, stamp, nonce, fingerprint, fullCopy } = object;
  // Without the object's commits, which would otherwise stay in memory.
  const place = { namespace, generation, index, previous, stamp, nonce, fingerprint, fullCopy };
  return { place, hash };
}

/**
 * Keeps the second copy of a running relay (docs/engineering/adr/0026-saved-means-two-places.md).
 *
 * A start compares the relay's whole database with the end of the copy. Only if both are equal, commits may follow.
 * Otherwise a full copy does. Until `opened` resolves, the relay must not answer or accept anything.
 */
export class RelaySecondCopy {
  readonly #source: SecondCopySource;
  readonly #db: SqliteDb;
  readonly #log: SecondCopyLog;
  readonly #versions: { get(): unknown };
  #reader: RelayCommitReader;
  #owner: RelayWriteOwner | undefined;
  /** The relay's state after its newest commit. */
  #state: RelayState;
  /**
   * SQLite raises this number when another connection commits. As long as it is the same, everything that was read is
   * the relay's own. Only the comparison and each try of a full copy set it, because only they take in the rest.
   */
  #version: number;
  /** The number at the last look, and since when it is the same. */
  #latest: { version: number; sinceMs: number } | undefined;
  /** Another program changed the running relay's database, and no full copy was started for it yet. */
  #outside = false;
  /** The change that needs this full copy was noted for the limit already. */
  #counted = false;
  /** Nothing is sent until opening succeeds. Null commits mean only a full copy can follow. */
  #opening: { commits: RelayCommit[] | null; left: number } | undefined;
  /** A start is refused where a running relay tries again. */
  #starting = true;
  /** A try of a full copy has begun, and the database is not read yet. */
  #preparing = false;
  #closing = false;
  #failedCopy: { error: unknown; atMs: number } | undefined;
  #telling: ReturnType<typeof setInterval> | undefined;
  #told: string | undefined;

  /**
   * Takes over SQLite's log and compares, on the connection that the relay goes on to use. Call it before anything else
   * writes. `readState` also refuses a database that doesn't match the relay's continuity record.
   */
  constructor(
    source: SecondCopySource,
    end: LogEnd | null,
    db: SqliteDb,
    readState: () => RelayState,
  ) {
    this.#source = source;
    this.#db = db;
    this.#versions = db.prepare("PRAGMA data_version");
    this.#reader = new RelayCommitReader(source.relayPath);
    this.#reader.hold(db);
    this.#reader.empty();
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (!isBusy(error)) throw error;
      throw new Error(
        `Another program is writing to the relay's database, so the relay can't start. ${ON_THIS_DISK} Stop the other program, then start the relay again.`,
        { cause: error },
      );
    }
    let fingerprint: RelayFingerprint | null = null;
    try {
      // Nobody else can commit now, so this number belongs to exactly what is compared.
      this.#state = readState();
      this.#version = this.#dataVersion();
      if (end) this.#refuseOlder(end);
      if (end && end.place.stamp === this.#state.stamp && this.#reader.isEmpty)
        fingerprint = this.#readDatabase();
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
    db.exec("ROLLBACK");
    const equal = fingerprint !== null && fingerprint.value === end?.place.fingerprint;
    this.#opening = { commits: equal ? [] : null, left: equal ? LOG_LIMITS.commitsBytes : 0 };
    this.#log = new SecondCopyLog({
      bucket: source.bucket,
      key: source.key,
      namespace: source.namespace,
      generation: source.generation,
      sent: source.notes,
      end,
      fingerprint: equal ? fingerprint : null,
      fullCopy: () => this.#fullCopy(),
    });
  }

  /** The relay's state as it was compared. */
  get state(): RelayState {
    return this.#state;
  }

  /** Stops the relay's writes when the copy can't go on, and stops the copy when storage closes. */
  follow(owner: RelayWriteOwner): void {
    this.#owner = owner;
    const { stopped } = this.#log;
    const stop = () => (this.#closing ? owner.invalidate() : owner.fail(stopped.reason));
    stopped.addEventListener("abort", stop, { once: true });
    owner.unavailable.addEventListener("abort", () => void this.close(), { once: true });
  }

  /**
   * The write owner calls this after each commit that it has recorded, and with null after one without a new number.
   * That one must be noticed right away too, before SQLite can use its place in the log again. It never runs after a
   * COMMIT that failed.
   */
  committed(state: RelayState | null): void {
    if (state) this.#state = state;
    const made = state ? 1 : 0;
    if (!this.#opening) return void this.#look(made);
    // A checkpoint between two commits can leave the right total but the wrong commits.
    const opening = this.#opening;
    const commits = this.#news(made);
    if (!commits) {
      opening.commits = null;
      opening.left = 0;
    } else if (opening.commits && commits[0]) {
      opening.commits.push(commits[0]);
      for (const page of commits[0].pages.values()) opening.left -= page.length;
    }
  }

  /** The database is open. Resolves once the second copy has exactly what is in it. */
  async opened(): Promise<void> {
    // Check the gap after the last commit before handing anything to the sender.
    const commits = this.#news(0) && this.#opening?.commits;
    this.#opening = undefined;
    if (commits) {
      if (commits.length) this.#log.add(commits, this.#state);
    } else
      this.#needFullCopy(
        this.#outside
          ? this.#outsideWords()
          : "The relay's database isn't equal to the end of its second copy. A full copy follows before the relay starts.",
      );
    this.#tellUntilStored();
    // Another program may have written while this was on its way.
    do await this.#log.saved();
    while (!this.#look(0));
    this.#starting = false;
  }

  /** Resolves once the second copy has everything that was committed so far. */
  async saved(): Promise<void> {
    // What another program changed since the relay's last commit was not noticed yet.
    if (!this.#log.stopped.aborted) this.#look(0);
    return this.#log.saved();
  }

  /**
   * Stops sending. Resolves once nothing is on its way and no full copy is being made. Call it before the database
   * closes, which the write owner does by itself.
   */
  close(): Promise<void> {
    this.#closing = true;
    // SQLite deletes its log when the database closes, and Windows can't delete an open file. After a write that failed,
    // the log must not be read again either: it may hold a commit that SQLite dropped.
    this.#reader.close();
    return this.#log.close();
  }

  #refuseOlder({ place }: LogEnd): void {
    const { stamp, nonce } = this.#state;
    if (place.stamp < stamp || (place.stamp === stamp && place.nonce === nonce)) return;
    throw new RelayHistoryChangedError(
      `The second copy holds newer work than this disk, so this server can't start. Another server may have continued it, or an older disk was put back. ${ON_THIS_DISK}`,
    );
  }

  /** The file is the whole database here: SQLite's log is empty, and this connection holds the write lock. */
  #readDatabase(): RelayFingerprint {
    const { key, file } = this.#source;
    const pages = numberOf(this.#db, "page_count"),
      pageSize = numberOf(this.#db, "page_size");
    const fingerprint = new RelayFingerprint(key, pageSize, pages);
    const bytes = pages * pageSize;
    tell(`Comparing the relay's database (${Math.ceil(bytes / 1e6)} MB) with its second copy.`);
    const buffer = Buffer.allocUnsafe(READ_BYTES);
    for (let at = 0; at < bytes;) {
      const piece = buffer.subarray(0, Math.min(READ_BYTES, bytes - at));
      for (let read = 0; read < piece.length;) {
        const count = readSync(file, piece, read, piece.length - read, at + read);
        if (count === 0)
          throw new Error(
            "The relay's database file is shorter than the database in it says, so the relay can't start.",
          );
        read += count;
      }
      fingerprint.read(at / pageSize + 1, piece);
      at += piece.length;
    }
    return fingerprint;
  }

  #dataVersion(): number {
    const version = (this.#versions.get() as { data_version?: unknown } | undefined)?.data_version;
    if (typeof version !== "number") throw new Error("SQLite didn't say who changed the database.");
    if (this.#latest?.version !== version) this.#latest = { version, sinceMs: performance.now() };
    return version;
  }

  /**
   * The commits that were not read yet. Null if they aren't exactly the number of commits that the relay made, or if
   * another program committed too. Then only a full copy can take in what is new.
   */
  #news(made: number): RelayCommit[] | null {
    const commits = this.#readLog();
    // Only after the log. The other way round, another program could empty the log and commit in between unnoticed.
    if (this.#dataVersion() !== this.#version) {
      this.#outside = true;
      return null;
    }
    return commits?.length === made ? commits : null;
  }

  /** Reads SQLite's log to its end. Null if that can't be all: something else cleared it, or it is too much at once. */
  #readLog(): RelayCommit[] | null {
    try {
      return this.#reader.rest(this.#opening?.left ?? LOG_LIMITS.commitsBytes);
    } catch (error) {
      if (!(error instanceof RelayCommitsMissedError)) throw error;
      // Opening can clear the log itself. A different data_version still counts as an outside write.
      if (!this.#opening) this.#outside = true;
      this.#reader.close();
      this.#reader = new RelayCommitReader(this.#source.relayPath);
      this.#reader.hold(this.#db);
      this.#reader.rest(0);
      return null;
    }
  }

  /** Adds what is new, which must be this many commits. False if a full copy has to follow instead. */
  #look(made: number): boolean {
    try {
      const commits = this.#news(made);
      if (commits && made) {
        this.#log.add(commits, this.#state);
        this.#tellUntilStored();
      }
      const cleared = this.#clearLog();
      // What another program did just before that can be gone from the log.
      if (this.#dataVersion() !== this.#version) this.#outside = true;
      if (commits && cleared && !this.#outside) return true;
      this.#needFullCopy(
        this.#outside
          ? this.#outsideWords()
          : "The relay's database changed in a way that its second copy can't follow. A full copy follows.",
      );
      return false;
    } catch (error) {
      // Something was read but not added. It would be missing from the copy without a sign, so the relay stops.
      this.#owner?.fail(error);
      throw error;
    }
  }

  /** What was read is in memory, or a full copy follows. So the log isn't needed any more. False if it held more. */
  #clearLog(): boolean {
    if (this.#reader.logPages < CLEAR_AT_PAGES) return true;
    try {
      this.#reader.clear();
    } catch (error) {
      // SQLite also leaves a failure for a later try, and the next look finds a commit that wasn't read yet.
      if (!(error instanceof RelayCommitsMissedError)) return true;
      this.#readLog();
      return false;
    }
    return true;
  }

  #needFullCopy(words: string): void {
    // The full copy that is about to be made holds this too.
    this.#log.addFullCopy(this.#state, !this.#preparing);
    if (this.#preparing) return;
    this.#tellUntilStored();
    if (words === this.#told) return;
    this.#told = words;
    // At the limit, no copy follows. The relay stops with words of its own.
    if (this.#source.notes.outside(Date.now()).length < OUTSIDE_CHANGES_PER_DAY) tell(words);
  }

  /** The log calls this again if it throws, and then everything happens again, with another new number. */
  async #fullCopy(): Promise<RelayFullCopy> {
    if (this.#failedCopy && performance.now() - this.#failedCopy.atMs < AFTER_FAILED_COPY_MS)
      throw this.#failedCopy.error;
    try {
      return await this.#newCopy();
    } catch (error) {
      if (!(error instanceof SecondCopyProblem)) this.#copyFailed(error);
      throw error;
    }
  }

  #copyFailed(error: unknown): void {
    this.#failedCopy = { error, atMs: performance.now() };
    if (this.#starting) this.#log.stop(error);
  }

  /** Gives the database the new commit number that belongs to the next full copy. */
  async #newNumber(): Promise<void> {
    const { notes } = this.#source;
    this.#limitOutside();
    // Before the commit, so that a full disk doesn't cause one with every try.
    await this.#checkRoom();
    this.#log.stopped.throwIfAborted();

    // Nothing else runs from here to the new number. Everything up to it is in the copy, whoever wrote it.
    this.#readLog();
    const version = this.#dataVersion();
    if (version !== this.#version) this.#outside = true;
    // Again, because another program may have written during the wait.
    this.#limitOutside();
    this.#version = version;
    if (this.#outside) {
      notes.addOutside(Date.now());
      this.#counted = true;
      this.#outside = false;
    }
    try {
      this.#owner!.raise();
      // Whatever this commit's own look found is in the copy too.
      this.#outside = false;
    } catch (error) {
      if (!isBusy(error)) throw error;
      const problem = new SecondCopyProblem(
        "Another program is writing to the relay's database, so a full copy has to wait. Stop the other program.",
        { cause: error },
      );
      if (this.#starting) this.#log.stop(problem);
      throw problem;
    }
  }

  /** Makes a full copy whose commit number no earlier snapshot can have. */
  async #newCopy(): Promise<RelayFullCopy> {
    const { stopped } = this.#log;
    this.#preparing = true;
    try {
      await this.#newNumber();
    } finally {
      this.#preparing = false;
    }
    let copy: RelayFullCopy | undefined;
    try {
      copy = await copyDatabase(this.#source);
      // After a write that failed, SQLite's log must not be read again.
      stopped.throwIfAborted();
      const changed = !this.#news(0);
      if (!changed) this.#flush();
      if (!changed) {
        const counted = this.#counted;
        this.#counted = false;
        const failed = (error: unknown) => {
          this.#counted = counted;
          this.#copyFailed(error);
        };
        return { ...copy, failed };
      }
    } catch (error) {
      copy?.remove();
      throw error;
    }
    copy.remove();
    throw new SecondCopyProblem(
      "The relay's database changed while it was copied, so the copy starts again.",
    );
  }

  /** Another program that keeps writing would need one full copy after another. */
  #limitOutside(): void {
    // A try that failed for another reason goes on with the same full copy.
    if (this.#counted && !this.#outside && this.#dataVersion() === this.#version) return;
    const times = this.#source.notes.outside(Date.now());
    if (times.length >= OUTSIDE_CHANGES_PER_DAY) {
      const oldest = times.at(-OUTSIDE_CHANGES_PER_DAY)!;
      // The next full minute, because the seconds are left out.
      const again = new Date(Math.ceil((oldest + DAY_MS) / 60_000) * 60_000);
      const problem = new SecondCopyProblem(
        `Another program changed the relay's database or cleared its log ${times.length} times in 24 hours while it was running. The limit is ${OUTSIDE_CHANGES_PER_DAY}, because each time needs a new full copy. All work is still in the database on this disk. Stop the other program. The relay can start again after ${again.toISOString().slice(0, 16).replace("T", " ")} UTC.`,
      );
      this.#log.stop(problem);
      throw problem;
    }
    this.#dataVersion();
    if (times.length && performance.now() - this.#latest!.sinceMs < QUIET_MS)
      throw new SecondCopyProblem(this.#outsideWords());
  }

  #outsideWords(): string {
    const before = this.#source.notes.outside(Date.now()).length,
      count = before + (this.#outside ? 1 : 0);
    const when = before
      ? `, which starts once the database has been left alone for ${QUIET_MS / 1_000} seconds`
      : "";
    return `Another program changed the relay's database or cleared its log while it was running (${count} of at most ${OUTSIDE_CHANGES_PER_DAY} times in 24 hours). The relay continues after a new full copy${when}. Stop the other program.`;
  }

  async #checkRoom(): Promise<void> {
    removeCopies(this.#source);
    const folder = dirname(this.#source.relayPath);
    const bytes = numberOf(this.#db, "page_count") * numberOf(this.#db, "page_size");
    const disk = await filesystemSpace(folder);
    // The same room that the relay needs to restart after a failed write.
    const needed = bytes + Math.min(100e6, disk.total / 10);
    if (disk.free < needed)
      throw new SecondCopyProblem(
        `${folder} has ${Math.floor(disk.free / 1e6)} MB free, and a full copy of the database needs ${Math.ceil(needed / 1e6)} MB there. Make room on its disk.`,
      );
  }

  /**
   * The copy can hold a commit that another program made without flushing it. After a power cut, this disk would then
   * know the object but not have the work in it.
   */
  #flush(): void {
    this.#reader.flush();
    if (process.platform !== "win32") {
      const folder = openSync(dirname(this.#source.relayPath), "r");
      try {
        fsyncSync(folder);
      } finally {
        closeSync(folder);
      }
    }
    fsyncSync(this.#source.file);
  }

  /** Nobody else sees yet that the relay waits. */
  #tellUntilStored(): void {
    if (this.#telling) return;
    this.#telling = setInterval(() => tell(this.#status()), TELL_EVERY_MS);
    const untilStored = async () => {
      try {
        do await this.#log.saved();
        while (this.#log.waits);
      } finally {
        clearInterval(this.#telling);
        this.#telling = this.#told = undefined;
      }
    };
    void untilStored().catch(() => {});
  }

  #status(): string {
    const { problem } = this.#log;
    const waits = this.#starting
      ? "The relay starts once its second copy has everything."
      : "The relay's second copy doesn't have everything yet.";
    if (problem === undefined) return waits;
    if (problem instanceof SecondCopyProblem) return problem.message;
    return `${waits} The last try failed (${serverLogLine(problem)}).`;
  }
}

const isBusy = (error: unknown) =>
  error instanceof Error &&
  "errcode" in error &&
  typeof error.errcode === "number" &&
  (error.errcode & 255) === 5;

function numberOf(
  db: SqliteDb | DatabaseSync,
  name: "page_count" | "page_size" | "schema_version",
): number {
  const value = (db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined)?.[name];
  if (typeof value !== "number") throw new Error(`SQLite didn't answer PRAGMA ${name}.`);
  return value;
}

const removeCopy = (path: string) => {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
};

/** Removes the full copies that this disk made. One that can't be removed now is tried again before the next copy. */
function removeCopies({ relayPath, notes }: SecondCopySource): void {
  for (const name of notes.all("copying"))
    try {
      removeCopy(join(dirname(relayPath), name));
      notes.remove("copying", name);
    } catch {}
}

/** Where SQLite keeps the schema number in the database file. */
const SCHEMA_NUMBER_AT = 40;
/** Copy as many pages as possible per step. Node requires a positive rate and SQLite takes a signed int. */
const BACKUP_PAGES_PER_STEP = 2_147_483_647;
/** `backup` keeps every page in its place, so later commits fit on top. `VACUUM INTO` would move them. */
async function copyDatabase({
  relayPath,
  notes,
  marker,
}: SecondCopySource): Promise<RelayFullCopy> {
  const name = `${basename(relayPath)}-copy-${randomUUID()}`,
    path = join(dirname(relayPath), name);
  const remove = () => {
    // What stays is removed before the next copy.
    try {
      removeCopy(path);
      notes.remove("copying", name);
    } catch {}
  };
  const db = readOnly(relayPath);
  try {
    notes.note("copying", name);
    // `backup` raises the schema number in the copy. It reads inside this transaction, so this is the number it replaced.
    db.exec("BEGIN");
    const schema = numberOf(db, "schema_version");
    await backup(db, path, { rate: BACKUP_PAGES_PER_STEP });
    const copy = readOnly(path, true);
    let state: RelayState, pageSize: number;
    try {
      state = marker(copy);
      pageSize = numberOf(copy, "page_size");
    } finally {
      copy.close();
    }
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(schema >>> 0);
    const file = openSync(path, "r+");
    try {
      if (writeSync(file, bytes, 0, 4, SCHEMA_NUMBER_AT) !== 4)
        throw new Error("The full copy could not be finished.");
    } finally {
      closeSync(file);
    }
    return { stamp: state.stamp, nonce: state.nonce, path, pageSize, remove };
  } catch (error) {
    remove();
    throw error;
  } finally {
    db.close();
  }
}
