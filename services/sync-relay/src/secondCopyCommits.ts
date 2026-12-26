import {
  closeSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import type { SqliteDb } from "./storage/types";

/** What one commit changed. Applied in order to a copy of the database file, commits rebuild it exactly. */
export interface RelayCommit {
  /** The new content of each changed page, by page number. Pages count from 1. */
  pages: Map<number, Buffer>;
  /** The size of the whole database after this commit, in pages. */
  databasePages: number;
}

/** SQLite's log was cleared before every commit in it was read. Only a full copy can bring the second copy up to date. */
export class RelayCommitsMissedError extends Error {
  override name = "RelayCommitsMissedError";
}

const HEADER_BYTES = 32;
const FRAME_HEADER_BYTES = 24;
// Checksums use the byte order of the machine that wrote the log. Every machine the relay runs on is little-endian.
const LITTLE_ENDIAN_LOG = 0x377f0682;
type Checksum = readonly [number, number];
const NO_CHECKSUM: Checksum = [0, 0];
/** How far the log has been read. Each frame's checksum continues from the frame before it. */
interface Position {
  frames: number;
  checksum: Checksum;
}

/**
 * Reads each commit from SQLite's write-ahead log, and keeps SQLite from clearing that log by itself.
 *
 * SQLite appends every page a commit changed as one frame, and marks the commit's last frame. It counts a frame
 * only if its salts match the log's header and its running checksum is right, so a commit that a crash cut short
 * is ignored. This reader follows the same rules (https://sqlite.org/fileformat2.html#the_write_ahead_log).
 *
 * It can read what a crash left behind before anything opens the database. It must never open the database file
 * itself: closing that file would release this process's SQLite locks on it.
 *
 * It can't notice every commit it missed, for example one cleared before the first read. The caller must also
 * compare how many commits it read with the relay's commit number, which every commit raises by one.
 */
export class RelayCommitReader {
  readonly #path: string;
  #file: number | undefined;
  #db: SqliteDb | undefined;
  #salts: string | undefined;
  #position: Position = { frames: 0, checksum: NO_CHECKSUM };
  // Everything read so far is in the database file, so SQLite may start the log again from the top.
  #cleared = false;

  constructor(relayPath: string) {
    this.#path = `${relayPath}-wal`;
  }

  /**
   * Stops SQLite from clearing the log by itself. Call it before the first write. Closing the database still clears
   * the log. If a crash left commits, call `clear` once the second copy has them, also before the first write:
   * SQLite may otherwise start the log again, and `next` then reports missed commits.
   */
  hold(db: SqliteDb): void {
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal")
      throw new Error("A second copy needs the relay database in WAL mode.");
    if (db.prepare("PRAGMA wal_autocheckpoint = 0").get()?.wal_autocheckpoint !== 0)
      throw new Error("SQLite did not stop clearing its log by itself.");
    // Opening and closing the database deletes the log, so the file read until now may be gone.
    this.close();
    this.#db = db;
  }

  /**
   * The oldest commit not read yet, or null when there is none. Never call it after a COMMIT that failed: the log
   * can hold that commit although SQLite dropped it.
   */
  next(): RelayCommit | null {
    const found = this.#read();
    if (found) this.#advance(found.end);
    return found && found.commit;
  }

  /** Every commit not read yet. Null when their pages hold more than this, but they then count as read too. */
  rest(maxBytes: number): RelayCommit[] | null {
    const commits: RelayCommit[] = [];
    let left = maxBytes;
    for (let found = this.#read(left); found; found = this.#read(left)) {
      this.#advance(found.end);
      left -= found.bytes;
      if (left >= 0) commits.push(found.commit);
      else commits.length = 0;
    }
    return left < 0 ? null : commits;
  }

  /** How many pages the log holds, as far as it was read. */
  get logPages(): number {
    return this.#position.frames;
  }

  /**
   * Moves the commits into the database file, so that SQLite reuses the log's space. Call it only once the second
   * copy has every commit read so far. Returns false while another connection still reads older pages; try again later.
   */
  clear(): boolean {
    if (!this.#db) throw new Error("The relay database is not held.");
    if (this.#read())
      throw new RelayCommitsMissedError("The log still holds a commit that was not read.");
    // PASSIVE never waits for a reader, as SQLite's own clearing doesn't.
    const result = this.#db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    if (result?.busy !== 0) return false;
    if (result.log !== this.#position.frames)
      throw new RelayCommitsMissedError("The second copy did not read the same log as SQLite.");
    if (result.log !== result.checkpointed) return false;
    this.#cleared = true;
    return true;
  }

  /**
   * Moves everything into the database file, read or not, and empties the log. It waits for other connections, and
   * leaves the log as it is if they take too long. Only for a start, which then compares the whole file.
   */
  empty(): void {
    if (!this.#db) throw new Error("The relay database is not held.");
    this.#db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  }

  /** Whether the log's file holds nothing, so that the database file is the whole database. */
  get isEmpty(): boolean {
    return !statSync(this.#path, { throwIfNoEntry: false })?.size;
  }

  /** Flushes the log to this disk, with commits that another program made without flushing them. */
  flush(): void {
    if (this.#open()) fsyncSync(this.#file!);
  }

  close(): void {
    if (this.#file !== undefined) closeSync(this.#file);
    this.#file = undefined;
  }

  #advance(end: Position): void {
    this.#position = end;
    this.#cleared = false;
  }

  /** The next commit. Its pages are left out once they hold more than `maxBytes`. */
  #read(maxBytes = Infinity): { commit: RelayCommit; bytes: number; end: Position } | null {
    const pageSize = this.#pageSize();
    if (pageSize === null) return null;
    let { frames, checksum } = this.#position;
    const pages: RelayCommit["pages"] = new Map();
    let bytes = 0;
    for (;;) {
      const size = FRAME_HEADER_BYTES + pageSize;
      const frame = this.#bytes(HEADER_BYTES + frames * size, size);
      if (!frame || frame.toString("hex", 8, 16) !== this.#salts) return null;
      const page = frame.readUInt32BE(0);
      const databasePages = frame.readUInt32BE(4);
      const content = frame.subarray(FRAME_HEADER_BYTES);
      checksum = addChecksum(checksum, frame.subarray(0, 8));
      checksum = addChecksum(checksum, content);
      if (!checksumAt(frame, 16, checksum)) return null;
      frames += 1;
      // If a commit holds a page twice, the last one counts.
      if (!pages.has(page)) bytes += pageSize;
      if (bytes <= maxBytes) pages.set(page, content);
      else pages.clear();
      if (databasePages !== 0)
        return { commit: { pages, databasePages }, bytes, end: { frames, checksum } };
    }
  }

  /** Reads the log's header, and notices when SQLite has started the log again. Null when the log is empty. */
  #pageSize(): number | null {
    const header = this.#open() ? this.#bytes(0, HEADER_BYTES) : null;
    const checksum = header ? addChecksum(NO_CHECKSUM, header.subarray(0, 24)) : NO_CHECKSUM;
    const valid = header?.readUInt32BE(0) === LITTLE_ENDIAN_LOG && checksumAt(header, 24, checksum);
    const salts = valid ? header.toString("hex", 16, 24) : undefined;
    if (salts !== this.#salts) {
      // A first write that was rolled back also leaves new salts, but then nothing was read under the old ones.
      if (this.#position.frames > 0 && !this.#cleared)
        throw new RelayCommitsMissedError(
          "The relay's log was cleared before the second copy had all of it.",
        );
      this.#salts = salts;
      this.#position = { frames: 0, checksum };
    }
    return valid ? header.readUInt32BE(8) : null;
  }

  #open(): boolean {
    if (this.#file !== undefined) return true;
    let file: number;
    try {
      file = openSync(this.#path, "r+");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    // A crash can leave a commit that this disk has not flushed. The second copy must never be ahead of it.
    try {
      fsyncSync(file);
    } catch (error) {
      closeSync(file);
      throw error;
    }
    this.#file = file;
    return true;
  }

  #bytes(at: number, length: number): Buffer | null {
    const bytes = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const count = readSync(this.#file!, bytes, read, length - read, at + read);
      if (count === 0) return null;
      read += count;
    }
    return bytes;
  }
}

/** Applies a commit to a copy of the database file that holds every commit before it. The caller flushes the file. */
export function applyRelayCommit(file: number, commit: RelayCommit): void {
  let pageSize = 0;
  for (const [page, content] of commit.pages) {
    pageSize = content.length;
    let written = 0;
    while (written < pageSize)
      written += writeSync(
        file,
        content,
        written,
        pageSize - written,
        (page - 1) * pageSize + written,
      );
  }
  ftruncateSync(file, commit.databasePages * pageSize);
}

/** SQLite's running checksum over pairs of 32-bit words. */
export function addChecksum([first, second]: Checksum, bytes: Buffer): Checksum {
  const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  for (let at = 0; at < bytes.length; at += 8) {
    first = (first + words.getUint32(at, true) + second) >>> 0;
    second = (second + words.getUint32(at + 4, true) + first) >>> 0;
  }
  return [first, second];
}

export const checksumAt = (bytes: Buffer, at: number, [first, second]: Checksum) =>
  bytes.readUInt32BE(at) === first && bytes.readUInt32BE(at + 4) === second;
