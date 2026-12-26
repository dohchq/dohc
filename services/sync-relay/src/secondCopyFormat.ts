import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createZstdCompress, zstdDecompress } from "node:zlib";
import type { RelayCommit } from "./secondCopyCommits";

/**
 * The objects of a live second copy (docs/engineering/adr/0026-saved-means-two-places.md).
 *
 * The log is a row of numbered objects. Each one holds the SHA-256 of the one before it, so a missing, swapped or
 * changed object is noticed. Everything is compressed, then encrypted with its own name as authenticated data.
 * Storage sees only names, sizes and times.
 */

/** Where an object stands in the log, and the relay's state after it. */
export interface LogPlace {
  namespace: string;
  generation: number;
  /** Counts from 1 in each generation. */
  index: number;
  /** The SHA-256 of the object before it, or "" for the first. */
  previous: string;
  /** The relay's commit number and random marker after this object. */
  stamp: number;
  nonce: string;
  /** The `RelayFingerprint` of the database after this object. */
  fingerprint: string;
  /** The index of the newest full copy up to here. Rebuilding the database needs that one and everything after it. */
  fullCopy: number;
}
export type LogContent =
  /** The commits after number `from`, in order. There are none in an object that only keeps the server's place. */
  | { kind: "commits"; from: number; commits: RelayCommit[] }
  /** A copy of the whole database file, stored as parts before this object. The hashes are of their sealed bytes. */
  | { kind: "full"; parts: { name: string; sha256: string }[] };
export type LogObject = LogPlace & LogContent;

const digits = (value: number, length: number) => {
  if (!Number.isSafeInteger(value) || value < 1 || String(value).length > length)
    throw new Error(`Not a place in a second copy's log: ${value}`);
  return String(value).padStart(length, "0");
};
/** Names sort in the order of the log. */
export const logPrefix = (generation: number) => `log/${digits(generation, 6)}/`;
export const logName = (generation: number, index: number) =>
  logPrefix(generation) + digits(index, 12);
/** Where the parts of the full copy at this place in the log are stored. */
export const fullCopyPrefix = (generation: number, index: number) =>
  `full/${digits(generation, 6)}/${digits(index, 12)}/`;

const MAGIC = Buffer.from("dohccpy1");
const KEY_ID_BYTES = 8;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const TAG_AT = MAGIC.length + KEY_ID_BYTES + IV_BYTES;
const BODY_AT = TAG_AT + TAG_BYTES;
const STEP_BYTES = 1024 * 1024;
const decompress = promisify(zstdDecompress);

export function deriveSecondCopyKey(key: Buffer, use: string, length: number): Buffer {
  // A blank or cut-off setting would otherwise seal objects that anyone can open.
  if (key.length !== 32) throw new Error("The second copy key must be 32 bytes.");
  return Buffer.from(hkdfSync("sha256", key, "", `dohc second copy v1 ${use}`, length));
}
const authenticated = (name: string, keyId: Buffer) =>
  Buffer.concat([MAGIC, keyId, Buffer.from(name)]);

/** Joins small pieces and cuts large ones, so that each is about as large as one step. */
function* steps(pieces: Iterable<Buffer>): Generator<Buffer> {
  let small: Buffer[] = [],
    bytes = 0;
  for (const piece of pieces) {
    for (let at = 0; at < piece.length; at += STEP_BYTES) {
      const part = piece.subarray(at, at + STEP_BYTES);
      small.push(part);
      bytes += part.length;
      if (bytes < STEP_BYTES) continue;
      yield Buffer.concat(small);
      small = [];
      bytes = 0;
    }
  }
  if (bytes) yield Buffer.concat(small);
}

/**
 * Compresses and encrypts one object, whose content can come in pieces. Sealing the same content again gives different
 * bytes, so keep them to send them again. A large object goes through in steps, so that this holds it only once.
 */
export async function sealObject(
  key: Buffer,
  name: string,
  content: Buffer | Buffer[],
): Promise<Buffer> {
  const pieces = Array.isArray(content) ? content : [content];
  const keyId = deriveSecondCopyKey(key, "key id", KEY_ID_BYTES);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", deriveSecondCopyKey(key, "objects", 32), iv);
  cipher.setAAD(authenticated(name, keyId));
  let bytes = 0;
  for (const piece of pieces) bytes += piece.length;
  // Content that can't be compressed grows by less than this. `set` throws if it ever didn't fit.
  const sealed = Buffer.allocUnsafeSlow(BODY_AT + bytes + Math.ceil(bytes / 128) + 1024);
  let at = BODY_AT;
  await pipeline(
    steps(pieces),
    createZstdCompress({ chunkSize: STEP_BYTES / 4 }),
    async (compressed: AsyncIterable<Buffer>) => {
      for await (const chunk of compressed) {
        sealed.set(cipher.update(chunk), at);
        at += chunk.length;
      }
    },
  );
  cipher.final();
  sealed.set(Buffer.concat([MAGIC, keyId, iv, cipher.getAuthTag()]));
  return sealed.subarray(0, at);
}

/** Decrypts an object, and refuses one that was changed or stored under another name. */
export async function openObject(key: Buffer, name: string, sealed: Buffer): Promise<Buffer> {
  if (sealed.length < BODY_AT || !sealed.subarray(0, MAGIC.length).equals(MAGIC))
    throw new Error(`${name} is not a second copy object.`);
  const keyId = sealed.subarray(MAGIC.length, MAGIC.length + KEY_ID_BYTES);
  if (!keyId.equals(deriveSecondCopyKey(key, "key id", KEY_ID_BYTES)))
    throw new Error(`${name} was sealed with a different second copy key.`);
  const ivAt = MAGIC.length + KEY_ID_BYTES;
  const decipher = createDecipheriv(
    "aes-256-gcm",
    deriveSecondCopyKey(key, "objects", 32),
    sealed.subarray(ivAt, TAG_AT),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAAD(authenticated(name, keyId));
  decipher.setAuthTag(sealed.subarray(TAG_AT, BODY_AT));
  let compressed: Buffer;
  try {
    compressed = decipher.update(sealed.subarray(BODY_AT));
    // Checks the tag. In this mode it never holds back any bytes.
    decipher.final();
  } catch {
    throw new Error(`${name} could not be decrypted. It is damaged, changed or misplaced.`);
  }
  return decompress(compressed);
}

export const objectHash = (sealed: Buffer) => createHash("sha256").update(sealed).digest("hex");

/** An object's content: its header's length, the header as JSON, then each commit's pages. */
export async function sealLogObject(key: Buffer, object: LogObject): Promise<Buffer> {
  const { namespace, generation, index, previous, stamp, nonce, fingerprint, fullCopy } = object;
  const place = { namespace, generation, index, previous, stamp, nonce, fingerprint, fullCopy };
  const chunks: Buffer[] = [];
  let header: object;
  if (object.kind === "full") header = { ...place, kind: object.kind, parts: object.parts };
  else {
    const pageSize = object.commits[0]?.pages.values().next().value?.length ?? 0;
    header = { ...place, kind: object.kind, from: object.from, pageSize };
    for (const { pages, databasePages } of object.commits) {
      chunks.push(u32(databasePages), u32(pages.size));
      for (const [page, content] of pages) {
        if (content.length !== pageSize) throw new Error("A relay database has one page size.");
        chunks.push(u32(page), content);
      }
    }
  }
  const head = Buffer.from(JSON.stringify(header));
  return sealObject(key, logName(generation, index), [u32(head.length), head, ...chunks]);
}

export async function openLogObject(
  key: Buffer,
  generation: number,
  index: number,
  sealed: Buffer,
): Promise<LogObject> {
  const name = logName(generation, index);
  const content = await openObject(key, name, sealed);
  const start = 4 + content.readUInt32BE(0);
  const { pageSize, ...header } = JSON.parse(content.toString("utf8", 4, start)) as LogPlace & {
    pageSize?: number;
  } & ({ kind: "commits"; from: number } | Extract<LogContent, { kind: "full" }>);
  if (header.generation !== generation || header.index !== index)
    throw new Error(`${name} says it belongs in another place.`);
  if (header.kind === "full") return header;
  // A later release may add kinds, such as a recovery's claim. Never take one for an object without changes.
  if (header.kind !== "commits")
    throw new Error(`${name} is of a kind that this release doesn't know. Update dohc.`);
  const commits: RelayCommit[] = [];
  let at = start;
  while (at < content.length) {
    const commit: RelayCommit = { databasePages: content.readUInt32BE(at), pages: new Map() };
    const count = content.readUInt32BE(at + 4);
    at += 8;
    for (let read = 0; read < count; read += 1) {
      const page = content.readUInt32BE(at);
      at += 4;
      commit.pages.set(page, content.subarray(at, (at += pageSize!)));
    }
    commits.push(commit);
  }
  if (at !== content.length) throw new Error(`${name} ends in the middle of a commit.`);
  return { ...header, commits };
}

/**
 * Checks that `next` belongs to this relay and continues the log straight after `previous`, whose sealed bytes have
 * that hash. Without a previous object it must be the start of a log. A log that was cut off at its end passes, so
 * the caller must know where the log should end.
 */
export function assertFollows(
  namespace: string,
  previous: { place: LogPlace; hash: string } | null,
  next: LogObject,
): void {
  const broken = (problem: string) =>
    new Error(
      `The second copy's log is broken at ${logName(next.generation, next.index)}: ${problem}.`,
    );
  if (next.namespace !== namespace) throw broken("it belongs to another relay");
  // Every commit raises the relay's commit number by one, so counting finds a missing one.
  if (next.kind === "commits" && next.stamp !== next.from + next.commits.length)
    throw broken("its commits don't add up to its commit number");
  if (!previous) {
    if (next.index !== 1 || next.previous !== "") throw broken("the start is missing");
    if (next.kind !== "full") throw broken("a log starts with a full copy");
  }
  if (next.fullCopy !== (next.kind === "full" ? next.index : previous?.place.fullCopy))
    throw broken("it names another full copy than the newest one");
  if (!previous) return;
  const before = previous.place;
  if (next.generation !== before.generation) throw broken("it belongs to another generation");
  if (next.index !== before.index + 1 || next.previous !== previous.hash)
    throw broken("it doesn't follow the object before it");
  if (next.kind === "commits" && next.from !== before.stamp) throw broken("commits are missing");
  if (next.stamp < before.stamp) throw broken("it goes back to an older commit");
  if (next.stamp > before.stamp) return;
  // Another program can change the database without raising the number. A snapshot from before that change would
  // otherwise look as new as the full copy that holds it.
  if (next.kind === "full") throw broken("its full copy has no commit number of its own");
  if (next.nonce !== before.nonce)
    throw broken("it holds a different commit under the same number");
  if (next.fingerprint !== before.fingerprint)
    throw broken("it says that the database changed without a commit");
}

function u32(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32BE(value);
  return bytes;
}
