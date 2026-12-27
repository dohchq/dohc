import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { RelayFingerprint } from "../../secondCopyFingerprint";
import type { SqliteDb } from "../../storage/types";
import { RelayWriteOwner } from "../../storage/writeOwner";
import { Ownership, flushWal, withWal } from "./ownership";
import {
  checkpoint,
  type Cut,
  type Image,
  type Intent,
  maxImage,
  maxObject,
  MiB,
  type PrivateVolume,
  readRecord,
  RecordStore,
  requireProof,
  reserve,
  type State,
  verifyFiles,
} from "./record";
import { checkImage, coldImage, marker, transition, readAt } from "./wal";
import type { Pressure } from "./pressure";
import { checkLayout, mainSchema, sideSchema } from "./schema";
import { verifyStage } from "./capture";

export interface Pair {
  main: string;
  side: string;
  lock: string;
  namespace: string;
  generation: number;
  upgrade: string;
  key: Buffer;
  volume: PrivateVolume;
  cut: Cut;
}

function budget(pair: Pair, image: number, growth = 0) {
  // Disposable layout only. No concurrent snapshots or additional data writers.
  // WAL + cold growth, corrected stage, sealed chunks, one part and a log,
  // directory/allocation slack, side transaction, checkpoint and recovery room.
  const size = image + growth;
  requireProof(size <= maxImage, "image budget");
  reserve(pair.volume, pair.side, 4 * size + growth + maxObject + 48 * MiB, 16 * MiB);
}

function version(db: DatabaseSync) {
  return db.prepare("PRAGMA data_version").get()!.data_version;
}
function walLength(main: string) {
  const stat = lstatSync(main + "-wal", { throwIfNoEntry: false });
  requireProof(!stat || (stat.isFile() && stat.nlink === 1), "WAL file");
  return stat?.size ?? 0;
}

function replay(path: string, fp: RelayFingerprint, pageSize: number, limit: number) {
  return withWal(path, false, (fd) => transition(fd, fp, pageSize, limit));
}

function successor(before: Image, after: Image) {
  requireProof(
    after.stamp === before.stamp + 1 &&
      after.previous === before.nonce &&
      after.nonce !== before.nonce &&
      before.pageSize === after.pageSize,
    "numbered transition",
  );
}

function classify(s: State, after: Image, hash: string, protect: boolean) {
  const { kind, before, next } = s.intent!;
  checkImage(before, s.source);
  successor(before, after);
  requireProof(next.stamp === after.stamp && next.nonce === after.nonce, "authorized successor");
  if (kind === "raise") {
    requireProof(s.capture && !s.capture.manifest && !s.suffix.length, "private raise");
    checkImage(s.capture.point ?? s.capture.origin, before);
    s.capture.raisedFrom = before;
    s.capture.point = after;
  } else if (s.capture) {
    requireProof(kind === "safety" && s.capture.manifest && s.suffix.length < 128, "safety suffix");
    s.suffix.push(after);
  } else if (protect) {
    s.capture = { origin: after, chunks: [] };
  }
  s.wal = hash;
  s.source = after;
  delete s.intent;
}

function chain(s: State) {
  const c = s.capture;
  if (!c) {
    requireProof(s.suffix.length === 0, "empty suffix");
    return;
  }
  let previous = c.origin;
  if (c.point) {
    requireProof(c.raisedFrom && c.raisedFrom.stamp >= c.origin.stamp, "capture predecessor");
    previous = c.raisedFrom;
    successor(previous, c.point);
    previous = c.point;
  }
  requireProof(s.suffix.length <= 128 && (!s.suffix.length || c.manifest), "suffix length");
  for (const item of s.suffix) {
    successor(previous, item);
    previous = item;
  }
  checkImage(previous, s.source);
}

/** Only the dedicated lock has a transaction over discovery. The guard's
 * connection stays open to observe outside commits continuously. */
export class Inspection {
  readonly guard: DatabaseSync;
  readonly #side: DatabaseSync;
  readonly file: number;
  readonly #sideFile: number;
  readonly #version;
  readonly #sideVersion;
  readonly #original: string;
  readonly state: State;

  constructor(
    readonly owner: Ownership,
    readonly pair: Pair,
  ) {
    const { main, side, key, namespace, generation, upgrade } = pair;
    this.file = owner.raw(main);
    this.#sideFile = owner.raw(side);
    this.guard = owner.data("guard", main);
    this.#side = owner.data("inspection", side);
    this.#version = version(this.guard);
    this.#sideVersion = version(this.#side);
    checkLayout(this.guard, mainSchema);
    checkLayout(this.#side, sideSchema);
    this.state = readRecord(this.#side, key);
    requireProof(
      this.state.namespace === namespace &&
        this.state.generation === generation &&
        this.state.upgrade === upgrade,
      "deployment pair",
    );
    this.#original = JSON.stringify(this.state);
    this.prove();
    pair.cut("inspected");
  }

  prove() {
    const {
      pair: { main, key, volume, namespace, generation, upgrade },
      guard,
    } = this;
    this.owner.check();
    const s = readRecord(this.#side, key);
    requireProof(this.#original === JSON.stringify(s), "unchanged continuity");
    verifyFiles(volume, key, s);
    verifyStage(volume, s);
    chain(s);
    budget(this.pair, s.source.pageSize * s.source.pages);
    guard.exec("BEGIN");
    try {
      const base = s.source;
      const observed = marker(guard, namespace, generation, upgrade);
      requireProof(observed.pageSize === base.pageSize, "unchanged page size");
      const fp = coldImage(this.file, key, base.pageSize);
      if (walLength(main)) {
        if (s.intent) requireProof(fp.value === base.fingerprint, "original preimage");
        const result = replay(main, fp, base.pageSize, 0);
        requireProof(result.pages === observed.pages, "visible WAL length");
        if (s.intent) classify(s, { ...observed, fingerprint: fp.value }, result.hash, true);
        else requireProof(result.hash === s.wal, "recognized WAL");
      } else {
        // No reconstructed COMMIT or guessed rollback from a missing interval.
        requireProof(!s.intent, "unresolved intent");
      }
      checkImage({ ...observed, fingerprint: fp.value }, s.source);
      chain(s);
      return s;
    } finally {
      guard.exec("ROLLBACK");
    }
  }

  #standing() {
    this.owner.check();
    requireProof(
      this.#version === version(this.guard) && this.#sideVersion === version(this.#side),
      "uninterrupted inspection",
    );
  }

  open(pressure: Pressure, authority: () => void) {
    const { owner, pair, guard, file } = this;
    const { key, main, side, volume, cut } = pair;
    const before = this.prove();
    this.#standing();
    flushWal(main);
    owner.flush(main, file);
    volume.syncDirectory(dirname(main));
    cut("main-durable");
    flushWal(side);
    owner.flush(side, this.#sideFile);
    volume.syncDirectory(dirname(side));
    volume.syncDirectory(volume.directory);
    const s = this.prove();
    requireProof(JSON.stringify(before) === JSON.stringify(s), "stable recovery");
    this.#standing();
    authority();
    pressure.stopped.throwIfAborted();
    const writable = owner.data("side", side, true);
    const sideVersion = version(writable);
    const store = new RecordStore(writable, s, key, volume, cut, () => {
      owner.check();
      authority();
      pressure.stopped.throwIfAborted();
      requireProof(version(writable) === sideVersion, "exclusive continuity");
      budget(pair, s.source.pageSize * s.source.pages);
    });
    this.#standing();
    store.save("recovered");
    store.check();
    verifyFiles(volume, key, s);
    verifyStage(volume, s);
    requireProof(version(guard) === this.#version, "handoff version");
    const writer = owner.data("main", main, true);
    requireProof(
      writer.prepare("PRAGMA wal_autocheckpoint=0").get()?.wal_autocheckpoint === 0,
      "held WAL",
    );
    return new Source(pair, store, writer, guard, file, pressure);
  }
}

/** Sole synchronous owner for the test pair. One verified, fresh WAL per write.
 * The pressure callback runs inside confirmation. Nothing else can enter between
 * classification, an oversized obligation, the private raise and the read mark. */
export class Source {
  readonly #owner: RelayWriteOwner;
  readonly #fp: RelayFingerprint;
  readonly #version;
  #kind: Intent["kind"] = "ordinary";

  constructor(
    readonly pair: Pair,
    readonly store: RecordStore,
    readonly writer: DatabaseSync,
    readonly guard: DatabaseSync,
    readonly file: number,
    readonly pressure: Pressure,
  ) {
    const { source } = store.state;
    this.#version = version(writer);
    this.#fp = this.#checkpoint();
    const db: SqliteDb = {
      exec: (sql) => {
        if (sql === "COMMIT") this.#prepare();
        writer.exec(sql);
        if (sql === "BEGIN IMMEDIATE") this.check();
      },
      prepare: (sql) => writer.prepare(sql) as unknown as ReturnType<SqliteDb["prepare"]>,
      close: () => {
        throw new Error("Only the deployment owner can close storage.");
      },
    };
    this.#owner = new RelayWriteOwner(
      db,
      {
        close: () => {},
        confirm: () => this.#confirm(),
        unnumbered: () => {
          throw new Error("Expected a numbered fixture mutation.");
        },
      },
      source.stamp,
      source.nonce,
    );
  }

  #read(db: DatabaseSync) {
    const { namespace, generation, upgrade } = this.pair;
    return marker(db, namespace, generation, upgrade);
  }
  #clear() {
    requireProof(
      !walLength(this.pair.main) &&
        version(this.writer) === this.#version &&
        !walLength(this.pair.main),
      "empty WAL and writer version",
    );
  }
  check() {
    this.store.check();
    this.#clear();
    const expected = this.store.state.source;
    checkImage({ ...this.#read(this.writer), fingerprint: this.#fp.value }, expected);
    this.#clear();
  }
  #checkpoint() {
    const { source } = this.store.state;
    this.store.check();
    checkpoint(this.writer);
    this.store.cut("checkpoint");
    this.#clear();
    const fp = coldImage(this.file, this.pair.key, source.pageSize);
    checkImage({ ...this.#read(this.writer), fingerprint: fp.value }, source);
    this.#clear();
    return fp;
  }
  #prepare() {
    const s = this.store.state;
    const { stamp, nonce, previous } = this.#read(this.writer);
    requireProof(
      !s.intent && stamp === s.source.stamp + 1 && previous === s.source.nonce,
      "prepared marker",
    );
    s.intent = { kind: this.#kind, next: { stamp, nonce }, before: s.source };
    this.store.save("intent");
  }
  #confirm() {
    const { store, pair, pressure } = this;
    store.cut("committed");
    const s = store.state;
    const before = s.source;
    const size = walLength(pair.main);
    const result = replay(pair.main, this.#fp, before.pageSize, pressure.limits.addition);
    const after = { ...this.#read(this.writer), fingerprint: this.#fp.value };
    requireProof(
      after.pages === result.pages &&
        version(this.writer) === this.#version &&
        walLength(pair.main) === size,
      "commit boundary",
    );
    flushWal(pair.main);
    pair.volume.syncDirectory(dirname(pair.main));
    store.cut("wal-durable");
    const safety = this.#kind === "safety";
    const oversized = !result.commit;
    classify(s, after, result.hash, oversized && !safety);
    if (this.#kind !== "raise") {
      if (result.commit) pressure.add({ ...after, commits: [result.commit] }, safety);
      else pressure.oversized(safety);
    }
    store.save("classified");
    this.guard.exec("ROLLBACK");
    this.#checkpoint();
  }

  #write(kind: Intent["kind"], data?: Buffer) {
    this.check();
    const { source } = this.store.state;
    budget(this.pair, source.pages * source.pageSize, Math.ceil((data?.length ?? 0) * 1.1) + MiB);
    this.#kind = kind;
    this.guard.exec("BEGIN");
    checkImage({ ...this.#read(this.guard), fingerprint: this.#fp.value }, source);
    if (kind === "raise") this.#owner.raise();
    else
      this.#owner.write(() =>
        this.writer.prepare("INSERT INTO payload(value) VALUES(?)").run(data!),
      );
    this.check();
  }
  append(data: Buffer, safety: boolean) {
    this.#write(safety ? "safety" : "ordinary", data);
  }

  /** Increasing rowid INSERT into an unindexed two-column table plus
   * the singleton update. Prove a no-split insert on the cold rightmost
   * leaf without counting fragmented space. */
  safetyBound(length: number) {
    this.check();
    const { pageSize, pages } = this.store.state.source;
    const root = this.writer
      .prepare("SELECT rootpage FROM sqlite_schema WHERE name='payload'")
      .get();
    let page = Number(root?.rootpage);
    const header = Buffer.alloc(12);
    for (let depth = 0; depth < pages; depth++) {
      requireProof(page > 1 && page <= pages, "payload page");
      readAt(this.file, header, (page - 1) * pageSize);
      if (header[0] === 5) {
        page = header.readUInt32BE(8);
        continue;
      }
      requireProof(header[0] === 13, "payload leaf");
      const free = (header.readUInt16BE(5) || 65536) - (8 + 2 * header.readUInt16BE(3));
      // Header length, NULL id and blob serial type <= 7 bytes. Allow
      // two 9-byte varints and a 2-byte cell pointer as well.
      if (length + 7 <= pageSize - 35 && length + 27 <= free) return 2 * pageSize;
      // Otherwise cover every old page, up to two more per split
      // level, root growth and the whole record in overflow pages.
      return (pages + 2 * (depth + 1) + 1 + Math.ceil((length + 7) / (pageSize - 4))) * pageSize;
    }
    throw new Error("Cannot verify payload depth.");
  }
  pin() {
    const s = this.store.state;
    if (!s.capture) {
      s.capture = { origin: s.source, chunks: [] };
      this.store.save("origin");
    }
    requireProof(
      !s.capture.stage && !s.capture.manifest && !s.capture.chunks.length,
      "available capture slot",
    );
    this.#write("raise");
    this.guard.exec("BEGIN");
    checkImage({ ...this.#read(this.guard), fingerprint: this.#fp.value }, s.capture.point!);
    this.check();
    this.store.cut("pinned");
  }
  verifyPin() {
    this.check();
    requireProof(this.guard.isTransaction, "held capture");
    flushWal(this.pair.main);
    this.pair.volume.syncDirectory(dirname(this.pair.main));
    this.check();
  }
  unpin() {
    this.verifyPin();
    this.guard.exec("ROLLBACK");
  }
}
