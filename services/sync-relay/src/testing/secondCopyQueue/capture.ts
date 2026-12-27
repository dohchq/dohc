import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { backup, type DatabaseSync } from "node:sqlite";
import { cleanupAfter, type Ownership } from "./ownership";
import { openObject, sealObject } from "../../secondCopyFormat";
import { RelayFingerprint } from "../../secondCopyFingerprint";
import {
  type Capture,
  type Image,
  maxImage,
  maxParts,
  MiB,
  partSize,
  type PrivateVolume,
  readLocal,
  type RecordStore,
  requireProof,
  type State,
  verifyFiles,
} from "./record";
import { checkImage, marker, readAt } from "./wal";

function localName(s: State, point: Image, index: number | "manifest") {
  return "local/" + s.upgrade + "/" + point.nonce + "/" + index;
}

export async function chunk(
  volume: PrivateVolume,
  key: Buffer,
  s: State,
  c: Capture,
  index: number,
) {
  const point = c.point!;
  const data = await openObject(
    key,
    localName(s, point, index),
    readLocal(volume, c.chunks[index]!, partSize + MiB),
  );
  requireProof(
    data.length === Math.min(partSize, point.pages * point.pageSize - index * partSize),
    "protected part length",
  );
  return data;
}

function manifest(state: State, c: Capture, digest: string) {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      namespace: state.namespace,
      generation: state.generation,
      upgrade: state.upgrade,
      origin: c.origin,
      raisedFrom: c.raisedFrom,
      point: c.point,
      chunks: c.chunks,
      digest,
    }),
  );
}

export async function verifyCapture(
  volume: PrivateVolume,
  key: Buffer,
  s: State,
  signal: AbortSignal,
) {
  const c = s.capture;
  requireProof(c?.manifest && c.point, "protected source");
  const { point } = c;
  requireProof(
    point.pages * point.pageSize <= maxImage &&
      c.chunks.length <= maxParts &&
      c.chunks.length === Math.ceil((point.pages * point.pageSize) / partSize),
    "manifest coverage",
  );
  const body = await openObject(
    key,
    localName(s, point, "manifest"),
    readLocal(volume, c.manifest, MiB),
  );
  const fp = new RelayFingerprint(key, point.pageSize, point.pages);
  const digest = createHash("sha256");
  for (let i = 0; i < c.chunks.length; i++) {
    signal.throwIfAborted();
    const data = await chunk(volume, key, s, c, i);
    fp.read(1 + (i * partSize) / point.pageSize, data);
    digest.update(data);
  }
  requireProof(
    fp.value === point.fingerprint && manifest(s, c, digest.digest("hex")).equals(body),
    "protected manifest and fingerprint",
  );
}

function stagePath(volume: PrivateVolume, c: Capture) {
  requireProof(c.stage && /^[0-9a-f-]{36}$/.test(c.stage.id), "stage name");
  return join(volume.directory, c.stage.id);
}
/** An unfinished plaintext stage is disposable only under its original
 * reserved identity and with a proved, still-frozen source. Once sealed,
 * the exact digest is required too. */
export function verifyStage(volume: PrivateVolume, s: State) {
  const c = s.capture;
  if (!c?.stage) return;
  requireProof(c.point && (c.manifest || (!c.binding && !s.suffix.length)), "stage phase");
  const path = stagePath(volume, c);
  const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (!stat) {
    requireProof(c.stage.remove || !c.stage.identity, "missing stage");
    return;
  }
  const bytes = c.point.pages * c.point.pageSize;
  requireProof(
    stat.isFile() &&
      stat.nlink === 1n &&
      Number(stat.size) <= bytes &&
      String(stat.dev) + ":" + String(stat.ino) === c.stage.identity,
    "stage identity",
  );
  if (process.platform !== "win32")
    requireProof(
      (stat.mode & 0o077n) === 0n && stat.uid === BigInt(process.getuid!()),
      "stage permissions",
    );
  if (!c.stage.digest) {
    requireProof(!c.manifest, "stage proof");
    return path;
  }
  requireProof(Number(stat.size) === bytes, "stage length");
  const digest = createHash("sha256");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const held = fstatSync(fd, { bigint: true });
    requireProof(
      held.dev === stat.dev && held.ino === stat.ino && held.size === stat.size,
      "held stage",
    );
    const buffer = Buffer.allocUnsafeSlow(MiB);
    for (let at = 0; at < Number(stat.size); at += buffer.length) {
      digest.update(
        readAt(fd, buffer.subarray(0, Math.min(buffer.length, Number(stat.size) - at)), at),
      );
    }
  } finally {
    closeSync(fd);
  }
  requireProof(c.stage.digest === digest.digest("hex"), "stage contents");
  return path;
}

// The ready transition grants permission to remove the backup. Prove it
// still exists with the sealed contents before absence becomes acceptable.
function markReady(store: RecordStore) {
  const { state, volume, key } = store;
  const c = state.capture;
  requireProof(
    c?.manifest && c.stage?.identity && c.stage.digest && !c.stage.remove,
    "sealed stage",
  );
  verifyStage(volume, state);
  verifyFiles(volume, key, state);
  c.stage.remove = true;
  store.save("ready");
}

export function retireStage(store: RecordStore) {
  const c = store.state.capture;
  if (!c?.stage) return;
  requireProof(c.stage.remove, "stage retirement");
  const path = verifyStage(store.volume, store.state);
  if (path) {
    store.check();
    unlinkSync(path);
    store.cut("stage-unlinked");
  }
  store.volume.syncDirectory(store.volume.directory);
  delete c.stage;
  store.save("stage-retired");
}

export function recoverStaging(store: RecordStore) {
  const { state: s } = store;
  store.check();
  verifyFiles(store.volume, store.key, s);
  verifyStage(store.volume, s);
  const c = s.capture;
  // A put becomes dispatchable only in the transaction that clears
  // writing. No PUT can depend on this reserved but unattached file.
  if (s.writing) {
    s.retiring.push(s.writing);
    delete s.writing;
    store.save("discard-unpublished");
  }
  if (c && !c.manifest && (c.stage || c.chunks.length)) {
    requireProof(!c.binding && !s.suffix.length && c.point, "frozen stage");
    verifyFiles(store.volume, store.key, s);
    verifyStage(store.volume, s);
    if (c.stage) c.stage.remove = true;
    s.retiring.push(...c.chunks);
    c.chunks = [];
    store.save("discard-incomplete");
  } else if (c?.manifest && c.stage && !c.stage.remove) {
    markReady(store);
  }
  retireStage(store);
  store.retire();
}

/** The caller has already raised and pinned this exact snapshot in one turn.
 * No remote I/O is needed, including when an earlier log PUT has stalled. */
export async function protect(
  store: RecordStore,
  reader: DatabaseSync,
  signal: AbortSignal,
  recheck: () => void,
  owner: Ownership,
) {
  const { state: s, key, volume } = store;
  const c = s.capture!;
  const point = c.point!;
  const schema = Number(reader.prepare("PRAGMA schema_version").get()!.schema_version);
  const bytes = point.pages * point.pageSize;
  requireProof(!c.stage && !c.chunks.length && bytes <= maxImage, "capture start");
  c.stage = { id: randomUUID(), remove: false };
  store.save("stage-reserved");
  const path = stagePath(volume, c);
  const stage = owner.stage(path);
  const { file } = stage;
  let failure: unknown;
  try {
    const stat = fstatSync(file, { bigint: true });
    c.stage.identity = String(stat.dev) + ":" + String(stat.ino);
    store.save("stage-created");
    await backup(reader, path, { rate: 128, progress: () => signal.throwIfAborted() });
    signal.throwIfAborted();
    requireProof(fstatSync(file).size === bytes, "backup length");
    // SQLite backup changes the destination schema cookie.
    const cookie = Buffer.alloc(4);
    cookie.writeUInt32BE(schema >>> 0);
    requireProof(writeSync(file, cookie, 0, 4, 40) === 4, "schema cookie");
    fsyncSync(file);
    volume.syncDirectory(volume.directory);
    stage.verify((copy) => {
      requireProof(
        copy.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok",
        "backup integrity",
      );
      checkImage(
        { ...marker(copy, s.namespace, s.generation, s.upgrade), fingerprint: point.fingerprint },
        point,
      );
    });
    recheck();
    store.cut("backup");
    const hash = createHash("sha256");
    for (let at = 0; at < bytes; at += partSize) {
      const data = readAt(file, Buffer.allocUnsafeSlow(Math.min(bytes - at, partSize)), at);
      hash.update(data);
      const sealed = await sealObject(key, localName(s, point, c.chunks.length), data);
      signal.throwIfAborted();
      store.put(sealed, (ref) => c.chunks.push(ref), "chunk");
    }
    c.stage.digest = hash.digest("hex");
    const sealed = await sealObject(
      key,
      localName(s, point, "manifest"),
      manifest(s, c, c.stage.digest),
    );
    signal.throwIfAborted();
    store.put(
      sealed,
      (ref) => {
        c.manifest = ref;
      },
      "manifest",
    );
    await verifyCapture(volume, key, s, signal);
    signal.throwIfAborted();
    recheck();
    markReady(store);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    cleanupAfter(failure, stage.close);
  }
  retireStage(store);
}
