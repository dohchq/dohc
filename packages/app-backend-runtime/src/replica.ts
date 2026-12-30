import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  APP_BACKEND_BULK_LIMITS,
  APP_BACKEND_INPUT_BYTES,
  parseAppBackendJson,
} from "@dohc/security-contract/app-backend";
import { parseDatasetRevision, type DatasetRevision } from "@dohc/security-contract/dataset";
import { contractRefusal } from "@dohc/security-contract/dataset-contract";
import {
  JOURNAL_RECORD_BYTES,
  type DatasetCursor,
  type DatasetScope,
  type JournalExportRecord,
} from "./journal.js";
import {
  equalRecoveryCursor,
  parseRecoveryCursor,
  parseRecoveryJournalRecord,
} from "./recovery-record.js";
export {
  equalRecoveryCursor,
  parseRecoveryCursor,
  parseRecoveryJournalRecord,
} from "./recovery-record.js";
import {
  openPersistentAppBackend,
  PersistentRuntimeError,
  type CommittedChangeset,
  type PersistentAppBackend,
  type PersistentRuntimeOptions,
  type PersistentSqlParam,
  type PersistentSqlResult,
} from "./persistent.js";
export {
  createDatasetTraceBuffer,
  DATASET_TRACE_CAPACITY,
  traceFailure,
  traceSuccess,
  type DatasetTraceEntry,
} from "./dataset-trace.js";
export type { PersistentSqlParam, PersistentSqlResult } from "./persistent.js";
import { AppBackendRuntimeError, type JsonValue } from "./protocol.js";
import type { DatasetReplicaCapture, DatasetReplicaPage } from "./replica-host.js";
import {
  createReplayBatch,
  REPLAY_BATCH_BYTES,
  REPLAY_BATCH_EVENTS,
} from "./persistent-protocol.js";
import { createReplicaReadPool } from "./replica-read-pool.js";

type Checkpoint = Extract<JournalExportRecord, { kind: "checkpoint" }>;
export interface DatasetReplicaSource {
  capture(signal?: AbortSignal): Promise<DatasetReplicaCapture>;
  page(input: {
    through: DatasetCursor;
    after: DatasetCursor;
    limit: number;
    signal?: AbortSignal;
  }): Promise<DatasetReplicaPage>;
  blob(input: {
    record: JournalExportRecord;
    offset: number;
    length: number;
    signal?: AbortSignal;
  }): Promise<Uint8Array>;
}
export interface DatasetReplicaState {
  cursor: DatasetCursor;
  checkpoint: Checkpoint;
  savedAtMs: number;
}
interface StoredReplicaJson {
  snapshot: string;
  sha256: string;
  checkpoint: Checkpoint;
  /** The base snapshot file's cursor, kept in `cursor` for downgrade compatibility. */
  cursor: DatasetCursor;
  /** The current committed head cursor after replaying `tail`. Present on all v2 rows. */
  head?: DatasetCursor;
  savedAtMs: number;
}
interface StoredReplica extends DatasetReplicaState {
  snapshot: string;
  sha256: string;
  snapshotCursor: DatasetCursor;
  tailCount: number;
  tailBytes: number;
}
interface SnapshotStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}
interface ReplicaReadWorker {
  active: PersistentAppBackend;
  directory: string;
  snapshot: string;
  sha256: string;
  snapshotCursor: DatasetCursor;
  cursor: DatasetCursor;
  stamp: SnapshotStamp;
  close(): Promise<void>;
}
const readWorkers = createReplicaReadPool<ReplicaReadWorker>();
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex"),
  CHUNK = 1024 * 1024,
  MAX_TAIL_EVENTS = Math.min(64, REPLAY_BATCH_EVENTS),
  MAX_TAIL_BYTES = Math.min(4 * CHUNK, REPLAY_BATCH_BYTES);
const DIGEST_RE = /^[a-f0-9]{64}$/;
const WARM_RETRYABLE_CODES = new Set(["worker_stopped", "worker_closed", "worker_stalled"]);
const sameStamp = (a: SnapshotStamp, b: SnapshotStamp) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;
async function sync(path: string, flags: "r" | "r+") {
  const handle = await open(path, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
const sameScope = (a: DatasetScope, b: DatasetScope) =>
  a.workspaceId === b.workspaceId && a.datasetId === b.datasetId;
const sameEpoch = (a: DatasetCursor, b: DatasetCursor) =>
  sameScope(a, b) &&
  a.hostEpoch === b.hostEpoch &&
  a.approvedRevisionHash === b.approvedRevisionHash;

/** One owner-bound, read-only downloaded copy. Catch-up replays committed bytes, never backend actions. */
export async function createDatasetReplica(options: {
  /** An existing private folder, whose replica.sqlite the caller trusts. */
  directory: string;
  scope: DatasetScope;
  ownerKey: string;
  origin: string;
  assertOwner(): void;
  runtime?: PersistentRuntimeOptions;
  maxCheckpointBytes?: number;
}) {
  options.assertOwner();
  // The host made this folder, and checked what it holds, before asking.
  const root = resolve(options.directory);
  const folder = await lstat(root);
  if (!folder.isDirectory() || folder.isSymbolicLink() || resolve(await realpath(root)) !== root)
    throw Error("Collection copy storage changed.");
  const db = new DatabaseSync(join(root, "replica.sqlite"));
  try {
    db.exec(
      `PRAGMA locking_mode=EXCLUSIVE;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS copy(id INTEGER PRIMARY KEY CHECK(id=1),binding TEXT NOT NULL,state TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS tail(
        revision INTEGER PRIMARY KEY NOT NULL,
        digest TEXT NOT NULL,
        previous_digest TEXT NOT NULL,
        changeset_sha256 TEXT NOT NULL,
        changeset BLOB NOT NULL
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS copy_delete_tail AFTER DELETE ON copy BEGIN
        DELETE FROM tail;
      END;
      BEGIN IMMEDIATE; COMMIT;`,
    );
  } catch (error) {
    db.close();
    throw error;
  }
  const binding = hash(
    JSON.stringify([options.scope, options.ownerKey, new URL(options.origin).origin]),
  );
  const maximum = options.maxCheckpointBytes ?? 128 * CHUNK;
  let closed = false,
    closing = false,
    revoked = false,
    pending: Promise<unknown> = Promise.resolve();
  let closePromise: Promise<void> | undefined;
  const readWorkerKey = Symbol("replica read worker");
  function authorize(signal?: AbortSignal) {
    if (closed || closing || revoked)
      throw Error("This Collection copy is unavailable. Download it again after restoring access.");
    options.assertOwner();
    signal?.throwIfAborted();
  }
  function damaged(): never {
    throw Error("The Collection copy is damaged. Download it again.");
  }
  function read(): StoredReplica | null {
    authorize();
    const row = db.prepare("SELECT binding,state FROM copy WHERE id=1").get();
    if (!row) return null;
    if (row.binding !== binding)
      throw Error("This Collection copy belongs to another owner or server.");
    const value = JSON.parse(String(row.state)) as StoredReplicaJson;
    const snapshotCursor = parseRecoveryCursor(value.cursor),
      checkpoint = parseRecoveryJournalRecord(value.checkpoint),
      cursor = value.head === undefined ? snapshotCursor : parseRecoveryCursor(value.head);
    if (
      checkpoint.kind !== "checkpoint" ||
      !sameScope(snapshotCursor, options.scope) ||
      !sameScope(cursor, options.scope) ||
      !sameEpoch(snapshotCursor, checkpoint.cursor) ||
      !sameEpoch(cursor, checkpoint.cursor) ||
      snapshotCursor.revision < checkpoint.cursor.revision ||
      cursor.revision < snapshotCursor.revision ||
      (cursor.revision === snapshotCursor.revision &&
        !equalRecoveryCursor(cursor, snapshotCursor)) ||
      !/^[a-f0-9-]{36}\.sqlite$/.test(value.snapshot) ||
      !DIGEST_RE.test(value.sha256)
    )
      damaged();
    const stats = db
      .prepare(
        "SELECT count(*) AS n, min(revision) AS lo, max(revision) AS hi, coalesce(sum(length(changeset)),0) AS bytes FROM tail",
      )
      .get() as { n: number; lo: number | null; hi: number | null; bytes: number };
    const expectedTail = cursor.revision - snapshotCursor.revision;
    if (
      stats.n !== expectedTail ||
      expectedTail > MAX_TAIL_EVENTS ||
      stats.bytes > MAX_TAIL_BYTES ||
      (expectedTail > 0 &&
        (stats.lo !== snapshotCursor.revision + 1 || stats.hi !== cursor.revision))
    )
      damaged();
    return {
      snapshot: value.snapshot,
      sha256: value.sha256,
      checkpoint,
      snapshotCursor,
      cursor,
      savedAtMs: value.savedAtMs,
      tailCount: stats.n,
      tailBytes: stats.bytes,
    };
  }
  function readTailEvents(state: StoredReplica): CommittedChangeset[] {
    if (state.tailCount === 0) return [];
    const rows = db
      .prepare(
        "SELECT revision,digest,previous_digest,changeset_sha256,changeset FROM tail ORDER BY revision",
      )
      .all();
    if (rows.length !== state.tailCount) damaged();
    const events: CommittedChangeset[] = [];
    let prevRevision = state.snapshotCursor.revision,
      prevDigest = state.snapshotCursor.digest,
      totalBytes = 0;
    for (const row of rows) {
      const rev = Number(row.revision),
        dig = String(row.digest),
        prev = String(row.previous_digest),
        csSha = String(row.changeset_sha256),
        raw = row.changeset;
      if (
        !Number.isSafeInteger(rev) ||
        rev !== prevRevision + 1 ||
        prev !== prevDigest ||
        !DIGEST_RE.test(dig) ||
        !DIGEST_RE.test(csSha) ||
        !(raw instanceof Uint8Array)
      )
        damaged();
      const changeset = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      totalBytes += changeset.byteLength;
      if (totalBytes > MAX_TAIL_BYTES || hash(changeset) !== csSha) damaged();
      events.push({
        revision: rev,
        digest: dig,
        previousDigest: prev,
        changesetSha256: csSha,
        changeset,
      });
      prevRevision = rev;
      prevDigest = dig;
    }
    if (prevRevision !== state.cursor.revision || prevDigest !== state.cursor.digest) damaged();
    return events;
  }
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = pending.then(run, run);
    pending = result.catch(() => {});
    return result;
  }
  async function statSnapshot(path: string): Promise<SnapshotStamp> {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.size > BigInt(maximum))
      throw Error("Invalid Collection copy file.");
    return {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
    };
  }
  async function digestFileWithStamp(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ sha256: string; stamp: SnapshotStamp }> {
    const before = await statSnapshot(path);
    const digest = createHash("sha256");
    for await (const bytes of createReadStream(path, { highWaterMark: CHUNK })) {
      authorize(signal);
      digest.update(bytes);
    }
    const after = await statSnapshot(path);
    if (!sameStamp(before, after)) throw Error("The Collection copy changed. Download it again.");
    return { sha256: digest.digest("hex"), stamp: after };
  }
  async function verifyBaseUnchanged(
    state: StoredReplica,
    expectedStamp: SnapshotStamp | undefined,
    signal?: AbortSignal,
  ): Promise<SnapshotStamp> {
    const path = join(root, state.snapshot);
    let current: SnapshotStamp;
    try {
      current = await statSnapshot(path);
    } catch {
      authorize(signal);
      throw Error("The Collection copy changed. Download it again.");
    }
    if (expectedStamp && sameStamp(current, expectedStamp)) return current;
    const verified = await digestFileWithStamp(path, signal).catch(() => {
      authorize(signal);
      throw Error("The Collection copy changed. Download it again.");
    });
    if (verified.sha256 !== state.sha256)
      throw Error("The Collection copy changed. Download it again.");
    return verified.stamp;
  }
  async function workerDbWithinLimit(directory: string): Promise<boolean> {
    const main = await stat(join(directory, "app.sqlite"));
    let total = main.size;
    try {
      const wal = await stat(join(directory, "app.sqlite-wal"));
      total += wal.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return total <= maximum;
  }
  function revision(checkpoint: Checkpoint): DatasetRevision {
    const value = parseDatasetRevision(JSON.parse(checkpoint.definitionJson));
    if (
      value.datasetId !== options.scope.datasetId ||
      value.revisionSha256 !== checkpoint.cursor.approvedRevisionHash
    )
      throw Error("The Collection copy's rules do not match its records. Download it again.");
    return value;
  }
  async function worker(
    checkpoint: Checkpoint,
    cursor: DatasetCursor,
    path: string,
    directory: string,
    requireCheckpointCursor = false,
  ) {
    const approved = revision(checkpoint);
    return openPersistentAppBackend(
      {
        directory,
        checkpointPath: path,
        requireCheckpointCursor,
        schemaSql: checkpoint.schemaSql,
        tables: approved.definition.tables.map((table) => table.sqlName),
        scope: cursor,
        cursor,
        databaseBytes: checkpoint.capacityBytes,
      },
      options.runtime,
    );
  }
  async function openWorkerForState(
    state: StoredReplica,
    directory: string,
    signal?: AbortSignal,
  ): Promise<{ active: PersistentAppBackend; stamp: SnapshotStamp }> {
    authorize(signal);
    const verified = await digestFileWithStamp(join(root, state.snapshot), signal).catch(() => {
      authorize(signal);
      throw Error("The Collection copy changed. Download it again.");
    });
    if (verified.sha256 !== state.sha256)
      throw Error("The Collection copy changed. Download it again.");
    const events = readTailEvents(state);
    if (events.length && state.tailBytes > maximum) throw Error("Invalid Collection copy file.");
    const active = await worker(
      state.checkpoint,
      state.snapshotCursor,
      join(root, state.snapshot),
      directory,
      true,
    );
    try {
      if (events.length) {
        const applied = await active.applyBatch(events);
        if (applied.revision !== state.cursor.revision || applied.digest !== state.cursor.digest)
          damaged();
        if (!(await workerDbWithinLimit(directory))) {
          const checkPath = join(directory, "size-check.sqlite");
          try {
            await active.snapshot(checkPath);
            await statSnapshot(checkPath);
          } finally {
            await rm(checkPath, { force: true }).catch(() => {});
          }
        }
      }
      authorize(signal);
      return { active, stamp: verified.stamp };
    } catch (error) {
      await active.close().catch(() => {});
      throw error;
    }
  }
  async function download(
    source: DatasetReplicaSource,
    record: JournalExportRecord,
    directory: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const path = join(directory, `${randomUUID()}.sqlite`),
      file = await open(path, "wx", 0o600),
      digest = createHash("sha256");
    try {
      for (let offset = 0; offset < record.byteLength;) {
        authorize(signal);
        const length = Math.min(CHUNK, record.byteLength - offset);
        const bytes = await source.blob({ record, offset, length, signal });
        authorize(signal);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length)
          throw Error("The Collection download was interrupted. Retry it.");
        digest.update(bytes);
        await file.writeFile(bytes);
        offset += bytes.byteLength;
      }
      if (
        digest.digest("hex") !==
        (record.kind === "checkpoint" ? record.sha256 : record.changesetSha256)
      )
        throw Error("The Collection download changed. Retry it.");
      await file.sync();
      return path;
    } finally {
      await file.close();
    }
  }
  async function persist(
    active: PersistentAppBackend,
    checkpoint: Checkpoint,
    cursor: DatasetCursor,
    signal?: AbortSignal,
  ): Promise<{ state: StoredReplica; stamp: SnapshotStamp }> {
    authorize(signal);
    const snapshot = `${randomUUID()}.sqlite`,
      path = join(root, snapshot);
    let committed = false;
    try {
      await active.snapshot(path);
      const { sha256, stamp } = await digestFileWithStamp(path, signal);
      const value: StoredReplicaJson = {
        snapshot,
        sha256,
        checkpoint,
        cursor,
        head: cursor,
        savedAtMs: Date.now(),
      };
      // The row below makes this file current and cleanup then deletes the previous one,
      // so its bytes and its folder entry must reach the disk first.
      await sync(path, "r+");
      // Windows flushes a folder only through a handle opened for writing; POSIX cannot open one that way.
      // As in SQLite, the folder flush is best effort: network shares and some mounts refuse it.
      await sync(root, process.platform === "win32" ? "r+" : "r").catch((error) => {
        if (!["EISDIR", "EINVAL", "ENOTSUP"].includes(error?.code)) throw error;
      });
      await readWorkers.invalidate(readWorkerKey);
      authorize(signal);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("DELETE FROM tail");
        db.prepare(
          "INSERT INTO copy VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET binding=excluded.binding,state=excluded.state",
        ).run(binding, JSON.stringify(value));
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
      committed = true;
      return { state: read()!, stamp };
    } finally {
      if (!committed) await rm(path, { force: true }).catch(() => {});
    }
  }
  async function appendTail(
    saved: StoredReplica,
    events: readonly CommittedChangeset[],
    headCursor: DatasetCursor,
    stamp: SnapshotStamp,
    signal?: AbortSignal,
  ): Promise<{ state: StoredReplica; stamp: SnapshotStamp }> {
    const verifiedStamp = await verifyBaseUnchanged(saved, stamp, signal);
    authorize(signal);
    const value: StoredReplicaJson = {
      snapshot: saved.snapshot,
      sha256: saved.sha256,
      checkpoint: saved.checkpoint,
      cursor: saved.snapshotCursor,
      head: headCursor,
      savedAtMs: Date.now(),
    };
    const insert = db.prepare(
      "INSERT INTO tail(revision,digest,previous_digest,changeset_sha256,changeset) VALUES(?,?,?,?,?)",
    );
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const event of events) {
        insert.run(
          event.revision,
          event.digest,
          event.previousDigest,
          event.changesetSha256,
          event.changeset,
        );
      }
      db.prepare(
        "INSERT INTO copy VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET binding=excluded.binding,state=excluded.state",
      ).run(binding, JSON.stringify(value));
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    return { state: read()!, stamp: verifiedStamp };
  }
  async function cleanup() {
    const kept = read()?.snapshot;
    for (const name of await readdir(root))
      if (/^[a-f0-9-]{36}\.sqlite$/.test(name) && name !== kept)
        await rm(join(root, name), { force: true });
  }
  async function erase() {
    let firstError: unknown;
    try {
      db.exec("BEGIN IMMEDIATE; DELETE FROM copy; DELETE FROM tail; COMMIT;");
      db.exec("VACUUM;");
      const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all()[0];
      if (
        checkpoint &&
        (checkpoint.busy !== 0 || checkpoint.log !== 0 || checkpoint.checkpointed !== 0)
      )
        throw Error("Could not finish clearing this Collection copy.");
    } catch (error) {
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } catch {
        /* Preserve the first erase error and still remove snapshot files below. */
      }
      firstError = error;
    }
    try {
      for (const name of await readdir(root))
        if (/^[a-f0-9-]{36}\.sqlite$/.test(name)) await rm(join(root, name), { force: true });
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) throw firstError;
  }
  try {
    // Scrub orphaned tail rows and unzeroed deleted-cell bytes left by a downgraded build that
    // deleted `copy` or rewrote `copy` without `head`.
    const initialRow = db.prepare("SELECT binding,state FROM copy WHERE id=1").get();
    if (!initialRow) {
      db.exec("BEGIN IMMEDIATE; DELETE FROM tail; COMMIT;");
      db.exec("VACUUM;");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } else if (initialRow.binding === binding) {
      const parsed = JSON.parse(String(initialRow.state)) as Partial<StoredReplicaJson>;
      if (parsed.head === undefined) {
        db.exec("BEGIN IMMEDIATE; DELETE FROM tail; COMMIT;");
        db.exec("VACUUM;");
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }
    }
    read();
    for (const name of await readdir(root))
      if (/^(work|worker|read)-[A-Za-z0-9]{6}$/.test(name)) {
        const path = join(root, name),
          info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink() || resolve(await realpath(path)) !== path)
          throw Error("Collection copy storage changed.");
        await rm(path, { recursive: true, force: true });
      }
    await cleanup();
  } catch (error) {
    db.close();
    throw error;
  }
  async function withReadWorker<T>(
    state: StoredReplica,
    signal: AbortSignal | undefined,
    run: (active: PersistentAppBackend) => Promise<T>,
  ): Promise<T> {
    const lease = await readWorkers.acquire(readWorkerKey, async () => {
      authorize(signal);
      const directory = await mkdtemp(join(root, "read-"));
      let opened: { active: PersistentAppBackend; stamp: SnapshotStamp };
      try {
        opened = await openWorkerForState(state, directory, signal);
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
      }
      return {
        active: opened.active,
        directory,
        snapshot: state.snapshot,
        sha256: state.sha256,
        snapshotCursor: state.snapshotCursor,
        cursor: state.cursor,
        stamp: opened.stamp,
        async close() {
          await opened.active.close();
          await rm(directory, { recursive: true, force: true });
        },
      };
    });
    let failed = false;
    try {
      authorize(signal);
      if (
        lease.value.snapshot !== state.snapshot ||
        lease.value.sha256 !== state.sha256 ||
        !equalRecoveryCursor(lease.value.snapshotCursor, state.snapshotCursor) ||
        !equalRecoveryCursor(lease.value.cursor, state.cursor)
      )
        throw Error("The Collection copy changed. Download it again.");
      lease.value.stamp = await verifyBaseUnchanged(state, lease.value.stamp, signal);
      const result = await run(lease.value.active);
      authorize(signal);
      return result;
    } catch (error) {
      if (
        !(
          error instanceof PersistentRuntimeError &&
          (error.code === "invalid_input" || error.code === "not_authorized")
        )
      )
        failed = true;
      throw error;
    } finally {
      lease.release();
      if (failed) await readWorkers.invalidate(readWorkerKey);
    }
  }
  return {
    state(): DatasetReplicaState | null {
      const value = read();
      return value
        ? { cursor: value.cursor, checkpoint: value.checkpoint, savedAtMs: value.savedAtMs }
        : null;
    },
    catchUp(source: DatasetReplicaSource, signal?: AbortSignal) {
      return enqueue(async () => {
        authorize(signal);
        const capture = await source.capture(signal);
        authorize(signal);
        const through = parseRecoveryCursor(capture.head),
          initial = parseRecoveryJournalRecord(capture.checkpoint);
        if (
          !sameScope(through, options.scope) ||
          initial.kind !== "checkpoint" ||
          !sameEpoch(initial.cursor, through) ||
          initial.cursor.revision > through.revision ||
          (initial.cursor.revision === through.revision &&
            !equalRecoveryCursor(initial.cursor, through)) ||
          initial.byteLength > maximum
        )
          throw Error("The server sent records for another Collection copy. Download it again.");
        const runCatchUp = async (allowWarm: boolean): Promise<DatasetReplicaState> => {
          let saved = read();
          if (saved && saved.cursor.revision > through.revision)
            throw Error("The sharing server is behind this Collection copy.");
          if (saved && equalRecoveryCursor(saved.cursor, through))
            return {
              cursor: saved.cursor,
              checkpoint: saved.checkpoint,
              savedAtMs: saved.savedAtMs,
            };
          const scratch = await mkdtemp(join(root, "work-"));
          let active: PersistentAppBackend | undefined,
            activeDirectory: string | undefined,
            activeStamp: SnapshotStamp | undefined,
            checkpoint = saved?.checkpoint ?? initial,
            cursor = saved?.cursor ?? initial.cursor,
            usedWarm = false,
            advanced = false;
          try {
            if (saved) {
              const warm = allowWarm ? await readWorkers.take(readWorkerKey) : undefined;
              if (warm) {
                const matches =
                  warm.snapshot === saved.snapshot &&
                  warm.sha256 === saved.sha256 &&
                  equalRecoveryCursor(warm.snapshotCursor, saved.snapshotCursor) &&
                  equalRecoveryCursor(warm.cursor, saved.cursor);
                if (matches) {
                  try {
                    activeStamp = await verifyBaseUnchanged(saved, warm.stamp, signal);
                    active = warm.active;
                    activeDirectory = warm.directory;
                    usedWarm = true;
                  } catch (error) {
                    await warm.close().catch(() => {});
                    throw error;
                  }
                } else {
                  await warm.close().catch(() => {});
                }
              }
              if (!active) {
                activeDirectory = await mkdtemp(join(root, "worker-"));
                const opened = await openWorkerForState(saved, activeDirectory, signal);
                active = opened.active;
                activeStamp = opened.stamp;
              }
            } else {
              checkpoint = initial;
              cursor = initial.cursor;
              const path = await download(source, checkpoint, scratch, signal);
              activeDirectory = await mkdtemp(join(root, "worker-"));
              active = await worker(checkpoint, cursor, path, activeDirectory, false);
              await rm(path, { force: true });
              const persisted = await persist(active, checkpoint, cursor, signal);
              saved = persisted.state;
              activeStamp = persisted.stamp;
              advanced = true;
              await cleanup();
            }
            let sawCheckpoint = false,
              bufferingTail = false,
              pageTail: CommittedChangeset[] = [],
              pageTailBytes = 0;
            const replay = (worker: PersistentAppBackend) =>
              createReplayBatch(
                worker,
                () => authorize(signal),
                async (record) => {
                  const bytes = new Uint8Array(record.byteLength);
                  let offset = 0;
                  while (offset < bytes.length) {
                    authorize(signal);
                    const length = Math.min(CHUNK, bytes.length - offset),
                      chunk = await source.blob({ record, offset, length, signal });
                    authorize(signal);
                    if (!(chunk instanceof Uint8Array) || chunk.length !== length)
                      throw Error("The Collection download was interrupted. Retry it.");
                    bytes.set(chunk, offset);
                    offset += length;
                  }
                  if (hash(bytes) !== record.changesetSha256)
                    throw Error("The Collection history changed. Retry it.");
                  if (bufferingTail && saved) {
                    const nextCount = saved.tailCount + pageTail.length + 1;
                    const nextBytes = saved.tailBytes + pageTailBytes + bytes.byteLength;
                    if (nextCount <= MAX_TAIL_EVENTS && nextBytes <= MAX_TAIL_BYTES) {
                      pageTail.push({
                        revision: record.cursor.revision,
                        digest: record.cursor.digest,
                        previousDigest: record.previousDigest,
                        changesetSha256: record.changesetSha256,
                        changeset: bytes,
                      });
                      pageTailBytes += bytes.byteLength;
                    } else {
                      bufferingTail = false;
                      pageTail = [];
                    }
                  }
                  return bytes;
                },
              );
            let batch = replay(active);
            while (!equalRecoveryCursor(cursor, through)) {
              const page = await source.page({ through, after: cursor, limit: 32, signal });
              authorize(signal);
              if (
                !equalRecoveryCursor(parseRecoveryCursor(page.through), through) ||
                !equalRecoveryCursor(parseRecoveryCursor(page.after), cursor) ||
                !Array.isArray(page.records) ||
                !page.records.length ||
                page.records.length > 64 ||
                Buffer.byteLength(JSON.stringify(page.records)) >
                  (page.records.length === 1 ? JOURNAL_RECORD_BYTES : CHUNK) +
                    page.records.length +
                    1
              )
                throw Error("The Collection history has a gap. Download it again.");
              sawCheckpoint = false;
              bufferingTail = Boolean(saved && activeStamp);
              pageTail = [];
              pageTailBytes = 0;
              for (const raw of page.records) {
                const record = parseRecoveryJournalRecord(raw);
                if (
                  !sameScope(record.cursor, options.scope) ||
                  record.cursor.revision !== cursor.revision + 1 ||
                  record.cursor.revision > through.revision
                )
                  throw Error("The Collection history is out of order.");
                if (record.kind === "checkpoint") {
                  if (
                    !record.previous ||
                    !equalRecoveryCursor(record.previous, cursor) ||
                    record.byteLength > maximum
                  )
                    throw Error(
                      "The server's records do not continue this Collection copy. Download it again.",
                    );
                  sawCheckpoint = true;
                  bufferingTail = false;
                  pageTail = [];
                  await batch.flush();
                  const path = await download(source, record, scratch, signal),
                    directory = await mkdtemp(join(root, "worker-"));
                  let next: PersistentAppBackend;
                  try {
                    next = await worker(record, record.cursor, path, directory, false);
                  } catch (error) {
                    await rm(directory, { recursive: true, force: true });
                    throw error;
                  }
                  // The new worker is the active one before anything else can fail, so the finally closes it.
                  const previous = active,
                    previousDirectory = activeDirectory;
                  active = next;
                  batch = replay(active);
                  activeDirectory = directory;
                  checkpoint = record;
                  await previous.close();
                  if (previousDirectory)
                    await rm(previousDirectory, { recursive: true, force: true });
                  await rm(path, { force: true });
                } else {
                  if (!sameEpoch(record.cursor, cursor) || record.previousDigest !== cursor.digest)
                    throw Error("The Collection moved to another host. Download it again.");
                  await batch.add(record);
                }
                cursor = record.cursor;
              }
              if (cursor.revision === through.revision && !equalRecoveryCursor(cursor, through))
                throw Error("The Collection history has a gap. Download it again.");
              await batch.flush();
              const canAppendTail =
                !sawCheckpoint &&
                bufferingTail &&
                pageTail.length > 0 &&
                saved !== null &&
                activeStamp !== undefined &&
                activeDirectory !== undefined &&
                Number(activeStamp.size) + saved.tailBytes + pageTailBytes <= maximum &&
                (await workerDbWithinLimit(activeDirectory));
              if (canAppendTail) {
                const appended = await appendTail(saved!, pageTail, cursor, activeStamp!, signal);
                saved = appended.state;
                activeStamp = appended.stamp;
              } else {
                const persisted = await persist(active, checkpoint, cursor, signal);
                saved = persisted.state;
                activeStamp = persisted.stamp;
                await cleanup();
              }
              advanced = true;
            }
            await cleanup();
            const result: DatasetReplicaState = {
              cursor: saved!.cursor,
              checkpoint: saved!.checkpoint,
              savedAtMs: saved!.savedAtMs,
            };
            authorize(signal);
            if (
              active &&
              activeDirectory &&
              activeStamp &&
              saved &&
              !closed &&
              !closing &&
              !revoked &&
              equalRecoveryCursor(cursor, saved.cursor)
            ) {
              const handoff = active,
                handoffDirectory = activeDirectory,
                handoffStamp = activeStamp,
                handoffSaved = saved;
              const closeHandoff = async () => {
                await handoff.close();
                await rm(handoffDirectory, { recursive: true, force: true });
              };
              active = undefined;
              activeDirectory = undefined;
              // The updated state is already durable; caching the warm worker is best effort.
              try {
                await readWorkers.put(readWorkerKey, {
                  active: handoff,
                  directory: handoffDirectory,
                  snapshot: handoffSaved.snapshot,
                  sha256: handoffSaved.sha256,
                  snapshotCursor: handoffSaved.snapshotCursor,
                  cursor: handoffSaved.cursor,
                  stamp: handoffStamp,
                  close: closeHandoff,
                });
              } catch {
                await closeHandoff().catch(() => {});
              }
              try {
                authorize(signal);
              } catch (error) {
                await readWorkers.invalidate(readWorkerKey).catch(() => {});
                throw error;
              }
            }
            return result;
          } catch (error) {
            const retryCold =
              usedWarm &&
              !advanced &&
              !closed &&
              !closing &&
              !revoked &&
              !signal?.aborted &&
              error instanceof PersistentRuntimeError &&
              WARM_RETRYABLE_CODES.has(error.code);
            if (!retryCold) throw error;
            await active?.close().catch(() => {});
            active = undefined;
            if (activeDirectory) {
              await rm(activeDirectory, { recursive: true, force: true }).catch(() => {});
              activeDirectory = undefined;
            }
            await rm(scratch, { recursive: true, force: true }).catch(() => {});
            return runCatchUp(false);
          } finally {
            await active?.close().catch(() => {});
            await rm(scratch, { recursive: true, force: true }).catch(() => {});
            if (activeDirectory)
              await rm(activeDirectory, { recursive: true, force: true }).catch(() => {});
          }
        };
        return runCatchUp(true);
      });
    },
    read(input: {
      operationId: string;
      includeSnapshot?: boolean;
      revision: number;
      revisionSha256: string;
      input: JsonValue;
      ownerUserId?: string;
      signal?: AbortSignal;
    }) {
      return enqueue(async () => {
        authorize(input.signal);
        const state = read();
        if (!state) throw Error("Download this Collection before opening it offline.");
        const approved = revision(state.checkpoint),
          operation = approved.definition.operations.find(
            (item) => item.operationId === input.operationId,
          );
        if (
          approved.revision !== input.revision ||
          approved.revisionSha256 !== input.revisionSha256 ||
          !operation?.readOnly ||
          (operation.profile === "bulk" && operation.access !== "owner")
        )
          throw Error("This Collection copy is read-only. Reconnect to make changes.");
        const parsedInput = parseAppBackendJson(
          input.input,
          operation.profile === "bulk"
            ? APP_BACKEND_BULK_LIMITS.inputBytes
            : APP_BACKEND_INPUT_BYTES,
          operation.profile,
        );
        // Checked beside the revision it runs under, which an update may have just replaced.
        const refuse = (side: "input" | "output", value: JsonValue) => {
          const refusal = contractRefusal(operation, side, value, "owner");
          if (refusal) throw new AppBackendRuntimeError(refusal);
        };
        refuse("input", parsedInput);
        return withReadWorker(state, input.signal, async (active) => {
          const value = await active.prepare({
            expected: state.cursor,
            source: state.checkpoint.source,
            operation: operation.name,
            profile: operation.profile,
            caller: input.ownerUserId
              ? { kind: "owner", userId: input.ownerUserId }
              : { kind: "owner" },
            input: parsedInput,
            nowMs: Date.now(),
            requestId: randomUUID(),
            readOnly: true,
          });
          refuse("output", value.result);
          return {
            ...(operation.profile === "bulk" ? { profile: operation.profile } : {}),
            result: value.result,
            revision: state.cursor.revision,
            ...(input.includeSnapshot ? { snapshotDigest: state.cursor.digest } : {}),
            replayed: false as const,
            offline: true as const,
            savedAtMs: state.savedAtMs,
            ...(value.metrics ? { metrics: value.metrics } : {}),
          };
        });
      });
    },
    querySql(input: {
      sql: string;
      params?: PersistentSqlParam[];
      explain?: boolean;
      limit?: number;
      signal?: AbortSignal;
    }): Promise<PersistentSqlResult> {
      return enqueue(async () => {
        authorize(input.signal);
        const state = read();
        if (!state) throw Error("Download this Collection before inspecting it offline.");
        return withReadWorker(state, input.signal, (active) =>
          active.querySql({
            expected: state.cursor,
            sql: input.sql,
            params: input.params,
            explain: input.explain,
            maxRows: input.limit,
          }),
        );
      });
    },
    snapshot(signal?: AbortSignal): Promise<{
      bytes: Uint8Array;
      checkpoint: Checkpoint;
      cursor: DatasetCursor;
    } | null> {
      return enqueue(async () => {
        authorize(signal);
        const state = read();
        if (!state) return null;
        const verified = await digestFileWithStamp(join(root, state.snapshot), signal).catch(() => {
          authorize(signal);
          throw Error("The Collection copy changed. Download it again.");
        });
        if (verified.sha256 !== state.sha256)
          throw Error("The Collection copy changed. Download it again.");
        // Verify stored tail rows and digest chain before exporting, even when a worker is warm.
        readTailEvents(state);
        // The worker's saved copy includes its private replay cursor. As in recovery
        // export, make a schema-checked copy without that table for the app runtime.
        return withReadWorker(state, signal, async (active) => {
          const path = join(root, `${randomUUID()}.sqlite`);
          try {
            await active.migrateCheckpoint({
              path,
              schemaSql: state.checkpoint.schemaSql,
              tables: revision(state.checkpoint).definition.tables.map((table) => table.sqlName),
              migrationSql: "SELECT 1;",
            });
            authorize(signal);
            const handle = await open(path, "r");
            try {
              const info = await handle.stat();
              if (!info.isFile() || info.size > maximum)
                throw Error("Invalid Collection copy file.");
              const raw = await handle.readFile({ signal });
              return {
                bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
                checkpoint: state.checkpoint,
                cursor: state.cursor,
              };
            } finally {
              await handle.close();
            }
          } finally {
            await rm(path, { force: true });
          }
        });
      });
    },
    async revoke() {
      if (closed) throw Error("This Collection copy is closed.");
      revoked = true;
      if (closing) {
        await closePromise;
        return;
      }
      return enqueue(async () => {
        let firstError: unknown;
        try {
          await readWorkers.invalidate(readWorkerKey);
        } catch (error) {
          firstError = error;
        }
        try {
          await erase();
        } catch (error) {
          firstError ??= error;
        }
        if (firstError !== undefined) throw firstError;
      });
    },
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = enqueue(async () => {
          let firstError: unknown;
          try {
            await readWorkers.invalidate(readWorkerKey);
          } catch (error) {
            firstError = error;
          }
          if (!closed) {
            if (revoked) {
              try {
                await erase();
              } catch (error) {
                firstError ??= error;
              }
            }
            closed = true;
            db.close();
          }
          if (firstError !== undefined) throw firstError;
        });
      }
      return closePromise;
    },
  };
}
export type DatasetReplica = Awaited<ReturnType<typeof createDatasetReplica>>;
