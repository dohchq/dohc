import { createHash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { addChecksum, checksumAt, type RelayCommit } from "../../secondCopyCommits";
import { RelayFingerprint } from "../../secondCopyFingerprint";
import { maxImage, MiB, requireProof, type Image } from "./record";

export function readAt(fd: number, bytes: Buffer, position: number) {
  for (let at = 0; at < bytes.length;) {
    const n = readSync(fd, bytes, at, bytes.length - at, position + at);
    requireProof(n > 0, "file length");
    at += n;
  }
  return bytes;
}

export function coldImage(fd: number, key: Buffer, pageSize: number) {
  const size = fstatSync(fd).size;
  requireProof(
    Number.isInteger(pageSize) &&
      pageSize >= 512 &&
      pageSize <= 65536 &&
      (pageSize & (pageSize - 1)) === 0 &&
      size <= maxImage &&
      size > 0 &&
      size % pageSize === 0,
    "page size and length",
  );
  const fingerprint = new RelayFingerprint(key, pageSize, size / pageSize);
  const buffer = Buffer.allocUnsafeSlow(Math.min(MiB, size));
  for (let at = 0; at < size; at += buffer.length) {
    fingerprint.read(
      1 + at / pageSize,
      readAt(fd, buffer.subarray(0, Math.min(size - at, buffer.length)), at),
    );
  }
  return fingerprint;
}

export function marker(db: DatabaseSync, namespace: string, generation: number, upgrade: string) {
  const row = db.prepare("SELECT * FROM sync_relay_continuity WHERE singleton=1").get();
  requireProof(
    row?.minimum_reader === 1 &&
      row.namespace === namespace &&
      row.generation === generation &&
      row.upgrade === upgrade &&
      typeof row.stamp === "number" &&
      Number.isSafeInteger(row.stamp) &&
      row.stamp >= 0 &&
      typeof row.nonce === "string" &&
      (typeof row.previous_nonce === "string" || row.previous_nonce === null),
    "main marker",
  );
  return {
    stamp: row.stamp,
    nonce: row.nonce,
    previous: row.previous_nonce,
    pageSize: Number(db.prepare("PRAGMA page_size").get()!.page_size),
    pages: Number(db.prepare("PRAGMA page_count").get()!.page_count),
  };
}

export function checkImage(actual: Image, expected: Image) {
  requireProof(
    actual.stamp === expected.stamp &&
      actual.nonce === expected.nonce &&
      actual.previous === expected.previous &&
      actual.fingerprint === expected.fingerprint &&
      actual.pages === expected.pages &&
      actual.pageSize === expected.pageSize,
    "exact database state",
  );
}

// Each numbered transition starts with an empty WAL. A failed checkpoint stops this
// composition before any other write. No search for a plausible commit in stale bytes.
function scan(fd: number, pageSize: number, visit: (page: number, data: Buffer) => void) {
  const length = fstatSync(fd).size;
  const frameSize = 24 + pageSize;
  requireProof(
    length >= 32 + frameSize && length <= 2 * maxImage && (length - 32) % frameSize === 0,
    "WAL length",
  );
  const header = readAt(fd, Buffer.alloc(32), 0);
  let checksum = addChecksum([0, 0], header.subarray(0, 24));
  requireProof(
    header.readUInt32BE(0) === 0x377f0682 &&
      header.readUInt32BE(4) === 3007000 &&
      header.readUInt32BE(8) === pageSize &&
      checksumAt(header, 24, checksum),
    "WAL header",
  );
  const digest = createHash("sha256").update(header);
  const frame = Buffer.allocUnsafeSlow(frameSize);
  let pages = 0;
  for (let at = 32; at < length; at += frameSize) {
    readAt(fd, frame, at);
    digest.update(frame);
    const page = frame.readUInt32BE(0);
    pages = frame.readUInt32BE(4);
    const data = frame.subarray(24);
    checksum = addChecksum(addChecksum(checksum, frame.subarray(0, 8)), data);
    requireProof(
      page > 0 &&
        page * pageSize <= maxImage &&
        header.subarray(16, 24).equals(frame.subarray(8, 16)) &&
        checksumAt(frame, 16, checksum) &&
        pages * pageSize <= maxImage &&
        (pages !== 0) === (at + frameSize === length),
      "single committed WAL transition",
    );
    visit(page, data);
  }
  requireProof(fstatSync(fd).size === length, "stable WAL length");
  return { pages, hash: digest.digest("hex") };
}

/** One bounded map. On overflow replay the exact checked stream into the
 * independent source fingerprint, including repeated pages and truncation. */
export function transition(
  fd: number,
  fingerprint: RelayFingerprint,
  pageSize: number,
  limit: number,
) {
  const pages = new Map<number, Buffer>();
  let overflow = false;
  const first = scan(fd, pageSize, (page, data) => {
    if (overflow) return;
    let owned = pages.get(page);
    if (!owned) {
      if ((pages.size + 1) * pageSize > limit) {
        pages.clear();
        overflow = true;
        return;
      }
      owned = Buffer.allocUnsafeSlow(pageSize);
      pages.set(page, owned);
    }
    owned.set(data);
  });
  const commit: RelayCommit = { databasePages: first.pages, pages };
  fingerprint.apply(commit);
  const second = scan(fd, pageSize, (page, data) => {
    if (overflow && page <= first.pages) fingerprint.read(page, data);
  });
  requireProof(second.hash === first.hash, "stable WAL frames");
  return { commit: overflow ? null : commit, pages: first.pages, hash: first.hash };
}
