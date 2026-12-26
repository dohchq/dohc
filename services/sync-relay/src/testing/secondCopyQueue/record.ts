import { createHmac, randomUUID } from "node:crypto";
import fs, {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { deriveSecondCopyKey, objectHash, type LogPlace } from "../../secondCopyFormat";
import type { LogEnd, RelayState } from "../../secondCopyLog";

export const MiB = 1024 * 1024;
export const partSize = 8 * MiB;
// Bounds of the disposable composition. There is no reader for arbitrary historical stores here.
export const maxParts = 512;
export const maxImage = partSize * maxParts;
export const maxObject = 132 * MiB;
const maxRecord = MiB;
export function requireProof(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error("Cannot verify second copy " + what + ".");
}

export interface Image extends RelayState {
  previous: string | null;
  fingerprint: string;
  pageSize: number;
  pages: number;
}
export type Local = { id: string; hash: string; size: number };
export type Capture = {
  origin: Image;
  raisedFrom?: Image;
  point?: Image;
  stage?: { id: string; remove: boolean; identity?: string; digest?: string };
  chunks: Local[];
  manifest?: Local;
  binding?: {
    index: number;
    previous: string;
    prefix: string;
    parts: { name: string; sha256: string }[];
    sending?: Local;
  };
};
export type Intent = { kind: "ordinary" | "safety" | "raise"; next: RelayState; before: Image };
export type Publication = { place: LogPlace; body: Local; full: boolean };
export interface State {
  namespace: string;
  generation: number;
  upgrade: string;
  source: Image;
  intent?: Intent;
  wal?: string;
  capture?: Capture;
  suffix: Image[];
  head: LogEnd | null;
  receipt: Local;
  pending?: Publication;
  winner?: LogEnd & { reserved: Local; creating?: true };
  writing?: Local;
  retiring: Local[];
}
export type Cut = (phase: string) => void;
export interface PrivateVolume {
  directory: string;
  // The caller has to supply the target filesystem's durable directory operation.
  syncDirectory: (path: string) => void;
  available: (path: string) => { free: number; capacity: number; device: string };
}

export function reserve(volume: PrivateVolume, side: string, dataBytes: number, sideBytes: number) {
  const charges = new Map<string, { free: number; capacity: number; bytes: number }>();
  for (const [path, bytes] of [
    [volume.directory, dataBytes],
    [side, sideBytes],
  ] as const) {
    const { device, free, capacity } = volume.available(path);
    requireProof(
      device &&
        [bytes, free, capacity].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        free <= capacity,
      "volume",
    );
    const old = charges.get(device);
    const total = (old?.bytes ?? 0) + bytes;
    requireProof(Number.isSafeInteger(total) && (!old || old.capacity === capacity), "allocation");
    charges.set(device, { free: Math.min(free, old?.free ?? free), capacity, bytes: total });
  }
  for (const { bytes, free, capacity } of charges.values()) {
    const need = bytes + Math.min(100e6, Math.ceil(capacity / 10));
    if (!Number.isSafeInteger(need) || free < need)
      throw new Error("Second copy needs " + need + " bytes, " + free + " bytes available.");
  }
}

export function authenticate(key: Buffer, body: string) {
  return createHmac("sha256", deriveSecondCopyKey(key, "local continuity", 32))
    .update(body)
    .digest("hex");
}
export function readRecord(side: DatabaseSync, key: Buffer): State {
  const row = side
    .prepare(
      "SELECT body, tag FROM sender WHERE singleton=1 AND length(CAST(body AS BLOB))<=? AND length(tag)=64",
    )
    .get(maxRecord);
  requireProof(
    typeof row?.body === "string" && authenticate(key, row.body) === row.tag,
    "continuity record",
  );
  const state = JSON.parse(row.body) as State;
  const marker = side.prepare("SELECT * FROM continuity WHERE singleton=1").get();
  requireProof(
    marker?.minimum_reader === 1 &&
      marker.upgrade === state.upgrade &&
      marker.namespace === state.namespace &&
      marker.generation === state.generation &&
      marker.confirmed_stamp === state.source.stamp &&
      marker.confirmed_nonce === state.source.nonce,
    "side marker",
  );
  return state;
}

function verifiedPath(volume: PrivateVolume, id: string) {
  requireProof(/^[0-9a-f-]{36}$/.test(id), "private name");
  const dir = volume.directory;
  const stat = lstatSync(dir);
  requireProof(
    stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(dir) === dir,
    "private directory",
  );
  if (process.platform !== "win32")
    requireProof(
      (stat.mode & 0o077) === 0 && stat.uid === process.getuid!(),
      "directory permissions",
    );
  return join(dir, id);
}

export function readLocal(
  volume: PrivateVolume,
  ref: Local,
  limit = maxObject,
  flushExact?: Buffer,
) {
  const path = verifiedPath(volume, ref.id);
  const stat = lstatSync(path, { bigint: true });
  requireProof(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.nlink === 1n &&
      stat.size === BigInt(ref.size) &&
      ref.size <= limit,
    "private file",
  );
  if (process.platform !== "win32")
    requireProof(
      (stat.mode & 0o077n) === 0n && stat.uid === BigInt(process.getuid!()),
      "file permissions",
    );
  const access = flushExact && process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY;
  const fd = openSync(path, access | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = fstatSync(fd, { bigint: true });
    requireProof(
      actual.dev === stat.dev &&
        actual.ino === stat.ino &&
        actual.size === stat.size &&
        actual.nlink === 1n,
      "private identity",
    );
    const data = readFileSync(fd);
    requireProof(data.length === ref.size && objectHash(data) === ref.hash, "private content");
    if (flushExact) {
      requireProof(data.equals(flushExact), "receipt before flush");
      fs.fsyncSync(fd);
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

export function receiptBytes(
  key: Buffer,
  state: Pick<State, "upgrade" | "namespace" | "generation">,
  head: LogEnd | null,
) {
  const { upgrade, namespace, generation } = state;
  const body = JSON.stringify({ upgrade, namespace, generation, head });
  const content = Buffer.from(authenticate(key, body) + body);
  requireProof(content.length <= 4096, "receipt length");
  return content;
}

export function verifyReceipt(volume: PrivateVolume, key: Buffer, s: State) {
  requireProof(
    readLocal(volume, s.receipt, 4096).equals(receiptBytes(key, s, s.head)),
    "confirmed receipt",
  );
}
export function verifyFiles(volume: PrivateVolume, key: Buffer, s: State) {
  verifyReceipt(volume, key, s);
  const files = new Set([s.receipt.id]);
  const add = (ref: { id: string } | undefined) => {
    if (!ref) return;
    requireProof(!files.has(ref.id), "duplicate file reference");
    files.add(ref.id);
  };
  add(s.pending?.body);
  add(s.winner?.reserved);
  add(s.capture?.manifest);
  add(s.capture?.stage);
  add(s.writing);
  add(s.capture?.binding?.sending);
  for (const ref of s.capture?.chunks ?? []) add(ref);
  for (const ref of s.retiring) add(ref);
  const dir = opendirSync(volume.directory);
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      requireProof(entry.isFile() && files.delete(entry.name), "unexpected private file");
    }
  } finally {
    dir.closeSync();
  }
  // Still-present files require positive verification, even when their
  // removal was already authorized. Only dispatchable files are mandatory.
  for (const ref of s.retiring) if (!files.delete(ref.id)) readLocal(volume, ref);
  if (s.writing && !files.delete(s.writing.id)) readLocal(volume, s.writing);
  if (s.pending) readLocal(volume, s.pending.body);
  if (s.capture?.binding?.sending) readLocal(volume, s.capture.binding.sending, partSize + MiB);
  for (const ref of s.capture?.chunks ?? []) readLocal(volume, ref, partSize + MiB);
  if (s.capture?.manifest) readLocal(volume, s.capture.manifest, MiB);
  if (s.winner) {
    const { reserved, place, hash, creating } = s.winner;
    if (!creating) requireProof(files.delete(reserved.id), "unused receipt reservation");
    else
      requireProof(
        readLocal(volume, reserved, 4096).equals(receiptBytes(key, s, { place, hash })),
        "reserved receipt",
      );
  }
  const stage = s.capture?.stage;
  if (stage && !stage.identity) requireProof(files.delete(stage.id), "unused stage reservation");
  else if (stage?.remove) files.delete(stage.id);
  requireProof(files.size === 0, "missing private evidence");
}

/** One synchronous owner. Every transition, including the next cleanup permission,
 * is authenticated and committed together with the corresponding continuity marker. */
export class RecordStore {
  constructor(
    readonly side: DatabaseSync,
    readonly state: State,
    readonly key: Buffer,
    readonly volume: PrivateVolume,
    readonly cut: Cut,
    readonly check: () => void,
  ) {}
  save(phase: string) {
    this.check();
    const { side, state } = this;
    requireProof(
      side.prepare("PRAGMA synchronous").get()?.synchronous === 2,
      "FULL continuity synchronization",
    );
    const body = JSON.stringify(state);
    requireProof(Buffer.byteLength(body) <= maxRecord, "metadata bound");
    side.exec("BEGIN IMMEDIATE");
    try {
      const update = side
        .prepare(
          "UPDATE continuity SET confirmed_stamp=?,confirmed_nonce=? WHERE singleton=1 AND upgrade=?",
        )
        .run(state.source.stamp, state.source.nonce, state.upgrade);
      requireProof(update.changes === 1, "continuity ownership");
      side
        .prepare("INSERT OR REPLACE INTO sender VALUES (1,?,?)")
        .run(body, authenticate(this.key, body));
      side.exec("COMMIT");
      this.cut("side-committed");
    } catch (error) {
      if (side.isTransaction)
        try {
          side.exec("ROLLBACK");
        } catch {
          /* Preserve the first failure. */
        }
      throw error;
    }
    requireProof(JSON.stringify(readRecord(side, this.key)) === body, "record readback");
    checkpoint(side);
    this.cut(phase);
  }

  put(data: Buffer, attach: (ref: Local) => void, phase: string) {
    requireProof(!this.state.writing && data.length <= maxObject, "file reservation");
    const ref = { id: randomUUID(), hash: objectHash(data), size: data.length };
    this.state.writing = ref;
    this.save("reserved");
    const path = verifiedPath(this.volume, ref.id);
    writeFileSync(path, data, { flag: "wx", mode: 0o600, flush: true });
    this.volume.syncDirectory(this.volume.directory);
    readLocal(this.volume, ref);
    this.cut("file-durable");
    attach(ref);
    delete this.state.writing;
    this.save(phase);
  }

  retire() {
    const { retiring } = this.state;
    while (retiring.length) {
      this.check();
      verifyReceipt(this.volume, this.key, this.state);
      const ref = retiring.at(-1)!;
      const path = verifiedPath(this.volume, ref.id);
      if (lstatSync(path, { throwIfNoEntry: false })) {
        readLocal(this.volume, ref);
        unlinkSync(path);
        this.cut("unlinked");
      }
      this.volume.syncDirectory(this.volume.directory);
      retiring.pop();
      this.save("retired");
    }
  }
}

export function checkpoint(db: DatabaseSync) {
  const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  requireProof(row?.busy === 0 && row.log === 0 && row.checkpointed === 0, "complete checkpoint");
}

export function writeReceipt(store: RecordStore) {
  const { volume, key, state: s } = store;
  const { reserved, place, hash } = s.winner!;
  const bytes = receiptBytes(key, s, { place, hash });
  const path = verifiedPath(volume, reserved.id);
  store.check();
  verifyReceipt(volume, key, s);
  if (!s.winner!.creating) {
    // After this commit, even a crash before open leaves an ambiguous
    // absence. Never recreate a receipt whose creation may have started.
    s.winner!.creating = true;
    store.save("receipt-creating");
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    store.cut("new-receipt");
  }
  readLocal(volume, reserved, 4096, bytes);
  store.cut("receipt-flushed");
  volume.syncDirectory(volume.directory);
  requireProof(readLocal(volume, reserved, 4096).equals(bytes), "new receipt");
  store.cut("receipt-durable");
}
