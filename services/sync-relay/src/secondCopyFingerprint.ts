import { hash } from "node:crypto";
import type { RelayCommit } from "./secondCopyCommits";
import { deriveSecondCopyKey } from "./secondCopyFormat";

const KEY_BYTES = 32;
const HEAD_BYTES = KEY_BYTES + 8;
/** SQLite never uses the page that holds this byte (https://sqlite.org/fileformat2.html#the_lock_byte_page). */
const LOCK_BYTE = 1024 * 1024 * 1024;
/**
 * The change counter, the counter that the header's page count belongs to, and the version of SQLite that wrote it.
 * `backup` changes them, and nothing people store is there. The fingerprint counts the pages itself.
 */
const CHANGE_COUNTERS = [
  [24, 28],
  [92, 100],
] as const;

/**
 * A fingerprint of a whole relay database that can follow each commit without reading the database again. A server that
 * starts compares its own with the one in the newest object of its second copy.
 *
 * It is the number of pages, and the sum of a 128-bit number for each page. That number is the start of a SHA-256 over
 * a secret key, the page's place and its content. Without the key, nobody can choose pages whose sum stays the same.
 */
export class RelayFingerprint {
  readonly #pageSize: number;
  readonly #input: Buffer;
  #pages = 0;
  /** Two halves for each page. A page that doesn't count is zero. */
  #numbers = new BigUint64Array(0);
  readonly #sum = new BigUint64Array(2);

  /** Starts with this many pages. Each of them still has to be read. */
  constructor(key: Buffer, pageSize: number, pages: number) {
    this.#pageSize = pageSize;
    this.#input = Buffer.alloc(HEAD_BYTES + pageSize);
    this.#input.set(deriveSecondCopyKey(key, "fingerprint", KEY_BYTES));
    this.#input.writeUInt32BE(pageSize, KEY_BYTES);
    if (!Number.isInteger(pages) || pages < 1)
      throw new Error("A relay database is a whole number of pages.");
    this.#resize(pages);
  }

  get value(): string {
    const [high, low] = this.#sum;
    const hex = (half: bigint) => half.toString(16).padStart(16, "0");
    return `${this.#pages}-${hex(high!)}${hex(low!)}`;
  }

  /** Counts the pages of the database file that these bytes hold, from this page on. Pages count from 1. */
  read(from: number, bytes: Buffer): void {
    const count = bytes.length / this.#pageSize;
    if (
      !Number.isInteger(count) ||
      !Number.isInteger(from) ||
      from < 1 ||
      from - 1 + count > this.#pages
    )
      throw new Error("These bytes aren't pages of this relay database.");
    for (let at = 0; at < count; at += 1)
      this.#put(from + at, bytes.subarray(at * this.#pageSize, (at + 1) * this.#pageSize));
  }

  /** Follows a commit, the way `applyRelayCommit` changes the file. */
  apply({ pages, databasePages }: RelayCommit): void {
    const before = this.#pages;
    this.#resize(databasePages);
    // SQLite can grow the database by a page that it doesn't write. In the file, that page is empty.
    let empty: Buffer | undefined;
    for (let page = before + 1; page <= databasePages; page += 1)
      if (!pages.has(page)) this.#put(page, (empty ??= Buffer.alloc(this.#pageSize)));
    for (const [page, content] of pages) if (page <= databasePages) this.#put(page, content);
  }

  #put(page: number, content: Buffer): void {
    if (content.length !== this.#pageSize) throw new Error("A relay database has one page size.");
    if (page === LOCK_BYTE / this.#pageSize + 1) return;
    const input = this.#input;
    input.writeUInt32BE(page, KEY_BYTES + 4);
    input.set(content, HEAD_BYTES);
    if (page === 1)
      for (const [from, to] of CHANGE_COUNTERS) input.fill(0, HEAD_BYTES + from, HEAD_BYTES + to);
    const digest = hash("sha256", input, "buffer");
    for (const half of [0, 1]) this.#count(page, half, digest.readBigUInt64BE(half * 8));
  }

  /** Takes out what this page counted before. Both the numbers and the sums wrap around at 64 bits. */
  #count(page: number, half: number, number: bigint): void {
    const at = 2 * (page - 1) + half;
    this.#sum[half]! += number - this.#numbers[at]!;
    this.#numbers[at] = number;
  }

  #resize(pages: number): void {
    for (let page = pages + 1; page <= this.#pages; page += 1)
      for (const half of [0, 1]) this.#count(page, half, 0n);
    if (pages * 2 > this.#numbers.length) {
      // Growing in steps keeps a database that grows page by page from being copied each time.
      const steps = this.#pages === 0 ? pages : Math.ceil(pages * 1.25);
      const larger = new BigUint64Array(steps * 2);
      larger.set(this.#numbers);
      this.#numbers = larger;
    }
    this.#pages = pages;
  }
}
