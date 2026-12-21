import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  APP_BACKEND_BULK_LIMITS,
  APP_BACKEND_INPUT_BYTES,
  parseAppBackendJson,
} from "@dohc/security-contract/app-backend";
import { parseDatasetRevision, type DatasetRevision } from "@dohc/security-contract/dataset";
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
import type { JsonValue } from "./protocol.js";
import type { DatasetReplicaCapture, DatasetReplicaPage } from "./replica-host.js";
import { createReplayBatch } from "./persistent-protocol.js";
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
interface StoredReplica extends DatasetReplicaState {
  snapshot: string;
  sha256: string;
}
interface ReplicaReadWorker {
  active: PersistentAppBackend;
  snapshot: string;
  sha256: string;
  cursor: DatasetCursor;
  close(): Promise<void>;
}
const readWorkers = createReplicaReadPool<ReplicaReadWorker>();
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex"),
  CHUNK = 1024 * 1024;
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
      "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS copy(id INTEGER PRIMARY KEY CHECK(id=1),binding TEXT NOT NULL,state TEXT NOT NULL) STRICT; BEGIN IMMEDIATE; COMMIT;",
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
  function read(): StoredReplica | null {
    authorize();
    const row = db.prepare("SELECT binding,state FROM copy WHERE id=1").get();
    if (!row) return null;
    if (row.binding !== binding)
      throw Error("This Collection copy belongs to another owner or server.");
    const value = JSON.parse(String(row.state)) as StoredReplica;
    const cursor = parseRecoveryCursor(value.cursor),
      checkpoint = parseRecoveryJournalRecord(value.checkpoint);
    if (
      checkpoint.kind !== "checkpoint" ||
      !sameScope(cursor, options.scope) ||
      !sameEpoch(cursor, checkpoint.cursor) ||
      cursor.revision < checkpoint.cursor.revision ||
      !/^[a-f0-9-]{36}\.sqlite$/.test(value.snapshot) ||
      !/^[a-f0-9]{64}$/.test(value.sha256)
    )
      throw Error("The Collection copy is damaged. Download it again.");
    return { ...value, cursor, checkpoint };
  }
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = pending.then(run, run);
    pending = result.catch(() => {});
    return result;
  }
  async function digestFile(path: string, signal?: AbortSignal) {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maximum)
      throw Error("Invalid Collection copy file.");
    const digest = createHash("sha256");
    for await (const bytes of createReadStream(path, { highWaterMark: CHUNK })) {
      authorize(signal);
      digest.update(bytes);
    }
    return digest.digest("hex");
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
  ) {
    const approved = revision(checkpoint);
    return openPersistentAppBackend(
      {
        directory,
        checkpointPath: path,
        schemaSql: checkpoint.schemaSql,
        tables: approved.definition.tables.map((table) => table.sqlName),
        scope: cursor,
        cursor,
        databaseBytes: checkpoint.capacityBytes,
      },
      options.runtime,
    );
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
  ): Promise<StoredReplica> {
    authorize(signal);
    const snapshot = `${randomUUID()}.sqlite`,
      path = join(root, snapshot);
    await active.snapshot(path);
    const sha256 = await digestFile(path, signal),
      value = { snapshot, sha256, checkpoint, cursor, savedAtMs: Date.now() };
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
    db.prepare(
      "INSERT INTO copy VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET binding=excluded.binding,state=excluded.state",
    ).run(binding, JSON.stringify(value));
    return value;
  }
  async function cleanup() {
    const kept = read()?.snapshot;
    for (const name of await readdir(root))
      if (/^[a-f0-9-]{36}\.sqlite$/.test(name) && name !== kept)
        await rm(join(root, name), { force: true });
  }
  async function erase() {
    db.prepare("DELETE FROM copy").run();
    for (const name of await readdir(root))
      if (/^[a-f0-9-]{36}\.sqlite$/.test(name)) await rm(join(root, name), { force: true });
  }
  try {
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
      if ((await digestFile(join(root, state.snapshot), signal)) !== state.sha256)
        throw Error("The Collection copy changed. Download it again.");
      const directory = await mkdtemp(join(root, "read-"));
      let active: PersistentAppBackend;
      try {
        active = await worker(
          state.checkpoint,
          state.cursor,
          join(root, state.snapshot),
          directory,
        );
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
      }
      return {
        active,
        snapshot: state.snapshot,
        sha256: state.sha256,
        cursor: state.cursor,
        async close() {
          await active.close();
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
        !equalRecoveryCursor(lease.value.cursor, state.cursor)
      )
        throw Error("The Collection copy changed. Download it again.");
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
          initial.byteLength > maximum
        )
          throw Error("The server sent records for another Collection copy. Download it again.");
        let saved = read();
        if (saved && saved.cursor.revision > through.revision)
          throw Error("The sharing server is behind this Collection copy.");
        if (saved && equalRecoveryCursor(saved.cursor, through))
          return { cursor: saved.cursor, checkpoint: saved.checkpoint, savedAtMs: saved.savedAtMs };
        const scratch = await mkdtemp(join(root, "work-"));
        let active: PersistentAppBackend | undefined,
          activeDirectory: string | undefined,
          checkpoint = saved?.checkpoint ?? initial,
          cursor = saved?.cursor ?? initial.cursor;
        try {
          if (saved) {
            if ((await digestFile(join(root, saved.snapshot), signal)) !== saved.sha256)
              throw Error("The Collection copy changed. Download it again.");
            activeDirectory = await mkdtemp(join(root, "worker-"));
            active = await worker(checkpoint, cursor, join(root, saved.snapshot), activeDirectory);
          } else {
            checkpoint = initial;
            cursor = initial.cursor;
            const path = await download(source, checkpoint, scratch, signal);
            activeDirectory = await mkdtemp(join(root, "worker-"));
            active = await worker(checkpoint, cursor, path, activeDirectory);
            await rm(path, { force: true });
            saved = await persist(active, checkpoint, cursor, signal);
            await cleanup();
          }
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
                (page.records.length === 1 ? JOURNAL_RECORD_BYTES : CHUNK) + page.records.length + 1
            )
              throw Error("The Collection history has a gap. Download it again.");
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
                await batch.flush();
                const path = await download(source, record, scratch, signal),
                  directory = await mkdtemp(join(root, "worker-"));
                let next: PersistentAppBackend;
                try {
                  next = await worker(record, record.cursor, path, directory);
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
            await batch.flush();
            saved = await persist(active, checkpoint, cursor, signal);
            await cleanup();
          }
          await cleanup();
          return {
            cursor: saved!.cursor,
            checkpoint: saved!.checkpoint,
            savedAtMs: saved!.savedAtMs,
          };
        } finally {
          await active?.close();
          await rm(scratch, { recursive: true, force: true });
          if (activeDirectory) await rm(activeDirectory, { recursive: true, force: true });
        }
      });
    },
    read(input: {
      operationId: string;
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
          return {
            ...(operation.profile === "bulk" ? { profile: operation.profile } : {}),
            result: value.result,
            revision: state.cursor.revision,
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
        if ((await digestFile(join(root, state.snapshot), signal)) !== state.sha256)
          throw Error("The Collection copy changed. Download it again.");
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
        await readWorkers.invalidate(readWorkerKey);
        await erase();
      });
    },
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = enqueue(async () => {
          await readWorkers.invalidate(readWorkerKey);
          if (!closed) {
            if (revoked) await erase();
            closed = true;
            db.close();
          }
        });
      }
      return closePromise;
    },
  };
}
export type DatasetReplica = Awaited<ReturnType<typeof createDatasetReplica>>;
