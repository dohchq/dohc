import {
  createDatasetReplica,
  createDatasetTraceBuffer,
  DATASET_TRACE_CAPACITY,
  equalRecoveryCursor,
  parseRecoveryCursor,
  parseRecoveryJournalRecord,
  traceFailure,
  traceSuccess,
  type DatasetReplicaSource,
} from "@dohc/app-backend-runtime/replica";
import type { JsonValue } from "@dohc/app-backend-runtime";
import type { DatasetCursor, JournalExportRecord } from "@dohc/app-backend-runtime/journal";
import {
  describeApprovedDataset,
  parseDatasetRevision,
  parseDatasetDescription,
  type DatasetDescription,
} from "@dohc/security-contract/dataset";
import {
  DATASET_ARTIFACT_BYTES,
  dohcDatasetOperations,
  generateDatasetOperations,
} from "@dohc/security-contract/dataset-operations";
import { createHash } from "node:crypto";
import { atomicReplaceFile } from "../atomicReplaceFile";
import { mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { readOwnedFile } from "@dohc/workspace-core/owned-file";
import { join, resolve } from "node:path";
import { z } from "zod";
import { runWithFieldNames } from "./appFieldNames";
import type { DatasetCatchUp, DatasetRules, OwnerDatasetData } from "./remoteDataset";
import { DatasetCopyOfflineError, DatasetCopyRefusedError } from "./remoteDatasetReplica";
import { NothingSent } from "../ipc/changeAccount";
import { CollectionServerUnreachableError } from "../ipc/errorWords";
import {
  createOfflineCollectionWriteStore,
  offlineWritesInFolder,
} from "./offlineCollectionWrites";
import type { OfflineCollectionWritesChange } from "../ipc/offlineCollectionWritesContract";

// A read this soon after this computer's own change brought the copy to the
// server's head needs no update from the server.
const FRESH_AFTER_CHANGE_MS = 1000;

// A copy that can't reach its server asks again this often, so it shows the
// server coming back without anyone asking.
const RETRY_MS = 10_000;

/**
 * How long until the copy an open page shows asks the server again, while
 * another of the owner's computers is connected and nothing has changed for
 * `quietMs`. A Collection's changes wake no other wait. Null leaves the page
 * to its own read every 10 s.
 */
export function followDelayMs(quietMs: number): number | null {
  if (quietMs < 30_000) return 2_000;
  return quietMs < 10 * 60_000 ? 5_000 : null;
}

// An open page reads its Collection every 10 s, so a copy no page read for this
// long has none open.
const PAGE_OPEN_MS = 12_000;

// A server that has not answered within this long reads as out of reach until it does.
const SLOW_MS = 2_000;

// A computer with no copy yet waits this long for the server, once.
const FIRST_OPEN_MS = 15_000;

const CHUNK = 1024 * 1024;
const PREFETCH_CONCURRENCY = 8;

// The connection never opened, so the server cannot have the change.
const NEVER_SENT = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);
/** A change this computer can't send now: refused here, so nothing ran and nothing waits to be sent. */
const notSaved = (until: string) =>
  new NothingSent({
    code: "offline",
    message: `dohc did not save this change. This Collection is read-only until ${until}.`,
  });
/** A signed-out read of what this computer did not keep, refused as any read that needs a session. */
const signInFirst = () => new Error("Sign in to your server first.");
function neverSent(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const cause: unknown = error.cause;
  const code = (value: unknown) =>
    value instanceof Error && NEVER_SENT.has(String(Reflect.get(value, "code")));
  return cause instanceof AggregateError ? cause.errors.every(code) : code(cause);
}

type Capture = Awaited<ReturnType<DatasetReplicaSource["capture"]>>;
type Page = Awaited<ReturnType<DatasetReplicaSource["page"]>>;
type Checkpoint = NonNullable<
  ReturnType<Awaited<ReturnType<typeof createDatasetReplica>>["state"]>
>["checkpoint"];

/**
 * Brings in everything the copy's catch-up needs from the server into files in
 * `directory`: the captured checkpoint for a copy that has none, then the
 * journal from there or from `after` to the captured head. The catch-up, which
 * reads wait behind, then takes it from those files instead of the network,
 * and checks everything it applies. Anything not fetched here is left to the
 * catch-up to fetch.
 */
async function prefetch(
  source: DatasetReplicaSource,
  head: Capture,
  after: DatasetCursor | undefined,
  directory: string,
  signal: AbortSignal,
): Promise<DatasetReplicaSource> {
  const pages: Array<{ page: Page; first: number }> = [],
    files = new Map<number, string>(),
    through = parseRecoveryCursor(head.head);
  let failure: { error: unknown } | undefined;
  const fetchRecord = async (record: JournalExportRecord, sent?: Uint8Array | null) => {
    signal.throwIfAborted();
    const path = join(directory, `${record.cursor.revision}`),
      file = await open(path, "wx", 0o600);
    try {
      if (sent) await file.writeFile(sent);
      for (let offset = sent?.length ?? 0; offset < record.byteLength; offset += CHUNK) {
        signal.throwIfAborted();
        if (failure) return false;
        const length = Math.min(CHUNK, record.byteLength - offset),
          chunk = await source.blob({ record, offset, length, signal });
        if (!(chunk instanceof Uint8Array) || chunk.length !== length) return false;
        await file.writeFile(chunk);
      }
    } finally {
      await file.close();
    }
    files.set(record.cursor.revision, path);
    return true;
  };
  fetching: {
    if (!after) {
      const checkpoint = parseRecoveryJournalRecord(head.checkpoint);
      if (!(await fetchRecord(checkpoint))) break fetching;
      after = checkpoint.cursor;
    }
    while (after.revision < through.revision) {
      const { changes, ...page } = await source.page({
        through: head.head,
        after,
        limit: 32,
        signal,
      });
      const records = page.records.map((raw) => parseRecoveryJournalRecord(raw));
      if (!records.length) break;
      // Check revision order before using revisions as exclusive file names. The
      // replica verifies the digest chain and applies the original page in order.
      let revision = after.revision;
      for (const record of records)
        if (record.cursor.revision !== ++revision || revision > through.revision)
          throw Error("The Collection history is out of order.");
      for (let i = 0; i < records.length; i += PREFETCH_CONCURRENCY) {
        // Drain every open file before removing the spool.
        const fetched = await Promise.all(
          records.slice(i, i + PREFETCH_CONCURRENCY).map((record, j) =>
            fetchRecord(record, changes?.[i + j]).catch((error: unknown) => {
              failure ??= { error };
              return false;
            }),
          ),
        );
        if (failure) throw failure.error;
        if (fetched.includes(false)) break fetching;
      }
      pages.push({ page, first: records[0]!.cursor.revision });
      after = records.at(-1)!.cursor;
    }
  }
  return {
    capture: async () => head,
    // A change's own answer can move the copy partway into a page, so a page is
    // served from wherever the copy's cursor now is.
    async page(input) {
      const next = input.after.revision + 1,
        staged = pages.find(
          ({ page, first }) => first <= next && next < first + page.records.length,
        );
      if (!staged || input.after.hostEpoch !== through.hostEpoch) return source.page(input);
      return {
        through: staged.page.through,
        after: input.after,
        records: staged.page.records.slice(next - staged.first),
      };
    },
    async blob(input) {
      const path = files.get(input.record.cursor.revision);
      if (!path) return source.blob(input);
      const file = await open(path, "r");
      try {
        const bytes = Buffer.alloc(input.length),
          { bytesRead } = await file.read(bytes, 0, input.length, input.offset);
        return bytes.subarray(0, bytesRead);
      } finally {
        await file.close();
      }
    },
  };
}

/**
 * An owner-bound copy retains committed reads only. It never becomes a second
 * writer. A read shows what the copy kept at once and brings the copy up to
 * date from the server afterwards; `onChanged` hears when that changed what a
 * read shows. Only a computer with no copy yet waits for the server to read.
 */
export async function createOwnerDatasetCopy(
  options: Parameters<typeof createDatasetReplica>[0] & {
    onChanged?(change?: { revision?: number }): void;
    /** Saved list changes dohc couldn't read were moved to `path`. */
    onListChangesSetAside?(path: string): void;
    /** Opened with no one signed in: it shows what this computer kept, asks the server nothing, and changes nothing. */
    signedOut?: boolean;
    /** Whether another of the owner's computers is connected, so changes can come from it. */
    anotherListens?(): boolean;
    retryMs?: number;
    slowMs?: number;
    firstOpenMs?: number;
  },
) {
  const {
    onChanged,
    signedOut = false,
    anotherListens,
    retryMs = RETRY_MS,
    slowMs = SLOW_MS,
    firstOpenMs = FIRST_OPEN_MS,
    ...replicaOptions
  } = options;
  const replica = await createDatasetReplica(replicaOptions);
  const writes = createDatasetTraceBuffer(),
    reads = createDatasetTraceBuffer();
  // The replica removes a leftover work- folder when it opens, so an update's spool never outlives a crash.
  const replicaRoot = resolve(options.directory);
  let denied = false,
    closing = false,
    closed = false,
    confirmed: { cursor: DatasetCursor; atMs: number } | null = null,
    changes = 0,
    pending = 0,
    catchUps = 0,
    minRevision = 0,
    writeCount = 0,
    collectionFileMissing = false,
    // Whether the server answered the last time the copy asked; null before it asks.
    reachable: boolean | null = null,
    // The server answered, but the last update could not bring the copy up to date.
    updateFailed = false,
    // The server has not answered the running update for `slowMs`.
    slow = false,
    // Why the last update failed, for a read that has no copy to show.
    failure: unknown = null,
    // The server and session of the latest request, which updates use.
    latest: {
      remote: OwnerDatasetData;
      source: DatasetReplicaSource;
      signal: AbortSignal;
    } | null = null,
    background: {
      remote: OwnerDatasetData;
      source: DatasetReplicaSource;
      signal: AbortSignal;
    } | null = null,
    described: { json: string; dataset: DatasetDescription } | null = null,
    updating: Promise<void> | null = null,
    retry: ReturnType<typeof setTimeout> | undefined,
    pageReadAtMs = 0,
    // When this copy, or anything else in its workspace, last changed.
    stirredAtMs = 0,
    following: ReturnType<typeof setTimeout> | undefined;
  const lifetime = new AbortController();
  const confirmations = new Set<Promise<unknown>>();
  const trackConfirmation = <T>(work: () => Promise<T>): Promise<T> => {
    const result = work();
    confirmations.add(result);
    void result.then(
      () => confirmations.delete(result),
      () => confirmations.delete(result),
    );
    return result;
  };
  // The server that holds this Collection, which it needs to change.
  const host = new URL(options.origin).host;
  const place = { kind: "server" as const, host };
  const unreachable = () =>
    new CollectionServerUnreachableError(
      `dohc could not reach ${host} for this Collection. Check your connection, then try again.`,
    );
  const refused = () =>
    notSaved(
      signedOut
        ? "you connect your server"
        : notUpdated()
          ? "dohc can update its copy on this device"
          : `${host} is reachable`,
    );
  const markerPath = join(options.directory, "archived.json"),
    // The copy holds only what dohc built from the operations a person approved, so their text is kept here.
    operationsPath = join(options.directory, "operations.source");
  const binding = createHash("sha256")
    .update(JSON.stringify([options.scope, options.ownerKey, new URL(options.origin).origin]))
    .digest("hex");
  const markerSchema = z
    .object({
      binding: z.literal(binding),
      dataset: z.unknown().transform((value) => parseDatasetDescription(value)),
      savedAtMs: z.number().int().nonnegative(),
    })
    .strict();
  let archived: z.infer<typeof markerSchema> | null = null,
    savedOperations: string | null = null,
    metadataPending: Promise<unknown> = Promise.resolve();
  try {
    // The saved status only marks the copy archived and describes it while
    // offline, and the server says again once online. So a file dohc can't
    // trust, being another user's, writable by others, linked, not a file or
    // too large, reads as no saved status.
    const read = await readOwnedFile(markerPath, 1024 * 1024);
    if (read.status === "read") {
      archived = markerSchema.parse(JSON.parse(read.content));
      if (archived.dataset.datasetId !== options.scope.datasetId)
        throw Error("The saved status belongs to another Collection.");
    }
    // Used only where its hash is the approved one. The server has it too, so a file dohc can't read is as none.
    const operations = await readOwnedFile(operationsPath, DATASET_ARTIFACT_BYTES).catch(
      () => null,
    );
    if (operations?.status === "read") savedOperations = operations.content;
  } catch (error) {
    await replica.close();
    throw error;
  }
  const enqueueMetadata = <T>(work: () => Promise<T>): Promise<T> => {
    const result = metadataPending.then(work, work);
    metadataPending = result.catch(() => undefined);
    return result;
  };
  const save = async (path: string, content: string, signal?: AbortSignal) => {
    let temporary: string | undefined;
    try {
      await atomicReplaceFile(
        path,
        async (file) => {
          temporary = file;
          await writeFile(file, content, { flag: "wx", mode: 0o600 });
        },
        {
          rename: async (source, target) => {
            authorize(signal);
            await rename(source, target);
          },
        },
      );
    } finally {
      if (temporary) await rm(temporary, { force: true });
    }
  };
  const clearArchive = async () => {
    await rm(markerPath, { force: true });
    archived = null;
  };
  const authorize = (signal?: AbortSignal) => {
    options.assertOwner();
    signal?.throwIfAborted();
    if (denied || closing)
      throw Error(
        "This Collection copy is unavailable. Restore access, then reopen the workspace.",
      );
  };
  const offlineWrites = createOfflineCollectionWriteStore({
    directory: options.directory,
    binding,
    hostEpoch: () => replica.state()?.cursor.hostEpoch ?? null,
    // A save already accepted goes on while the copy closes, until closing stops waiting for it.
    authorize(signal) {
      if (!closing) return authorize(signal);
      if (denied || closed) throw Error("This Collection copy is closed. Reopen the workspace.");
    },
    ...(options.onListChangesSetAside ? { onSetAside: options.onListChangesSetAside } : {}),
  });
  const revoke = async () => {
    denied = true;
    lifetime.abort();
    writes.clear(options.scope);
    reads.clear(options.scope);
    clearTimeout(retry);
    clearTimeout(following);
    await metadataPending;
    await replica.revoke();
    await clearArchive();
    savedOperations = null;
    await rm(operationsPath, { force: true });
    await offlineWrites.clear();
  };
  const describe = (definitionJson: string): DatasetDescription => {
    if (described?.json === definitionJson) return described.dataset;
    const approved = parseDatasetRevision(JSON.parse(definitionJson));
    // The authority's own description projection: schema-only fields are not Collection controls.
    const dataset = parseDatasetDescription(
      describeApprovedDataset(approved, approved.definition.operations, { owner: true }),
    );
    described = { json: definitionJson, dataset };
    return dataset;
  };
  const describeRemote = (
    remote: OwnerDatasetData,
    signal: AbortSignal,
    datasetId: string,
    metadata?: { includeArchived?: boolean },
  ) =>
    enqueueMetadata(async () => {
      authorize(signal);
      const dataset = await remote.describe(datasetId, metadata);
      authorize(signal);
      if ("archived" in dataset && dataset.archived === true) {
        const value = markerSchema.parse({ binding, dataset, savedAtMs: Date.now() });
        await save(markerPath, JSON.stringify(value), signal);
        archived = value;
      } else if (archived) await clearArchive();
      authorize(signal);
      return dataset;
    });
  let approved: { sha256: string; rules: DatasetRules; named: ReadonlySet<string> } | null = null;
  // The rules as a person approved them, and the operations dohc wrote in them, which take field names from an
  // app that asks. Null until this computer has the text of operations that hold a person's own code.
  const approvedHere = ({ definitionJson, schemaSql, cursor }: Checkpoint) => {
    const sha256 = cursor.approvedRevisionHash;
    if (approved?.sha256 === sha256) return approved;
    const revision = parseDatasetRevision(JSON.parse(definitionJson));
    const { definition } = revision;
    const operationSource = [generateDatasetOperations(definition), savedOperations].find(
      (text) =>
        text !== null &&
        createHash("sha256").update(text).digest("hex") === revision.operationsSha256,
    );
    if (!operationSource) return null;
    const rules = { revision, schemaSql, operationSource };
    return (approved = { sha256, rules, named: dohcDatasetOperations({ definition, ...rules }) });
  };
  // dohc writes no action, so a call to one needs only the compiled code this copy runs.
  const actionRules = ({ definitionJson, schemaSql, source }: Checkpoint, operation?: string) => {
    const revision = parseDatasetRevision(JSON.parse(definitionJson));
    return revision.definition.operations.some(
      ({ name, kind }) => name === operation && kind === "action",
    )
      ? { revision, schemaSql, operationSource: source }
      : null;
  };
  let fetchingOperations = false;
  // Asks the server once for the text of a person's own operations. Until it is here, the server answers in the
  // copy's place what needs it, and the next update asks again.
  const fetchOperations = async (remote: OwnerDatasetData, signal: AbortSignal) => {
    const lacking = () => {
      const saved = replica.state();
      return !!saved && !approvedHere(saved.checkpoint);
    };
    if (fetchingOperations || !lacking()) return;
    fetchingOperations = true;
    try {
      const { operationSource } = await remote.approvedRules(options.scope.datasetId);
      await enqueueMetadata(async () => {
        authorize(signal);
        const before = savedOperations;
        savedOperations = operationSource;
        // The rules changed again meanwhile.
        if (lacking()) savedOperations = before;
        else await save(operationsPath, operationSource, signal);
      });
    } finally {
      fetchingOperations = false;
    }
  };
  // What a read shows now, without asking the server. A copy that can't be
  // brought up to date takes no change either, as the page would not show it.
  // A server that refused still counts as refusing while the next try waits for its answer.
  const notUpdated = () =>
    updateFailed &&
    !signedOut &&
    reachable !== false &&
    (!slow || failure instanceof DatasetCopyRefusedError);
  const offlineNow = () => signedOut || reachable === false || slow || updateFailed;
  const kept = () => {
    const copy = (savedAtMs: number) => ({
      offline: offlineNow(),
      savedAtMs,
      host,
      ...(signedOut ? { signedOut: true as const } : {}),
      ...(notUpdated() ? { updateFailed: true as const } : {}),
    });
    if (archived)
      return {
        dataset: { ...archived.dataset, archived: true },
        copy: copy(archived.savedAtMs),
      };
    const state = replica.state();
    return (
      state && { dataset: describe(state.checkpoint.definitionJson), copy: copy(state.savedAtMs) }
    );
  };
  const fresh = () => {
    const state = replica.state();
    return (
      !!state &&
      !!confirmed &&
      equalRecoveryCursor(state.cursor, confirmed.cursor) &&
      Date.now() - confirmed.atMs < FRESH_AFTER_CHANGE_MS
    );
  };
  const tellChanged = (revision?: number) => {
    if (revision !== undefined) stirredAtMs = Date.now();
    if (!closing) onChanged?.(revision === undefined ? undefined : { revision });
  };
  const scheduleRetry = () => {
    if (retry !== undefined || closing || denied) return;
    retry = setTimeout(() => {
      retry = undefined;
      void update();
    }, retryMs);
    retry.unref?.();
  };
  const unreachableNow = () => {
    const was = reachable;
    reachable = false;
    scheduleRetry();
    if (was !== false) tellChanged();
  };
  // Whether the copy moved from at or behind the captured head to past it.
  const passed = (captured: Capture | undefined, from: DatasetCursor | undefined) => {
    const cursor = replica.state()?.cursor;
    if (!captured || !cursor) return false;
    const through = parseRecoveryCursor(captured.head);
    const at = (c: DatasetCursor) => c.hostEpoch === through.hostEpoch;
    return (
      (!from || (at(from) && from.revision <= through.revision)) &&
      at(cursor) &&
      cursor.revision >= through.revision
    );
  };
  const updateOnce = async ({ remote, source, signal }: NonNullable<typeof latest>) => {
    const seenWrites = writeCount;
    const before = {
      cursor: replica.state()?.cursor,
      offline: offlineNow(),
      updateFailed: notUpdated(),
      refused: failure instanceof DatasetCopyRefusedError,
      archived: archived !== null,
    };
    const both = AbortSignal.any([signal, lifetime.signal]);
    const waiting = setTimeout(() => {
      if (reachable === false || closing) return;
      slow = true;
      tellChanged();
    }, slowMs);
    waiting.unref?.();
    let head: Capture | undefined;
    try {
      authorize(signal);
      // Reads wait for the copy's catch-up, so the copy fetches what it needs first.
      head = await source.capture(both);
      const saved = replica.state();
      if (!saved || !equalRecoveryCursor(saved.cursor, parseRecoveryCursor(head.head))) {
        const spool = await mkdtemp(join(replicaRoot, "work-"));
        try {
          const fetched = await prefetch(source, head, saved?.cursor, spool, both);
          authorize(both);
          clearTimeout(waiting);
          catchUps++;
          try {
            await replica.catchUp(fetched, both);
          } finally {
            catchUps--;
          }
        } finally {
          await rm(spool, { recursive: true, force: true });
        }
      }
      // The host refuses capture while archived; a successful capture confirms restoration.
      if (archived)
        await enqueueMetadata(async () => {
          authorize(signal);
          if (archived) await clearArchive();
        });
      reachable = true;
      updateFailed = false;
      failure = null;
      void fetchOperations(remote, both).catch(() => undefined);
      const nextCursor = replica.state()?.cursor;
      if (
        before.cursor &&
        nextCursor &&
        nextCursor.hostEpoch !== before.cursor.hostEpoch &&
        writeCount === seenWrites
      )
        minRevision = 0;
    } catch (error) {
      if (denied || closing || both.aborted) return;
      failure = error;
      if (passed(head, before.cursor)) {
        // This computer's own change took the copy past the head this update
        // captured, so the catch-up had nothing to bring in.
        reachable = true;
        updateFailed = false;
        failure = null;
      } else if (error instanceof DatasetCopyOfflineError) reachable = false;
      else if (error instanceof DatasetCopyRefusedError) {
        // A server that lost its storage refuses like one that ended access, so the copy stays, as it
        // may be the only one left. Only a confirmed deletion erases it. The page takes no new changes,
        // as this server may never take them, so the copy shows as behind, not offline.
        reachable = true;
        updateFailed = true;
      } else {
        // The server answered with an error, as a front whose server is down
        // does, or this computer could not write what it sent, as on a full
        // disk. An archived Collection, whose capture the host refuses,
        // explains it. Otherwise the server is there but the copy may not be
        // current, so it asks again.
        try {
          await describeRemote(remote, signal, options.scope.datasetId, { includeArchived: true });
          reachable = true;
          updateFailed = archived === null;
          if (archived) failure = null;
        } catch {
          if (closing || both.aborted) return;
          reachable = false;
        }
      }
    } finally {
      clearTimeout(waiting);
      // A cancelled update says the copy is no longer waiting on the server.
      if (slow && (closing || both.aborted)) {
        slow = false;
        tellChanged();
      }
    }
    // A slow update showed the server out of reach in place of what it showed before, unless the
    // server had refused.
    const shownOffline = before.offline || slow,
      shownUpdateFailed = before.updateFailed && (!slow || before.refused);
    slow = false;
    if (reachable === false || updateFailed) scheduleRetry();
    const cursor = replica.state()?.cursor;
    const cursorChanged =
      before.cursor && cursor
        ? !equalRecoveryCursor(before.cursor, cursor)
        : before.cursor !== cursor;
    if (
      shownOffline !== offlineNow() ||
      shownUpdateFailed !== notUpdated() ||
      before.archived !== (archived !== null) ||
      cursorChanged
    )
      tellChanged(cursorChanged ? cursor?.revision : undefined);
  };
  // Brings the copy up to date from the server, one update at a time. It never
  // fails: `failure` and `reachable` say how it went.
  const update = (): Promise<void> => {
    const target = background && !background.signal.aborted ? background : latest;
    if (!target || closing || denied || signedOut) return Promise.resolve();
    return (updating ??= updateOnce(target)
      .catch(() => undefined)
      .finally(() => {
        updating = null;
      }));
  };
  // Asks again until the page closes, the other computer leaves, or the server
  // stops answering, which has its own retry. The page's next read starts it again.
  const follow = () => {
    if (following !== undefined || signedOut || !anotherListens?.()) return;
    const delayMs = followDelayMs(Date.now() - stirredAtMs);
    if (delayMs === null) return;
    following = setTimeout(() => {
      following = undefined;
      if (closing || denied || reachable === false || updateFailed) return;
      if (Date.now() - pageReadAtMs > PAGE_OPEN_MS || !anotherListens()) return;
      void update().then(follow);
    }, delayMs);
    following.unref?.();
  };
  // Something changed, so more may follow: an open page asks at the quick pace again.
  const stir = () => {
    stirredAtMs = Date.now();
    clearTimeout(following);
    following = undefined;
    if (!closing && Date.now() - pageReadAtMs <= PAGE_OPEN_MS) follow();
  };
  /** Waits for `work`, up to `limitMs`, and says whether it finished. */
  const within = (limitMs: number, work: Promise<void>) => {
    let limit: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      work.then(() => true),
      new Promise<false>((resolve) => {
        limit = setTimeout(() => resolve(false), limitMs);
      }),
    ]).finally(() => clearTimeout(limit));
  };
  // What a read shows: the copy at once, while an update runs. Only a computer
  // with no copy yet waits for the server, once, up to `firstOpenMs`.
  const current = async (signal: AbortSignal) => {
    authorize(signal);
    const shown = kept();
    if (shown) {
      if (!fresh()) void update();
      return shown;
    }
    if (signedOut) throw signInFirst();
    const answered = await within(firstOpenMs, update());
    authorize(signal);
    const now = kept();
    if (now) return now;
    if (!answered || failure === null || failure instanceof DatasetCopyOfflineError)
      throw unreachable();
    throw failure;
  };
  const runRead = async (
    operationName: string,
    input: Parameters<typeof replica.read>[0],
    signal: AbortSignal,
  ) => {
    const started = performance.now();
    let result: Awaited<ReturnType<typeof replica.read>>;
    try {
      result = await replica.read(input);
    } catch (error) {
      if (!denied)
        reads.record(options.scope, traceFailure(operationName, "owner", started, error));
      throw error;
    }
    authorize(signal);
    reads.record(
      options.scope,
      traceSuccess(operationName, "owner", started, result.revision, result.metrics),
    );
    return {
      ...(result.profile === "bulk" ? { profile: result.profile } : {}),
      result: result.result,
      revision: result.revision,
      ...(result.snapshotDigest ? { snapshotDigest: result.snapshotDigest } : {}),
      replayed: false as const,
    };
  };
  // The copy's Collection at the app's revision, once caught up past `floor`; otherwise null, and it updates.
  const ready = (
    input: { revision: number; revisionSha256: string; signal: AbortSignal },
    floor: number,
  ) => {
    authorize(input.signal);
    const saved = replica.state();
    const dataset =
      signedOut ||
      reachable !== true ||
      updateFailed ||
      slow ||
      archived !== null ||
      collectionFileMissing ||
      catchUps > 0 ||
      !saved ||
      saved.cursor.revision < floor ||
      saved.cursor.approvedRevisionHash !== input.revisionSha256 ||
      saved.checkpoint.cursor.approvedRevisionHash !== input.revisionSha256
        ? null
        : describe(saved.checkpoint.definitionJson);
    if (dataset?.revision !== input.revision) {
      void update();
      return null;
    }
    if (!fresh()) void update();
    return dataset;
  };
  return {
    revoke,
    stir,
    bindBackground(remote: OwnerDatasetData, source: DatasetReplicaSource, signal: AbortSignal) {
      background = { remote, source, signal };
    },
    setCollectionFileMissing(missing: boolean) {
      collectionFileMissing = missing;
    },
    noteServerWrite(revision?: number) {
      writeCount++;
      if (typeof revision === "number" && Number.isSafeInteger(revision) && revision > minRevision)
        minRevision = revision;
      confirmed = null;
      changes++;
      void (updating ?? Promise.resolve()).then(update);
    },
    async readIfReady(input: {
      revision: number;
      revisionSha256: string;
      operationId: string;
      input: JsonValue;
      /** Whether the app that reads names fields. */
      fieldNames?: true;
      ownerUserId?: string;
      minRevision?: number;
      signal: AbortSignal;
    }) {
      const dataset = ready(input, Math.max(minRevision, input.minRevision ?? 0));
      const operation = dataset?.operations.find((op) => op.operationId === input.operationId);
      if (!operation?.readOnly) {
        if (dataset) void update();
        return null;
      }
      const read = (json: JsonValue) =>
        runRead(operation.name, { ...input, input: json }, input.signal);
      if (!input.fieldNames) return read(input.input);
      const here = approvedHere(replica.state()!.checkpoint);
      if (!here) return null;
      if (!here.named.has(operation.name)) return read(input.input);
      const { definition } = here.rules.revision;
      const caller = { kind: "owner" as const };
      return runWithFieldNames({ ...input, definition, binding: {}, caller }, read);
    },
    /** Whether this copy could answer at the app's revision, past no write floor: live, unarchived, its file present. */
    isReady(input: { revision: number; revisionSha256: string; signal: AbortSignal }) {
      return ready(input, 0) !== null;
    },
    readOfflineWrites: (tableId: string, signal: AbortSignal) =>
      offlineWrites.read(tableId, signal),
    /**
     * Asks the server now which epoch it is in, and says which of the saved changes were made under
     * another one. Neither the copy's own state nor its files decide it, so a copy that is behind, or a
     * disk that hangs, can't answer for the server.
     */
    async verifyOfflineWrites(
      keys: readonly string[],
      source: DatasetReplicaSource,
      signal: AbortSignal,
    ): Promise<{ serverOnline: boolean; otherEpoch: string[]; gone: string[] }> {
      authorize(signal);
      let epoch: string;
      try {
        epoch = parseRecoveryCursor((await source.capture(signal)).head).hostEpoch;
      } catch {
        authorize(signal);
        return { serverOnline: false, otherEpoch: [], gone: [] };
      }
      authorize(signal);
      return { serverOnline: true, ...offlineWrites.check(keys, epoch) };
    },
    saveOfflineWrites: (
      tableId: string,
      change: OfflineCollectionWritesChange,
      saveOptions?: { removeOnly?: boolean; arrival?: number },
    ) => {
      authorize();
      return offlineWrites.save(tableId, change, saveOptions);
    },
    /**
     * Strictly local verified snapshot + approved revision sources for isolated visitor preview.
     * Never initiates a network sync or touches the relay; returns null if the local copy isn't warm.
     */
    async previewSeed(input: {
      revision: number;
      revisionSha256: string;
      /** Whether the app names fields. */
      fieldNames?: true;
      signal: AbortSignal;
    }): Promise<{
      snapshotBytes: Uint8Array;
      revision: ReturnType<typeof parseDatasetRevision>;
      schemaSql: string;
      operationSource: string;
    } | null> {
      if (
        input.signal.aborted ||
        closing ||
        denied ||
        slow ||
        archived !== null ||
        collectionFileMissing ||
        catchUps > 0
      )
        return null;
      const saved = replica.state();
      if (
        !saved ||
        saved.cursor.revision < minRevision ||
        saved.cursor.approvedRevisionHash !== input.revisionSha256 ||
        saved.checkpoint.cursor.approvedRevisionHash !== input.revisionSha256
      )
        return null;
      let snap: Awaited<ReturnType<typeof replica.snapshot>>;
      try {
        snap = await replica.snapshot(input.signal);
      } catch (error) {
        if (input.signal.aborted) throw error;
        return null;
      }
      if (
        !snap ||
        snap.cursor.revision < minRevision ||
        snap.cursor.approvedRevisionHash !== input.revisionSha256 ||
        snap.checkpoint.cursor.approvedRevisionHash !== input.revisionSha256
      )
        return null;
      const revision = parseDatasetRevision(JSON.parse(snap.checkpoint.definitionJson));
      if (revision.revision !== input.revision || revision.revisionSha256 !== input.revisionSha256)
        return null;
      const here = approvedHere(snap.checkpoint);
      if (!here && input.fieldNames) return null;
      return {
        snapshotBytes: snap.bytes,
        revision,
        schemaSql: snap.checkpoint.schemaSql,
        operationSource: here?.rules.operationSource ?? snap.checkpoint.source,
      };
    },
    /**
     * What this computer holds now, and what a copy of it leaves behind. Asks the
     * server nothing. Null when it holds no records.
     */
    async kept(signal: AbortSignal) {
      authorize(signal);
      const saved = replica.state();
      if (!saved) return null;
      const { writes, unreadable } = await offlineWritesInFolder(options.directory, binding);
      authorize(signal);
      return {
        revision: parseDatasetRevision(JSON.parse(saved.checkpoint.definitionJson)),
        savedAtMs: saved.savedAtMs,
        archived: archived !== null,
        unsent: writes.length,
        ...(unreadable && { unsentIncomplete: true as const }),
        /** Refuses once the copy holds records of other rules or was archived. */
        async records(signal: AbortSignal) {
          authorize(signal);
          // Read first, so records that arrive meanwhile never look older than they are.
          const savedAtMs = replica.state()?.savedAtMs ?? saved.savedAtMs;
          const snap = await replica.snapshot(signal);
          authorize(signal);
          if (
            !snap ||
            archived !== null ||
            snap.checkpoint.definitionJson !== saved.checkpoint.definitionJson
          )
            throw Error("This Collection's copy changed. Try again.");
          return { bytes: snap.bytes, savedAtMs };
        },
      };
    },
    close: async () => {
      closing = true;
      clearTimeout(retry);
      clearTimeout(following);
      lifetime.abort();
      await updating;
      await Promise.allSettled([...confirmations]);
      await metadataPending;
      // A disk that hangs can't hold a workspace switch or quit.
      let late: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        offlineWrites.drain(),
        new Promise<void>((resolve) => (late = setTimeout(resolve, 5_000))),
      ]).finally(() => clearTimeout(late));
      closed = true;
      await replica.close();
    },
    data(
      remote: OwnerDatasetData,
      source: DatasetReplicaSource,
      signal: AbortSignal,
    ): OwnerDatasetData {
      latest = { remote, source, signal };
      const selected = (datasetId: string) => {
        authorize(signal);
        if (datasetId !== options.scope.datasetId)
          throw Error("This copy belongs to another Collection.");
      };
      // The change's response carries the journal after the copy's cursor, which the
      // copy checks and applies as if it had asked for it. Anything else waits for
      // the next update.
      const applyCatchUp = async (catchUp: DatasetCatchUp) => {
        const saved = replica.state();
        if (!saved || catchUp.records.length !== catchUp.changesets.length) return;
        const head = parseRecoveryCursor(catchUp.head),
          records = catchUp.records.map((raw) => parseRecoveryJournalRecord(raw)),
          bytes = catchUp.changesets.map((value) => Buffer.from(value, "base64"));
        const inline: DatasetReplicaSource = {
          capture: async () => ({ head, checkpoint: saved.checkpoint }),
          page: async ({ through, after }) => ({
            through,
            after,
            records: records.filter((record) => record.cursor.revision > after.revision),
          }),
          blob: async ({ record, offset, length }) => {
            const value =
              bytes[records.findIndex((item) => item.cursor.revision === record.cursor.revision)];
            if (!value) throw Error("The change's response is missing a record.");
            return value.subarray(offset, offset + length);
          },
        };
        catchUps++;
        try {
          const state = await replica.catchUp(inline, signal);
          return equalRecoveryCursor(state.cursor, head) ? head : null;
        } finally {
          catchUps--;
        }
      };
      const change = async <T extends object>(
        opName: string,
        send: () => Promise<T & { catchUp?: DatasetCatchUp }>,
        revisionOf: (result: T) => number,
      ) => {
        const started = performance.now();
        // Until this change's own journal reaches the head, a read waits for the server.
        // Changes in flight together can commit in any order, so only a change that
        // overlapped no other can vouch for the head its journal reached.
        const alone = pending++ === 0,
          mine = ++changes;
        confirmed = null;
        try {
          let result: T & { catchUp?: DatasetCatchUp };
          try {
            result = await send();
          } catch (error) {
            authorize(signal);
            writes.record(options.scope, traceFailure(opName, "owner", started, error));
            if (neverSent(error)) {
              unreachableNow();
              throw notSaved(`${host} is reachable`);
            }
            if (error instanceof TypeError) {
              // The server may have taken it; the copy shows it once the server answers.
              unreachableNow();
              throw unreachable();
            }
            // Any other answer, as from a front whose server is down, may mean the
            // server is gone, which an update finds out.
            void update();
            throw error;
          }
          if (reachable === false) {
            reachable = true;
            tellChanged();
          } else reachable = true;
          const { catchUp, ...committed } = result;
          writeCount++;
          const revision = revisionOf(result);
          if (Number.isSafeInteger(revision) && revision > minRevision) minRevision = revision;
          authorize(signal);
          writes.record(options.scope, traceSuccess(opName, "owner", started, revision));
          const head = catchUp
            ? await applyCatchUp(catchUp).catch(() => {
                // The change is saved on the server; the next update brings the copy up to date.
                return null;
              })
            : null;
          if (head && alone && mine === changes) {
            confirmed = { cursor: head, atMs: Date.now() };
            // Windows showing the copy read it again, as for a change an agent made.
            tellChanged(head.revision);
          }
          // An update that starts after this change brings it in, and says so.
          else void (updating ?? Promise.resolve()).then(update);
          authorize(signal);
          return { ...committed, place };
        } finally {
          pending--;
        }
      };
      /** Where a change to the server starts from, or the read operation the copy can run itself. */
      const admit = async (input: { datasetId: string; operationId: string }) => {
        selected(input.datasetId);
        // A change takes its rules from the saved copy, so it needs no request first.
        // The server checks it against the rules it has now.
        const saved = archived ? null : replica.state();
        const savedWrite = saved
          ? describe(saved.checkpoint.definitionJson).operations.find(
              (operation) => operation.operationId === input.operationId && !operation.readOnly,
            )
          : undefined;
        if (saved && savedWrite) {
          // A server out of reach may be back, so only the change finds out.
          if (signedOut || (updateFailed && reachable !== false)) throw refused();
          return { after: saved.cursor, name: savedWrite.name };
        }
        const state = await current(signal);
        if ("archived" in state.dataset && state.dataset.archived === true)
          throw Error(
            "This Collection is archived. Reconnect and restore it before using its records.",
          );
        const operation = state.dataset.operations.find(
          (operation) => operation.operationId === input.operationId,
        );
        if (operation?.readOnly) return { read: operation, copy: state.copy };
        if (state.copy.offline) throw refused();
        return { after: replica.state()!.cursor, name: operation?.name ?? input.operationId };
      };
      return {
        ...remote,
        ...(remote.deleteDataset
          ? {
              async deleteDataset(
                input: Parameters<NonNullable<OwnerDatasetData["deleteDataset"]>>[0],
              ) {
                selected(input.datasetId);
                return trackConfirmation(async () => {
                  const result = await remote.deleteDataset!(input);
                  // A confirmed deletion invalidates local data even if its caller was cancelled meanwhile.
                  if (result.deleted && result.datasetId === options.scope.datasetId)
                    await revoke();
                  return result;
                });
              },
            }
          : {}),
        ...(remote.deletionStatus
          ? {
              async deletionStatus(
                input: Parameters<NonNullable<OwnerDatasetData["deletionStatus"]>>[0],
              ) {
                options.assertOwner();
                signal.throwIfAborted();
                if (closing)
                  throw Error("This Collection copy is unavailable. Reopen the workspace.");
                if (input.datasetId !== options.scope.datasetId)
                  throw Error("This copy belongs to another Collection.");
                return trackConfirmation(async () => {
                  const result = await remote.deletionStatus!(input);
                  if (result.deleted) await revoke();
                  else authorize(signal);
                  return result;
                });
              },
            }
          : {}),
        async inspect(datasetId) {
          selected(datasetId);
          // A page opened, rather than read again.
          if (Date.now() - pageReadAtMs > PAGE_OPEN_MS) stirredAtMs = Date.now();
          pageReadAtMs = Date.now();
          follow();
          return current(signal);
        },
        async describe(datasetId, metadata?: { includeArchived?: boolean }) {
          selected(datasetId);
          // Sidebar discovery reads bounded metadata, never every Collection's database bytes.
          const shown = kept();
          if (shown) {
            if (!fresh()) void update();
            return shown.dataset;
          }
          if (signedOut) throw signInFirst();
          try {
            const dataset = await describeRemote(remote, signal, datasetId, metadata);
            authorize(signal);
            return dataset;
          } catch (error) {
            authorize(signal);
            // Not answering is not a refusal, and asking again would wait as long.
            if (error instanceof TypeError) throw unreachable();
            throw error;
          }
        },
        async approvedRules(datasetId, options) {
          selected(datasetId);
          await current(signal);
          if (archived)
            throw Error(
              "This Collection is archived. Reconnect and restore it before using its records.",
            );
          const saved = replica.state();
          const known =
            saved &&
            (approvedHere(saved.checkpoint)?.rules ??
              actionRules(saved.checkpoint, options?.operation));
          // Signed out, a change is refused before it goes anywhere, so the copy's rules do.
          if (known && (!options?.current || signedOut)) return known;
          if (signedOut) throw signInFirst();
          const approved = await remote.approvedRules(datasetId).catch((error: unknown) => {
            authorize(signal);
            throw error instanceof TypeError ? unreachable() : error;
          });
          authorize(signal);
          // The copy reads only under rules it has. An update already running may predate these.
          if (approved.revision.revisionSha256 !== replica.state()?.cursor.approvedRevisionHash)
            await within(firstOpenMs, (updating ?? Promise.resolve()).then(update));
          authorize(signal);
          return approved;
        },
        async invoke(input) {
          const admitted = await admit(input);
          if (admitted.read) {
            if (input.historyUndo !== undefined || input.undoOf !== undefined)
              throw new NothingSent({
                code: "stale_record",
                message:
                  input.undoOf !== undefined
                    ? "This operation no longer edits records. Refresh the Collection."
                    : "This operation no longer edits records. Refresh History.",
              });
            const state = replica.state();
            const includeSnapshot =
              !input.agent &&
              admitted.read.kind === "read" &&
              state?.cursor.approvedRevisionHash === input.revisionSha256 &&
              approvedHere(state.checkpoint)?.named.has(admitted.read.name);
            return {
              ...(await runRead(admitted.read.name, { ...input, includeSnapshot }, signal)),
              copy: admitted.copy,
              place,
            };
          }
          return change(
            admitted.name,
            () => remote.invoke({ ...input, after: admitted.after }),
            ({ revision }) => revision,
          );
        },
        ...(remote.invokeMany
          ? {
              async invokeMany(input: Parameters<NonNullable<OwnerDatasetData["invokeMany"]>>[0]) {
                const admitted = await admit(input);
                if (admitted.read) throw Error("Choose an operation that changes records.");
                return change(
                  admitted.name,
                  () => remote.invokeMany!(input),
                  ({ rows }) =>
                    rows.reduce(
                      (latest, row) =>
                        row.kind === "saved" ? Math.max(latest, row.revision) : latest,
                      admitted.after.revision,
                    ),
                );
              },
            }
          : {}),
        async querySql(input) {
          selected(input.datasetId);
          const state = await current(signal);
          if ("archived" in state.dataset && state.dataset.archived === true)
            throw Error(
              "This Collection is archived. Reconnect and restore it before inspecting its records.",
            );
          const result = await replica.querySql({
            sql: input.sql,
            params: input.params,
            explain: input.explain,
            limit: input.limit,
            signal: input.signal ?? signal,
          });
          authorize(signal);
          return { ...result, copy: state.copy };
        },
        async trace(input) {
          selected(input.datasetId);
          const limit = input.limit ?? 50;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > DATASET_TRACE_CAPACITY)
            throw Error(`Choose a trace limit from 1 to ${DATASET_TRACE_CAPACITY}.`);
          const local = () => writes.list(options.scope, limit);
          const recorded =
            remote.trace && !signedOut
              ? await remote.trace(input).then(
                  (page) => page.entries,
                  (error: unknown) => {
                    if (error instanceof TypeError) return local();
                    throw error;
                  },
                )
              : local();
          authorize(signal);
          const entries = [...recorded, ...reads.list(options.scope, limit)]
            .sort((a, b) => b.atMs - a.atMs)
            .slice(0, limit);
          return { entries, limit };
        },
      };
    },
  };
}
