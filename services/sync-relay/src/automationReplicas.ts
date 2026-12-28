import { untilAborted } from "./untilAborted";
import { pathExists } from "./pathExists";
import { workspaceIsDeleted } from "./storage/accountDeletion";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open as openFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import type { Event, JsonValue } from "@dohc/workspace-engine-client";
import {
  createEngineClient,
  EngineRequestError,
  type EngineClient,
} from "@dohc/workspace-engine-client/daemon";
import type { SyncRelayStorage } from "./storage";
import { replayUnfinishedWrites } from "./accountChatWrites";
import { OPERATION_STALLED_KEEP_MS } from "./storage/operationRecords";
import {
  AUTOMATION_WORKSPACE_KEEP_AFTER_LEAVING_MS,
  AUTOMATION_WORKSPACE_LEAVE_AFTER_MS,
  type AutomationWorkspace,
  type CopyReason,
} from "./storage/automationWorkspaces";
import { deriveAutomationReplicaBearer } from "./automationReplicaCredential";
import {
  COULD_NOT_SEND,
  WORKSPACE_CHANGED,
  inspectOperations,
  publishOnce,
  pushQuotaExceeded,
  receiptReader,
  settleOperations,
  stallExpired,
  stallOperations,
  type ReceiptReader,
  type RefusalReason,
} from "./operationPublication";
import { observeRelayWrites } from "./relayWriteChanges";
import { ServiceOrdinaryReplication } from "./serviceOrdinaryReplication";
import { selfHostedLiveProfile } from "./selfHostLiveProfile";
import { childStderrLog, serverLogLine } from "./serverLogWords";

/** One workspace this server keeps a replica of, open in its engine. */
export interface AutomationReplica {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly incarnation: number;
  /** Why the server keeps this copy, as its row said at the last pass. */
  readonly reasons: readonly CopyReason[];
  /** Relay log head covered by the last completed sync. */
  readonly pulledHead: number;
  /**
   * Whether the copy holds pulled work it has yet to apply, as of its last
   * pull: a later one can then change its files with nothing new in the log.
   */
  readonly holdsWork: boolean;
  /** When this incarnation began: its schedules start after it. */
  readonly startedAtMs: number;
  /** The replica's workspace folder. Only the engine writes it. */
  readonly root: string;
  /** Beside the folder, outside it: where the executor keeps its runs. */
  readonly metadataDir: string;
  readonly client: EngineClient;
  /** The engine's handle for the open workspace. */
  readonly workspace: string;
  /** Aborts when the replica closes or its engine exits. */
  readonly signal: AbortSignal;
  nextRequestId(): number;
  /** A copy pulling past a quota failure must sync fully before hosting automations. */
  readonly waitingForPush?: boolean;
  /** Only an owner phone read can use a completed pull when storage blocked the push. */
  sync(signal?: AbortSignal, purpose?: "phone-read"): Promise<void>;
  busy(): boolean;
  /**
   * One bounded sync, queued behind the one running: pushes, then pulls, a
   * pass's rounds at most. Answers whether it caught up. Never call it from
   * inside a sync callback, which holds the lane it waits for.
   */
  step(signal?: AbortSignal): Promise<boolean>;
  /** Serializes record draft preparation and delivery without delaying ordinary sync. */
  withRecordWork<T>(work: () => Promise<T>): Promise<T>;
  /** Serializes a brief engine mutation with the sync lane so background pulls cannot interleave. */
  withSyncPaused?<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** Whether `value` is exactly an HTTPS origin, such as `https://relay.example.com`, which the copies sync with. */
export function isPublicHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}

const REQUEST_DEADLINE_MS = 30_000;

function requester(nextRequestId: () => number) {
  return async (
    engineClient: EngineClient,
    method: string,
    params: { [key: string]: JsonValue },
    workspace?: string,
  ) => {
    const response = await engineClient.sendRequest({
      id: nextRequestId(),
      method,
      params,
      ...(workspace ? { workspace } : {}),
      deadlineMs: REQUEST_DEADLINE_MS,
    });
    return response.result;
  };
}

// A pass pushes and pulls each copy at most this many rounds, so one busy
// workspace cannot hold the pass; the next pass carries on where it stopped.
const ROUNDS_PER_PASS = 4;
// A copy that failed this many times in a row, with no page of the workspace kept between, is not filling.
const FAILURES_WHILE_FILLING = 5;
// Failures older than this say nothing about a fill that runs now.
const FAILURES_FORGOTTEN_MS = 2 * 60_000;
const RETRY_FIRST_MS = 2_000;
const RETRY_MAX_MS = 60_000;
// A busy engine asks a copy to try again after a backoff, as when every copy
// catches up at startup, and a retry recovers. Like the executor's own sync,
// a copy reports that answer only once it comes back this many times in a row.
const BUSY_REFUSALS_REPORTED = 3;
// The longest a deadline timer waits before it looks again.
const DEADLINE_MAX_WAIT_MS = 24 * 60 * 60 * 1000;
// A copy with unsent phone writes tries to publish them this soon, then less
// often up to the most, even when nothing new reached the relay.
const PUBLICATION_RETRY_FIRST_MS = 2_000;
const PUBLICATION_RETRY_MAX_MS = 5 * 60_000;
// A stalled write may still publish, so its copy keeps trying, more slowly.
const PUBLICATION_STALLED_RETRY_MS = 30 * 60_000;
// A copy whose receipts can't be read this many times in a row stalls its writes.
const PUBLICATION_QUERY_FAILURES = 5;
// A copy whose overdue phone writes couldn't settle tries again this long after, doubling up to the most.
const SETTLEMENT_RETRY_FIRST_MS = 60_000;
const SETTLEMENT_RETRY_MAX_MS = 60 * 60_000;

/**
 * Keeps one engine replica per workspace whose automations this server runs
 * or whose owner's account reads it, in one engine daemon of its own. The
 * live host's engine serves browsers and restarts when its documents change,
 * so it never runs automations.
 *
 * `wanted` names the workspaces that need a replica now, with why. Each
 * joins through ordinary replication as the workspace owner, with a
 * credential derived for that replica alone. A relay write that reaches a
 * replica's workspace pulls it; nothing polls. A replica no longer wanted
 * leaves after a day. One automations kept stays on disk after that for Undo
 * and run history until its retention ends. One only the account kept closes
 * as soon as nothing wants it, so idle copies hold no engine, and its folder
 * goes when it leaves.
 */
export async function startAutomationReplicas(options: {
  storage: SyncRelayStorage;
  /** A folder of the deployment's own, on persistent storage. */
  root: string;
  engineExecutable: string;
  /** The relay's public HTTPS origin, which the engine reaches it at. */
  relayOrigin: string;
  /** No copy opens or syncs before this resolves, so none calls the relay before its public origin serves it. */
  relayAnswers?: PromiseLike<void>;
  key: Uint8Array;
  namespace: string;
  wanted(): ReadonlyMap<string, readonly CopyReason[]>;
  holdOnly?(workspaceId: string): boolean;
  nowMs?(): number;
  /** A replica opened or closed, or the reasons its row keeps it for changed. */
  onChanged?(workspaceId: string): void;
  /** A replica caught up with the relay for the first time since it opened. */
  onFilled?(workspaceId: string): void;
  /** The engine announced something, such as an automation claim, for a workspace it names. */
  onEngineEvent?(event: Event): void;
  /** A pull wrote these paths into a replica. */
  onPulled?(workspaceId: string, paths: readonly string[]): void;
  /** Refresh accepted live records before their ordinary artifacts are pulled. */
  onBeforeSync?(workspaceId: string): Promise<void>;
  /** A pass ran to its end. A workspace that failed in it is in failedSyncs. */
  onReconciled?(): void;
  /** A pass failed, or one workspace in it did (`workspaceId` names it). */
  onError?(error: unknown, workspaceId?: string): void;
}) {
  const { storage } = options;
  const nowMs = options.nowMs ?? Date.now;
  if (!isPublicHttpsOrigin(options.relayOrigin))
    throw new Error("Automation replicas need the relay's public HTTPS origin.");
  const relay = new URL(options.relayOrigin);
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, storage.unavailable]);
  const replicas = new Map<
    string,
    AutomationReplica & {
      close(): Promise<void>;
      pulledHead: number;
      /** It caught up with the relay since it opened. An empty workspace's pulledHead stays 0. */
      filled: boolean;
      holdsWork: boolean;
      reasons: readonly CopyReason[];
      /**
       * Replays the copy's unfinished phone writes once, after any step caught it up, whoever made the step.
       * Answers `idle` with nothing to do, `replayed`, or `owed` when a replay failed and a later pass tries
       * again. Call it outside the sync lane.
       */
      caughtUp(): Promise<"idle" | "replayed" | "owed">;
    }
  >();
  // Replicas an engine exit is closing, until their close settles. One that
  // failed stays for close() to report.
  const retiring = new Set<Promise<void>>();
  let client: { engine: EngineClient; exited: AbortController } | undefined;
  let starting: Promise<{ engine: EngineClient; exited: AbortController }> | undefined;
  let requestId = 0;
  const nextRequestId = () => ++requestId;
  const request = requester(nextRequestId);
  // A pass asked for, with the delay before it. The first one asked for keeps its delay.
  const wakes = Effect.runSync(Queue.dropping<number>(1));
  // Open while no pass is asked for, waiting, running, or retrying.
  const idle = Latch.makeUnsafe(false);
  let retryMs = RETRY_FIRST_MS;
  let reconciled = false;
  // The last try to start the engine failed, or the passes stopped.
  let engineFailed = false;
  // The workspaces whose part of the last pass failed, with why.
  const failedSyncs = new Map<string, unknown>();
  // How many busy answers in a row each workspace in failedSyncs got.
  const busyRefusals = new Map<string, number>();
  // How many times in a row each workspace's copy failed since it last kept a page. A busy engine is no failure here.
  const failuresSincePage = new Map<string, { count: number; at: number }>();
  const recentFailures = (workspaceId: string) => {
    const failures = failuresSincePage.get(workspaceId);
    return failures && performance.now() - failures.at < FAILURES_FORGOTTEN_MS ? failures.count : 0;
  };
  const failedToFill = (workspaceId: string, error: unknown) => {
    if (!isBusy(error))
      failuresSincePage.set(workspaceId, {
        count: recentFailures(workspaceId) + 1,
        at: performance.now(),
      });
  };
  // Sync failures wait on elapsed time, independently of retention's nowMs clock.
  const syncRetries = new Map<string, { at: number; delay: number; incarnation: number }>();
  let relayAnswered = options.relayAnswers === undefined;
  const canSync = (workspaceId: string) =>
    relayAnswered && (syncRetries.get(workspaceId)?.at ?? 0) <= performance.now();
  // When each copy with unsent phone writes tries next, on the same clock,
  // the wait before it, and how many reads of its receipts failed in a row.
  const publicationRetries = new Map<string, { at: number; delay: number; failures: number }>();
  // When each copy whose overdue phone writes couldn't settle tries again, on nowMs's clock, and the wait before it.
  // Only a settlement that succeeds clears it; a sync that succeeds doesn't.
  const settlementRetries = new Map<string, { at: number; delay: number }>();

  const folderOf = (workspaceId: string) =>
    replicaFolder(options.root, options.namespace, workspaceId);
  // The workspace ids whose folders the last sweep kept.
  let swept: string | null = null;
  // Folders whose receipts were read but whose engine handle didn't close,
  // by folder. Each stays until its handle closes, so nothing removes a
  // folder the engine may still hold open.
  const heldOpen = new Map<string, Set<{ engine: EngineClient; handle: string }>>();

  /**
   * Closes the handles a read left open in `folder`. One its engine no
   * longer has, after an exit or a close whose answer was lost, is closed
   * already. Throws when one still won't close, so the caller keeps the
   * folder and its failure retries.
   */
  async function closeHeld(folder: string): Promise<void> {
    const held = heldOpen.get(folder);
    if (held === undefined) return;
    for (const entry of [...held]) {
      if (client?.engine === entry.engine && !client.exited.signal.aborted) {
        try {
          await request(entry.engine, "workspace.close", {}, entry.handle);
        } catch (error) {
          if (
            !(
              error instanceof EngineRequestError &&
              error.wireError?.code === "WORKSPACE_UNAVAILABLE"
            )
          )
            throw error;
        }
      }
      held.delete(entry);
    }
    heldOpen.delete(folder);
  }

  function engine(): Promise<{ engine: EngineClient; exited: AbortController }> {
    if (client && !client.exited.signal.aborted) return Promise.resolve(client);
    starting ??= (async () => {
      const exited = new AbortController();
      const started = await spawnEngine(options.engineExecutable, configPath, signal, () => {
        exited.abort();
        // Every replica opened in it is gone; the next pass opens them again.
        for (const replica of [...replicas.values()]) {
          if (replica.client !== started) continue;
          const closing = replica.close();
          retiring.add(closing);
          closing.then(
            () => retiring.delete(closing),
            () => {},
          );
        }
        schedule(RETRY_FIRST_MS);
      });
      if (options.onEngineEvent) started.onEvent(options.onEngineEvent);
      client = { engine: started, exited };
      return client;
    })().finally(() => {
      starting = undefined;
    });
    return starting;
  }

  const logHead = (workspaceId: string) => storage.automationWorkspaceLogHead(workspaceId);

  const unfinishedIncarnations = (workspaceId: string) =>
    new Set(
      storage.listUnfinishedAccountOperations({ workspaceId }).map((record) => record.incarnation),
    );

  // The workspaces whose oldest unfinished phone write stayed unknown for OPERATION_STALLED_KEEP_MS past its active time.
  const overdueCopies = () =>
    storage
      .unfinishedOperationActiveEnds()
      .filter(({ activeUntilMs }) => nowMs() >= activeUntilMs + OPERATION_STALLED_KEEP_MS)
      .map(({ workspaceId }) => workspaceId);

  /**
   * Settles the phone's unfinished writes in one incarnation's folder before
   * the folder goes. The copy is closed first, so nothing pushes after the
   * receipts are read: they are read from the folder, opened for that alone.
   * Throws when they couldn't be read. Retirement and the orphan sweep then
   * keep the folder for the retry; account deletion reports it and removes
   * the folder anyway.
   */
  async function settleCopy(
    workspaceId: string,
    incarnation: number,
    reason: RefusalReason,
  ): Promise<void> {
    const records = storage.listUnfinishedAccountOperations({ workspaceId, incarnation });
    if (records.length === 0) return;
    if (replicas.get(workspaceId)?.incarnation === incarnation)
      throw new Error("A copy's phone writes settle only once it is closed.");
    const home = join(folderOf(workspaceId), String(incarnation));
    if (!(await pathExists(home))) await settleOperations(storage, records, null, reason, nowMs());
    else {
      const reader = (await engine()).engine;
      // A handle the read left open keeps the folder until a removal path closes it.
      await readFolder(
        reader,
        nextRequestId,
        join(home, "workspace"),
        workspaceId,
        (read) =>
          settleOperations(storage, records, read, reason, nowMs(), () => markSettled(home)),
        (handle) => {
          const held =
            heldOpen.get(folderOf(workspaceId)) ??
            new Set<{ engine: EngineClient; handle: string }>();
          held.add({ engine: reader, handle });
          heldOpen.set(folderOf(workspaceId), held);
        },
      );
    }
    storage.restorePublicationReasons();
  }

  // Every incarnation's writes, each tried, the first failure thrown after.
  // Those of an earlier incarnation, whose identity is gone, answer that the workspace changed.
  async function settleWorkspace(workspaceId: string, reason: RefusalReason): Promise<void> {
    const incarnations = unfinishedIncarnations(workspaceId);
    if (incarnations.size === 0) return;
    const current = storage
      .listAutomationWorkspaces()
      .find((row) => row.workspaceId === workspaceId)?.incarnation;
    let failed: { error: unknown } | null = null;
    for (const incarnation of incarnations) {
      try {
        await settleCopy(
          workspaceId,
          incarnation,
          current === undefined || incarnation === current ? reason : WORKSPACE_CHANGED,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        failed ??= { error };
      }
    }
    if (failed) throw failed.error;
  }

  /**
   * After a sync of a copy failed, its phone writes are judged by their
   * receipts anyway, as the relay may hold what a step pushed before it
   * failed, and they stall past their active time or on a whole-push
   * rejection. Nothing it finds fails the sync more.
   */
  async function inspectAfterFailure(
    engineClient: EngineClient,
    handle: string,
    workspaceId: string,
    incarnation: number,
    syncError: unknown,
  ): Promise<void> {
    const records = storage.listUnfinishedAccountOperations({ workspaceId, incarnation });
    if (records.length === 0 || signal.aborted) return;
    try {
      await inspectOperations(
        storage,
        workspaceId,
        receiptReader({ client: engineClient, nextRequestId }, handle),
        records,
        nowMs,
        syncError,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      observe(() => options.onError?.(error, workspaceId));
    }
  }

  // A pass's step of an open copy. A failure keeps its retry, after its phone writes were looked at.
  async function stepOf(replica: AutomationReplica): Promise<void> {
    try {
      if (!(await replica.step())) schedule();
    } catch (error) {
      if (!replica.signal.aborted)
        await inspectAfterFailure(
          replica.client,
          replica.workspace,
          replica.workspaceId,
          replica.incarnation,
          error,
        );
      throw error;
    }
  }

  /**
   * One attempt to publish an open copy's unsent phone writes, when it is
   * due. The next comes sooner while they are active, and slowly once every
   * one is stalled. Receipts that keep failing to read stall the writes.
   */
  async function publish(replica: AutomationReplica): Promise<void> {
    const { workspaceId, incarnation } = replica;
    const records = storage.listUnfinishedAccountOperations({ workspaceId, incarnation });
    const previous = publicationRetries.get(workspaceId);
    if (records.length === 0) {
      publicationRetries.delete(workspaceId);
      return;
    }
    let read = false;
    try {
      read = (await publishOnce(storage, replica, records, nowMs)).inspected !== null;
    } catch (error) {
      if (signal.aborted) throw error;
      observe(() => options.onError?.(error, workspaceId));
    }
    const failures = read ? 0 : (previous?.failures ?? 0) + 1;
    if (failures >= PUBLICATION_QUERY_FAILURES) stallOperations(storage, records, nowMs());
    const left = storage.listUnfinishedAccountOperations({ workspaceId, incarnation });
    if (left.length === 0 || !replicas.has(workspaceId)) {
      publicationRetries.delete(workspaceId);
      return;
    }
    const delay = left.every((record) => record.stage === "stalled")
      ? PUBLICATION_STALLED_RETRY_MS
      : Math.min(
          previous ? previous.delay * 2 : PUBLICATION_RETRY_FIRST_MS,
          PUBLICATION_RETRY_MAX_MS,
        );
    publicationRetries.set(workspaceId, { at: performance.now() + delay, delay, failures });
  }

  let runningPass: Promise<boolean> | undefined;
  async function open(row: AutomationWorkspace): Promise<void> {
    if (workspaceIsDeleted(storage, row.workspaceId)) return;
    const folder = folderOf(row.workspaceId);
    const home = join(folder, String(row.incarnation));
    const root = join(home, "workspace"),
      metadataDir = join(home, "metadata");
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(metadataDir, { recursive: true, mode: 0o700 });
    // An earlier incarnation's replica belongs to an identity that is gone.
    // The phone's writes in it settle before its folder goes, and before this
    // one publishes anything.
    for (const incarnation of unfinishedIncarnations(row.workspaceId)) {
      if (incarnation !== row.incarnation)
        await settleCopy(row.workspaceId, incarnation, WORKSPACE_CHANGED);
    }
    await closeHeld(folder);
    for (const entry of await readdir(folder)) {
      if (entry !== String(row.incarnation)) await discard(join(folder, entry));
    }
    const { engine: engineClient, exited } = await engine();
    const bearerToken = deriveAutomationReplicaBearer(row, {
      key: options.key,
      namespace: options.namespace,
    });
    // Nothing watches the replica's folder, so the engine keeps its Collections current itself.
    const opened = (await request(engineClient, "workspace.open", {
      rootDir: root,
      workspaceId: row.workspaceId,
      captureMode: "none",
      reconcileCollections: true,
      recoverRunningDispatches: false,
      relay: { baseUrl: relay.origin, bearerToken },
    })) as { workspace?: unknown } | null;
    if (typeof opened?.workspace !== "string" || !opened.workspace)
      throw new Error("The engine did not open the automation replica.");
    const handle = opened.workspace;
    // The copy reads by its owner's account. No person reads on it, so its
    // local counts seed nothing. Until this succeeds, reads keep local counts.
    try {
      await request(
        engineClient,
        "chats.readState.seedAccount",
        { accountUserId: row.ownerUserId, seedLocal: false },
        handle,
      );
    } catch (error) {
      observe(() => options.onError?.(error, row.workspaceId));
    }
    const closed = new AbortController();
    const release = async () => {
      closed.abort();
      if (!exited.signal.aborted)
        await request(engineClient, "workspace.close", {}, handle).catch(() => undefined);
    };
    const replicaSignal = AbortSignal.any([signal, exited.signal, closed.signal]);
    const current = () => {
      if (storage.currentAutomationWorkspace(row.workspaceId)?.incarnation !== row.incarnation) {
        throw new Error("This server's replica of the workspace was replaced.");
      }
    };
    const replication = new ServiceOrdinaryReplication(
      {
        client: engineClient,
        workspace: handle,
        workspaceId: row.workspaceId,
        nextRequestId,
        deadlineMs: REQUEST_DEADLINE_MS,
        signal: replicaSignal,
        assertCurrent: current,
      },
      {
        relay: { baseUrl: relay.origin, bearerToken },
        identity: {
          kind: "join",
          replicationEpoch: row.replicationEpoch,
          streamIdentity: row.streamIdentity,
        },
        maxPagesPerPull: 8,
      },
    );
    let recordChain: Promise<unknown> = Promise.resolve();
    let syncChain: Promise<unknown> = Promise.resolve();
    const withRecordWork = <T>(work: () => Promise<T>): Promise<T> => {
      const run = recordChain.then(() => {
        replicaSignal.throwIfAborted();
        current();
        return work();
      });
      recordChain = run.catch(() => undefined);
      return run;
    };
    const withSyncPaused = <T>(work: () => Promise<T>, callerSignal?: AbortSignal): Promise<T> => {
      if (callerSignal?.aborted) return Promise.reject(callerSignal.reason);
      let started = false;
      const run = syncChain.then(() => {
        replicaSignal.throwIfAborted();
        callerSignal?.throwIfAborted();
        current();
        started = true;
        return work();
      });
      syncChain = run.catch(() => undefined);
      if (callerSignal === undefined) return run;
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          if (!started) reject(callerSignal.reason);
        };
        callerSignal.addEventListener("abort", onAbort, { once: true });
        void run.then(
          (value) => {
            callerSignal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error) => {
            callerSignal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    };
    let closing: Promise<void> | undefined;
    // The phone's writes whose engine stages a crash or a lost answer left unwritten replay from their stored
    // commands once, after a step caught the copy up: a target is judged by the relay's current state, not by
    // what the folder held when it last closed. Any step or sync can catch it up: open's, the pass's, publication's,
    // or a request's. Open replays at once; otherwise the next pass does, outside the sync lane, which a request
    // holding a write's lock may be waiting on, and before that pass's publication pushes.
    let pulledCurrent = false;
    let replayAsked = false;
    // Every sync or step adds one as it starts, so a replay can tell one started while it ran.
    let syncGeneration = 0;
    let replayed = false;
    const caughtUp = async (): Promise<"idle" | "replayed" | "owed"> => {
      if (replayed) return "idle";
      // A copy behind the relay, syncing now and maybe not pulled yet, or with relay rows past what it pulled, waits:
      // the next sync that catches it up asks for the pass that replays.
      if (!pulledCurrent || running > 0 || logHead(row.workspaceId) > replica.pulledHead) {
        replayAsked = false;
        return "idle";
      }
      // Only a replay that finished is done; one that failed stays owed for a later pass. Just before each stage, the
      // copy must be as current as now: no sync started since, none running, and nothing new at the relay.
      const generation = syncGeneration;
      const stillCurrent = () =>
        generation === syncGeneration &&
        running === 0 &&
        logHead(row.workspaceId) <= replica.pulledHead;
      replayed = await replayUnfinishedWrites({
        storage,
        copy: replica,
        nowMs,
        current: stillCurrent,
        records: storage.listUnfinishedAccountOperations({
          workspaceId: row.workspaceId,
          incarnation: row.incarnation,
        }),
        onError: (error) => observe(() => options.onError?.(error, row.workspaceId)),
      });
      return replayed ? "replayed" : "owed";
    };
    // Pushes, then pulls, each for at most `rounds`, so a copy that always
    // has more to push still pulls. Answers whether it caught up.
    let running = 0;
    const syncRounds = (
      rounds: number,
      callerSignal?: AbortSignal,
      purpose?: "phone-read",
    ): Promise<boolean> => {
      if (callerSignal?.aborted) return Promise.reject(callerSignal.reason);
      running += 1;
      syncGeneration += 1;
      pulledCurrent = false;
      let readAfterQuota: EngineRequestError | undefined;
      const run = syncChain.then(async () => {
        replicaSignal.throwIfAborted();
        callerSignal?.throwIfAborted();
        current();
        // Live record refresh has its own retry lane; failure never skips sync.
        try {
          await options.onBeforeSync?.(row.workspaceId);
        } catch (error) {
          observe(() => options.onError?.(error, row.workspaceId));
        }
        const head = logHead(row.workspaceId);
        let pushMore = true,
          pullMore = true,
          applied = 0;
        // A running executor reacts to every applied page. Never advance its inputs
        // past a failed push. An account copy can still receive the owner's changes.
        const canPullForPhone = () =>
          replica.reasons.some((reason) => reason === "account" || reason === "publication") &&
          (!replica.reasons.includes("automation") ||
            replica.waitingForPush ||
            !replicas.has(row.workspaceId));
        let quota: EngineRequestError | undefined;
        const push = async () => {
          try {
            for (let round = 0; pushMore && round < rounds; round++)
              pushMore = (await replication.push(callerSignal)).hasMore;
          } catch (error) {
            if (!pushQuotaExceeded(error) || !canPullForPhone()) throw error;
            // The workspace can start requesting an executor while the pull is in flight.
            replica.waitingForPush = true;
            quota = error;
          }
        };
        await push();
        // Each committed page is heard at once, so a later page that fails loses nothing already applied.
        try {
          for (let round = 0; pullMore && round < rounds; round++) {
            // A page with no file paths can still carry Group messages.
            pullMore = (
              await replication.pull(callerSignal, (page) => {
                replica.holdsWork = page.holdsWork;
                failuresSincePage.delete(row.workspaceId);
                applied += page.applied;
                options.onPulled?.(row.workspaceId, page.changedPaths);
              })
            ).hasMore;
          }
        } catch (error) {
          // A failed inbound read must not turn a quota-blocked write into a final refusal.
          if (!quota || purpose === "phone-read" || !replicas.has(row.workspaceId)) throw error;
          replicaSignal.throwIfAborted();
          callerSignal?.throwIfAborted();
          current();
          throw quota;
        }
        // What it applied can make the copy save a file of its own, as one that keeps a late edit of a replaced note.
        // The relay hears of it now, not at the next sync, so a phone that keeps its file list misses nothing.
        if (applied > 0 && !quota) {
          pushMore = true;
          await push();
        }
        if (!quota) {
          syncRetries.delete(row.workspaceId);
          failedSyncs.delete(row.workspaceId);
          busyRefusals.delete(row.workspaceId);
        } else current();
        // A copy left with more to pull is behind the relay, so it replays nothing until a sync catches it up.
        if ((!quota && pushMore) || pullMore) {
          replayAsked = false;
          if (quota) throw quota;
          return false;
        }
        if (!quota) replica.pulledHead = Math.max(replica.pulledHead, head);
        if (!replica.filled) {
          replica.filled = true;
          options.onFilled?.(row.workspaceId);
        }
        // Only this read can use the completed pull. Preserve the failure for retry,
        // ordinary sync, and replay, including when the second push hit the limit.
        if (quota) {
          readAfterQuota = quota;
          throw quota;
        }
        if (replica.waitingForPush) {
          replica.waitingForPush = false;
          options.onChanged?.(row.workspaceId);
        }
        // The first sync that catches a registered copy up since it fell behind, such as a request's, asks for the pass
        // that replays its writes. A replay that fails after that waits for the pass's own retry.
        if (!replayed && !replayAsked && replicas.get(row.workspaceId) === replica) {
          replayAsked = true;
          schedule();
        }
        pulledCurrent = true;
        return true;
      });
      // Writes that landed while it ran, and that a pass skipped for it, get
      // their pass once it succeeds. A failure is left to the retry delay.
      void run.then(
        () => {
          running -= 1;
          if (
            running === 0 &&
            !closed.signal.aborted &&
            logHead(row.workspaceId) > replica.pulledHead
          )
            schedule();
        },
        () => {
          running -= 1;
        },
      );
      syncChain = run.catch((error: unknown) => {
        // So is one whose sync failed or was given up partway.
        replayAsked = false;
        // A caller that gave up, as at a request's deadline, leaves the copy's sync as it was.
        if (!replicaSignal.aborted && !callerSignal?.aborted) {
          failedSyncs.set(row.workspaceId, error);
          failedToFill(row.workspaceId, error);
          const previous = syncRetries.get(row.workspaceId);
          const delay = previous ? Math.min(previous.delay * 2, RETRY_MAX_MS) : RETRY_FIRST_MS;
          syncRetries.set(row.workspaceId, {
            at: performance.now() + delay,
            delay,
            incarnation: row.incarnation,
          });
          // Wake promptly to arm this retry without delaying work for other workspaces.
          schedule();
        }
      });
      const result = callerSignal === undefined ? run : untilAborted(run, callerSignal);
      return purpose === "phone-read"
        ? result.catch((error: unknown) => {
            if (readAfterQuota && error === readAfterQuota) return true;
            throw error;
          })
        : result;
    };
    const replica = {
      workspaceId: row.workspaceId,
      ownerUserId: row.ownerUserId,
      incarnation: row.incarnation,
      reasons: row.reasons,
      startedAtMs: row.startedAtMs,
      root,
      metadataDir,
      client: engineClient,
      workspace: handle,
      signal: replicaSignal,
      nextRequestId,
      pulledHead: 0,
      filled: false,
      waitingForPush: false,
      holdsWork: true,
      withRecordWork,
      withSyncPaused,
      sync(callerSignal?: AbortSignal, purpose?: "phone-read"): Promise<void> {
        return syncRounds(Number.POSITIVE_INFINITY, callerSignal, purpose).then(() => undefined);
      },
      step(callerSignal?: AbortSignal): Promise<boolean> {
        return syncRounds(ROUNDS_PER_PASS, callerSignal);
      },
      /** A sync is running or queued: it makes progress without the pass. */
      busy(): boolean {
        return running > 0;
      },
      caughtUp,
      /** Every caller waits for the same close, which waits for the sync running in it. */
      close(): Promise<void> {
        return (closing ??= (async () => {
          replicas.delete(row.workspaceId);
          failedSyncs.delete(row.workspaceId);
          busyRefusals.delete(row.workspaceId);
          syncRetries.delete(row.workspaceId);
          publicationRetries.delete(row.workspaceId);
          closed.abort();
          await Promise.all([recordChain, syncChain]);
          await release();
          options.onChanged?.(row.workspaceId);
        })());
      },
    };
    try {
      // A pulled moment lands in the main version, as on a computer that joins.
      await request(engineClient, "versions.ensureMain", { workspaceId: row.workspaceId }, handle);
      // A copy with a long history catches up over several passes, after the others. Once caught up, before
      // any request can use it, its phone writes' unwritten stages replay.
      if (await replica.step()) await caughtUp();
      else schedule();
    } catch (error) {
      // Its phone writes are looked at before the handle goes, as after any failed sync.
      if (!replicaSignal.aborted)
        await inspectAfterFailure(engineClient, handle, row.workspaceId, row.incarnation, error);
      // Keep a quota-blocked phone copy, still filling if it exhausted this pass's pull budget.
      if (replicaSignal.aborted || !replica.waitingForPush || !pushQuotaExceeded(error)) {
        await release();
        throw error;
      }
    }
    if (workspaceIsDeleted(storage, row.workspaceId)) {
      await release();
      return;
    }
    replicas.set(row.workspaceId, replica);
    options.onChanged?.(row.workspaceId);
  }

  /**
   * Runs one workspace's part of a pass. A failure is that workspace's
   * alone: it is kept in failedSyncs and reported, a busy answer only once it
   * repeats, and the pass goes on to the others, so one tenant cannot stop
   * another's copy, or keep a copy past its time. Answers whether it succeeded.
   * With `opens`, a failure leaves the copy unfilled. A sync that failed was counted as it did.
   */
  async function each(
    workspaceId: string,
    work: () => Promise<void>,
    opens = false,
  ): Promise<boolean> {
    signal.throwIfAborted();
    try {
      await work();
      if (syncRetries.has(workspaceId)) return canSync(workspaceId);
      failedSyncs.delete(workspaceId);
      busyRefusals.delete(workspaceId);
      return true;
    } catch (error) {
      if (signal.aborted) throw error;
      const retry = syncRetries.get(workspaceId);
      const now = performance.now();
      if (retry && retry.at <= now) {
        retry.delay = Math.min(retry.delay * 2, RETRY_MAX_MS);
        retry.at = now + retry.delay;
      }
      if (opens && failedSyncs.get(workspaceId) !== error) failedToFill(workspaceId, error);
      failedSyncs.set(workspaceId, error);
      const busy = isBusy(error);
      const refusals = busy ? (busyRefusals.get(workspaceId) ?? 0) + 1 : 0;
      busyRefusals.set(workspaceId, refusals);
      if (!busy || refusals >= BUSY_REFUSALS_REPORTED)
        observe(() => options.onError?.(error, workspaceId));
      return false;
    }
  }

  const eachOpened = (workspaceId: string, work: () => Promise<void>) =>
    each(workspaceId, work, true);

  // onError and onReconciled only observe: one that throws is logged, and the passes go on.
  function observe(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      try {
        console.error("[automation-replicas] A callback failed.", serverLogLine(error));
      } catch {
        /* Nothing is left to report it to. */
      }
    }
  }

  // Answers whether every workspace's part succeeded, and throws for a
  // failure that is no one workspace's, once every workspace had its turn.
  async function reconcile(): Promise<boolean> {
    let ok = true;
    let passFailure: unknown = null;
    try {
      await engine();
      engineFailed = false;
    } catch (error) {
      engineFailed = true;
      throw error;
    }
    // A phone write whose outcome stayed unknown this long past its active time ends with its copy's folder:
    // the copy closes and the folder settles, so nothing in it publishes again, and its unfinished writes are
    // refused. The marked folder then goes, as retirement or the next open removes a settled one, and a later
    // visit gets a fresh copy.
    // One whose settlement failed waits for its retry before its copy closes again.
    const overdue = new Set(overdueCopies());
    for (const workspaceId of [...settlementRetries.keys()])
      if (!overdue.has(workspaceId)) settlementRetries.delete(workspaceId);
    for (const workspaceId of overdue) {
      const retry = settlementRetries.get(workspaceId);
      if (retry !== undefined && retry.at > nowMs()) continue;
      ok =
        (await each(workspaceId, async () => {
          try {
            await replicas.get(workspaceId)?.close();
            await settleWorkspace(workspaceId, COULD_NOT_SEND);
            settlementRetries.delete(workspaceId);
          } catch (error) {
            const delay =
              retry === undefined
                ? SETTLEMENT_RETRY_FIRST_MS
                : Math.min(retry.delay * 2, SETTLEMENT_RETRY_MAX_MS);
            settlementRetries.set(workspaceId, { at: nowMs() + delay, delay });
            throw error;
          }
        })) && ok;
    }
    // A copy keeps the phone's unsent writes' reason exactly while they may still publish from it.
    storage.restorePublicationReasons();
    const publishing = new Set(storage.publishingCopies().map((copy) => copy.workspaceId));
    const wanted = new Map(
      [...options.wanted()].filter(([id]) => !workspaceIsDeleted(storage, id)),
    );
    for (const [workspaceId, reasons] of wanted) {
      ok =
        (await eachOpened(workspaceId, async () => {
          const row = storage.joinAutomationWorkspace({ workspaceId, nowMs: nowMs(), reasons });
          const retry = syncRetries.get(workspaceId);
          if (row === null || (retry && retry.incarnation !== row.incarnation))
            syncRetries.delete(workspaceId);
          const open_ = replicas.get(workspaceId);
          if (open_ && (row === null || open_.incarnation !== row.incarnation)) await open_.close();
          else if (open_ && row !== null && row.reasons.join() !== open_.reasons.join()) {
            // A copy the account opened that automations now need, or the reverse.
            open_.reasons = row.reasons;
            options.onChanged?.(workspaceId);
          }
          if (!canSync(workspaceId)) return;
          if (row !== null && !replicas.has(workspaceId) && !options.holdOnly?.(workspaceId)) {
            let opening: AutomationWorkspace | null = row;
            try {
              // The server lost this replica's folder, and its engine with it.
              // The phone's writes in that folder can never publish, and none replays in a new one.
              const home = join(folderOf(workspaceId), String(row.incarnation));
              if (!(await pathExists(home))) {
                await settleCopy(workspaceId, row.incarnation, COULD_NOT_SEND);
                opening = storage.replaceLostAutomationReplica({
                  workspaceId,
                  incarnation: row.incarnation,
                  nowMs: nowMs(),
                });
              } else if (await isSettled(home)) {
                // Settlement read this folder and made its writes final, but it stayed, as when its read's
                // handle didn't close: it is never opened for sync again. It goes, and the copy starts
                // over as if it were lost. Writes a crash left unrecorded after the read settle first.
                await settleCopy(workspaceId, row.incarnation, COULD_NOT_SEND);
                await closeHeld(folderOf(workspaceId));
                await discard(home);
                opening = storage.replaceLostAutomationReplica({
                  workspaceId,
                  incarnation: row.incarnation,
                  nowMs: nowMs(),
                });
              }
              if (opening !== null) await open(opening);
            } catch (error) {
              const incarnation = (opening ?? row).incarnation;
              if (!syncRetries.has(workspaceId)) {
                syncRetries.set(workspaceId, {
                  at: performance.now() + RETRY_FIRST_MS,
                  delay: RETRY_FIRST_MS,
                  incarnation,
                });
              }
              // A copy that can't open still stalls its phone writes past their active time.
              stallExpired(
                storage,
                storage.listUnfinishedAccountOperations({ workspaceId, incarnation }),
                nowMs(),
              );
              throw error;
            }
          } else if (
            row !== null &&
            failedSyncs.has(workspaceId) &&
            !options.holdOnly?.(workspaceId)
          ) {
            const retry = replicas.get(workspaceId)!;
            if (!retry.busy()) await stepOf(retry);
          }
        })) && ok;
    }
    for (const row of storage.listAutomationWorkspaces()) {
      if (workspaceIsDeleted(storage, row.workspaceId)) continue;
      if (wanted.has(row.workspaceId)) continue;
      syncRetries.delete(row.workspaceId);
      ok =
        (await each(row.workspaceId, async () => {
          // A visit admitted while this pass ran wants the copy again, so each
          // step asks once more just before it acts. The pass the visit asked
          // for joins the copy again.
          const unwanted = () => !options.wanted().has(row.workspaceId);
          if (!unwanted()) return;
          const close = async () => {
            if (unwanted()) await replicas.get(row.workspaceId)?.close();
          };
          // The copy closes first, so nothing pushes from it after its phone
          // writes' receipts are read. They settle from the closed folder before
          // it goes and before the row does, so a copy made again replays none
          // of them. A copy a visit wants again settles nothing and stays. One
          // whose receipts can't be read keeps the folder and the row, and its
          // failure retries the workspace.
          const retire = async () => {
            await close();
            if (!unwanted()) return;
            await settleWorkspace(row.workspaceId, COULD_NOT_SEND);
            // Settlement is final: the folder's unsent writes now answer refused, so it must not
            // publish again. A visit admitted meanwhile gets a copy joined anew.
            await closeHeld(folderOf(row.workspaceId));
            await discard(folderOf(row.workspaceId));
            storage.forgetAutomationWorkspace({
              workspaceId: row.workspaceId,
              incarnation: row.incarnation,
            });
          };
          const kept = row.reasons.includes("automation");
          // Phone writes that may still publish keep the copy's folder and
          // credential, past the places it has now, until they settle.
          if (publishing.has(row.workspaceId)) {
            await close();
          } else if (row.reasons.length === 0) {
            await retire();
          } else if (row.leftAtMs === null) {
            const left = storage.unwantAutomationWorkspace({
              workspaceId: row.workspaceId,
              nowMs: nowMs(),
            });
            if (left && !kept) await retire();
            else if (left || !kept) await close();
          } else if (
            !kept ||
            nowMs() - row.leftAtMs >= AUTOMATION_WORKSPACE_KEEP_AFTER_LEAVING_MS
          ) {
            await retire();
          } else {
            // A copy an owner's action opened again leaves once the action ends.
            await close();
          }
        })) && ok;
    }
    // A replica whose row is gone, as when its workspace was deleted, closes,
    // and its folder goes too.
    const rows = storage.listAutomationWorkspaces();
    const rowIds = new Set(rows.map((row) => row.workspaceId));
    for (const replica of [...replicas.values()]) {
      if (!rowIds.has(replica.workspaceId)) {
        ok =
          (await each(replica.workspaceId, async () => {
            await replica.close();
            await settleWorkspace(replica.workspaceId, COULD_NOT_SEND);
          })) && ok;
      }
    }
    for (const workspaceId of [...failedSyncs.keys()])
      if (!rowIds.has(workspaceId) && !wanted.has(workspaceId)) {
        failedSyncs.delete(workspaceId);
        busyRefusals.delete(workspaceId);
        syncRetries.delete(workspaceId);
      }
    for (const workspaceId of failuresSincePage.keys())
      if (recentFailures(workspaceId) === 0) failuresSincePage.delete(workspaceId);
    // A folder no row names may still hold phone writes to settle.
    const unsettled = new Map(
      storage
        .listUnfinishedOperationCopies()
        .filter((copy) => !rowIds.has(copy.workspaceId))
        .map((copy) => [folderOf(copy.workspaceId), copy.workspaceId]),
    );
    const kept = JSON.stringify([rows.map((row) => row.workspaceId), [...unsettled.values()]]);
    if (kept !== swept) {
      const folders = new Set(rows.map((row) => folderOf(row.workspaceId)));
      let swept_ = true;
      for (const entry of await readdir(options.root)) {
        const path = join(options.root, entry);
        // The daemon needs this configuration again after an engine exit.
        if (path === configPath || folders.has(path)) continue;
        const holder = unsettled.get(path);
        try {
          // Its phone writes settle first. A failure keeps the folder and fails the pass, which retries after its delay.
          if (holder !== undefined) await settleWorkspace(holder, COULD_NOT_SEND);
          await closeHeld(path);
          await discard(path);
        } catch (error) {
          // A folder no row names is no one workspace's: the pass fails as a whole, after the others had their turn.
          if (signal.aborted) throw error;
          passFailure ??= error;
          swept_ = false;
        }
      }
      if (swept_) swept = kept;
    }
    // Pull each wanted replica whose workspace changed at the relay since its
    // last pull. One waiting to leave pulls no more.
    for (const replica of [...replicas.values()]) {
      if (
        !wanted.has(replica.workspaceId) ||
        options.holdOnly?.(replica.workspaceId) ||
        logHead(replica.workspaceId) <= replica.pulledHead
      )
        continue;
      // A copy already syncing gets there on its own; waiting on it would hold the pass.
      // Failed syncs retry in the next pass, even if their delay ended during this one.
      if (replica.busy() || failedSyncs.has(replica.workspaceId)) continue;
      // A copy with more to sync goes on in the next pass, after the others.
      ok = (await each(replica.workspaceId, () => stepOf(replica))) && ok;
    }
    // A copy with unsent phone writes pushes them and checks what the relay
    // accepted, even when nothing new reached the relay.
    // A replay makes the copy's publication due at once, so what it wrote pushes in this pass or the next. One
    // still owed fails the pass, whose retry, with its backoff, tries again.
    const replay = async (
      replica: AutomationReplica & { caughtUp(): Promise<"idle" | "replayed" | "owed"> },
    ) => {
      const state = await replica.caughtUp().catch((error: unknown) => {
        observe(() => options.onError?.(error, replica.workspaceId));
        return "owed" as const;
      });
      if (state === "owed") ok = false;
      const retry = publicationRetries.get(replica.workspaceId);
      if (state === "replayed" && retry) retry.at = performance.now();
      return state;
    };
    for (const replica of [...replicas.values()]) {
      const { workspaceId } = replica;
      if (options.holdOnly?.(workspaceId)) continue;
      // Whichever step or sync caught the copy up, its owed replay runs here, outside the sync lane, before publication pushes.
      await replay(replica);
      if (!publishing.has(workspaceId) || !wanted.has(workspaceId)) {
        publicationRetries.delete(workspaceId);
        continue;
      }
      const retry = publicationRetries.get(workspaceId);
      const now = performance.now();
      if (replica.busy() || failedSyncs.has(workspaceId)) {
        // A copy syncing now, or waiting to retry its sync, tries after that.
        if (!retry || retry.at <= now) {
          publicationRetries.set(workspaceId, {
            at: Math.max(now + PUBLICATION_RETRY_FIRST_MS, syncRetries.get(workspaceId)?.at ?? 0),
            delay: retry?.delay ?? PUBLICATION_RETRY_FIRST_MS,
            failures: retry?.failures ?? 0,
          });
        }
        continue;
      }
      if ((retry?.at ?? 0) > now) continue;
      await publish(replica);
      // Publication's own step may have finished catching the copy up. What that replays pushes in the next pass.
      if ((await replay(replica)) === "replayed") schedule();
    }
    if (passFailure !== null) throw passFailure;
    return ok;
  }

  // An unref'd wait, so a pending one never holds the process open.
  const sleep = (ms: number) =>
    Effect.callback<void>((resume) => {
      const timer = setTimeout(() => resume(Effect.void), ms);
      timer.unref();
      return Effect.sync(() => clearTimeout(timer));
    });

  function schedule(delayMs = 100): void {
    if (signal.aborted) return;
    idle.closeUnsafe();
    Queue.offerUnsafe(wakes, delayMs);
  }

  // The next pass asked for, after its delay. Until one is, the replicas are settled.
  const asked = Effect.suspend(() => {
    if (Queue.sizeUnsafe(wakes) === 0) idle.openUnsafe();
    return Queue.take(wakes);
  }).pipe(Effect.flatMap(sleep));

  // A replica leaves, or goes, at a time and not after a write: the wait for
  // the nearest such deadline.
  function untilDeadline(): number | undefined {
    let next = Number.POSITIVE_INFINITY;
    for (const row of storage.listAutomationWorkspaces()) {
      if (row.leftAtMs === null && row.unwantedSinceMs === null) continue;
      if (failedSyncs.has(row.workspaceId) || workspaceIsDeleted(storage, row.workspaceId))
        continue;
      if (row.leftAtMs !== null)
        next = Math.min(
          next,
          row.reasons.includes("automation")
            ? row.leftAtMs + AUTOMATION_WORKSPACE_KEEP_AFTER_LEAVING_MS
            : nowMs(),
        );
      else if (row.unwantedSinceMs !== null)
        next = Math.min(next, row.unwantedSinceMs + AUTOMATION_WORKSPACE_LEAVE_AFTER_MS);
    }
    // So is the end of the time a copy's oldest unfinished phone write may stay unknown.
    // One whose settlement failed waits for its retry instead.
    for (const { workspaceId, activeUntilMs } of storage.unfinishedOperationActiveEnds()) {
      const retry = settlementRetries.get(workspaceId);
      if (retry !== undefined) next = Math.min(next, retry.at);
      else if (!failedSyncs.has(workspaceId))
        next = Math.min(next, activeUntilMs + OPERATION_STALLED_KEEP_MS);
    }
    let wait = next === Number.POSITIVE_INFINITY ? next : Math.max(next - nowMs(), 0);
    // A copy's next attempt to publish the phone's writes is a deadline of its own.
    const now = performance.now();
    for (const [workspaceId, retry] of publicationRetries)
      if (!options.holdOnly?.(workspaceId)) wait = Math.min(wait, Math.max(retry.at - now, 0));
    return wait === Number.POSITIVE_INFINITY ? undefined : Math.min(wait, DEADLINE_MAX_WAIT_MS);
  }

  // The wait for the nearest deadline, as the last pass found it. None until a
  // pass finds one, and none after a pass that could not look.
  let deadline: number | undefined;

  // A pass, then its look for the nearest deadline. Either failing fails the
  // pass; when both do, the pass's own failure is the one reported.
  async function passOnce(): Promise<boolean> {
    deadline = undefined;
    let ok: boolean;
    try {
      ok = await reconcile();
    } catch (error) {
      try {
        deadline = untilDeadline();
      } catch {
        /* The pass's failure comes first. */
      }
      throw error;
    }
    deadline = untilDeadline();
    return ok;
  }

  const pass = () => (runningPass = passOnce());

  // One pass at a time, each after the wait the one before it left. A pass
  // that fails runs again after a delay that doubles up to a minute.
  const passes = Effect.gen(function* () {
    let wait: Effect.Effect<void> = asked;
    for (;;) {
      wait = yield* Effect.scoped(
        Effect.gen(function* () {
          // The last pass's deadline can ask for a pass while this one runs.
          const armed = deadline;
          if (armed !== undefined) {
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const timer = setTimeout(() => schedule(0), armed);
                timer.unref();
                return timer;
              }),
              (timer) => Effect.sync(() => clearTimeout(timer)),
            );
          }
          yield* wait;
          // This pass does what was asked for until now.
          yield* Queue.clear(wakes);
          // A pass runs to its end, so close() waits for its work.
          const result = yield* Effect.uninterruptible(
            Effect.result(Effect.tryPromise({ try: pass, catch: (error) => error })),
          );
          reconciled = Result.isSuccess(result);
          if (Result.isSuccess(result)) observe(() => options.onReconciled?.());
          else if (!signal.aborted) observe(() => options.onError?.(result.failure));
          let retry = retryMs;
          retryMs =
            Result.isSuccess(result) && result.success
              ? RETRY_FIRST_MS
              : Math.min(retryMs * 2, RETRY_MAX_MS);
          // A failed pass waits out its delay, however many passes are asked for meanwhile.
          if (Result.isFailure(result)) return sleep(retry);
          if (Queue.sizeUnsafe(wakes) > 0) return sleep(100);
          if (result.success) return asked;
          // Passes can wake for other work, but a failed sync keeps its own retry time.
          const now = performance.now();
          for (const workspaceId of failedSyncs.keys()) {
            const syncRetry = syncRetries.get(workspaceId);
            const copy = replicas.get(workspaceId);
            if (syncRetry && !copy?.busy() && !(copy && options.holdOnly?.(workspaceId)))
              retry = Math.min(retry, Math.max(syncRetry.at - now, 0));
          }
          return Effect.raceFirst(
            sleep(retry).pipe(Effect.as(Effect.void)),
            Queue.take(wakes).pipe(Effect.map(sleep)),
          ).pipe(Effect.flatten);
        }),
      );
    }
  });

  await mkdir(options.root, { recursive: true, mode: 0o700 });
  const configPath = await writeEngineConfig(options.root);
  const stopWatching = observeRelayWrites(storage, () => schedule());
  schedule(0);
  options.relayAnswers?.then(() => {
    relayAnswered = true;
    schedule(0);
  });
  const worker = Effect.runFork(
    passes.pipe(
      Effect.tapCause((cause) =>
        Effect.sync(() => {
          reconciled = false;
          engineFailed = true;
          if (!Cause.hasInterruptsOnly(cause))
            console.error(
              "[automation-replicas] Passes stopped.",
              serverLogLine(Cause.squash(cause)),
            );
        }),
      ),
    ),
  );
  // The passes end when close() stops them, or on a failure nothing in them expects.
  const stopped = Fiber.await(worker).pipe(
    Effect.flatMap((exit) =>
      Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? Effect.failCause(exit.cause)
        : Effect.void,
    ),
  );
  let shutdown: Promise<void> | undefined;
  // Each step runs even if one before it failed. The first failure is the one reported.
  const close = (): Promise<void> => {
    if (shutdown) return shutdown;
    shutdown = Promise.resolve().then(() =>
      Effect.runPromise(
        Fiber.interrupt(worker).pipe(
          Effect.andThen(stopped),
          Effect.ensuring(
            Effect.promise(async () => {
              const closes = await Promise.allSettled([
                ...retiring,
                ...[...replicas.values()].map((replica) => replica.close()),
              ]);
              const failed = closes.find(
                (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
              );
              if (failed) throw failed.reason;
            }),
          ),
          Effect.ensuring(
            Effect.promise(async () => {
              if (!client) return;
              client.engine.close();
              await client.engine.waitForExit();
            }),
          ),
          Effect.ensuring(Effect.promise(() => rm(configPath, { force: true }))),
        ),
      ),
    );
    storage.unavailable.removeEventListener("abort", closeUnavailable);
    lifetime.abort();
    stopWatching();
    return shutdown;
  };
  // Storage that stops closes the replicas too, and close() callers wait for that.
  const closeUnavailable = () => {
    close().catch((error: unknown) =>
      console.error("[automation-replicas] Close failed.", serverLogLine(error)),
    );
  };
  if (storage.unavailable.aborted) closeUnavailable();
  else storage.unavailable.addEventListener("abort", closeUnavailable, { once: true });
  return {
    /**
     * Closes and removes these workspaces' copies, as an account's deletion
     * does. Nothing publishes from a deleted workspace, so each closed copy's
     * phone writes settle first. One whose receipts can't be read is
     * reported, and its folder goes anyway: the deletion's purge removes the
     * account's rows, and deleting the workspace refuses any other account's.
     * Throws, after the others, when a folder couldn't be removed or a read's
     * handle in it wouldn't close, so the deletion stays pending until its
     * retry finishes both.
     */
    async deleteWorkspaces(workspaceIds: readonly string[]) {
      await runningPass?.catch(() => undefined);
      let failed: { error: unknown } | null = null;
      for (const id of workspaceIds) {
        await replicas.get(id)?.close();
        failedSyncs.delete(id);
        busyRefusals.delete(id);
        failuresSincePage.delete(id);
        syncRetries.delete(id);
        publicationRetries.delete(id);
        try {
          await settleWorkspace(id, COULD_NOT_SEND);
        } catch (error) {
          if (signal.aborted) throw error;
          observe(() => options.onError?.(error, id));
        }
        // The folder goes even while a read's handle won't close, so the deleted account's content
        // doesn't stay. The close's failure keeps the deletion pending, and its retry closes the handle
        // and removes anything written since.
        let unclosed: { error: unknown } | null = null;
        try {
          await closeHeld(folderOf(id));
        } catch (error) {
          unclosed = { error };
        }
        try {
          await rm(folderOf(id), { recursive: true, force: true });
        } catch (error) {
          failed ??= { error };
        }
        if (unclosed) failed ??= unclosed;
      }
      if (failed) throw failed.error;
    },
    /** The daemon is running and a pass completed, even if individual workspaces failed. */
    get unavailable(): boolean {
      return signal.aborted || !reconciled || !client || client.exited.signal.aborted;
    },
    replica(workspaceId: string): AutomationReplica | undefined {
      return replicas.get(workspaceId);
    },
    /**
     * Whether a copy someone waits for has yet to catch up with the relay since it opened, as a workspace's first
     * copy has, and still gets somewhere. A copy that keeps failing is not filling.
     */
    filling(workspaceId: string): boolean {
      const copy = replicas.get(workspaceId);
      return (
        !signal.aborted &&
        !engineFailed &&
        !copy?.filled &&
        recentFailures(workspaceId) < FAILURES_WHILE_FILLING
      );
    },
    /** Ask for a pass; an owner's action can retry its workspace immediately. */
    reconcile(workspaceId?: string): void {
      const retry = workspaceId === undefined ? undefined : syncRetries.get(workspaceId);
      if (retry) retry.at = performance.now();
      const publication =
        workspaceId === undefined ? undefined : publicationRetries.get(workspaceId);
      if (publication) publication.at = performance.now();
      schedule();
    },
    /** The workspaces whose copy failed to open, sync, leave, or go in the last pass, with why. */
    failedSyncs(): ReadonlyMap<string, unknown> {
      return failedSyncs;
    },
    /** Resolves once no pass is asked for, waiting, running, or retrying. Rejects if the passes stopped on a failure. */
    async settled(): Promise<void> {
      await Effect.runPromise(Effect.raceFirst(idle.await, stopped));
    },
    /** Stops the passes, then closes every replica and the engine, waiting for work that ignores the abort. */
    close,
  };
}

// The copies' engine: a plain one, never the live host's.
async function spawnEngine(
  engineExecutable: string,
  configPath: string,
  signal: AbortSignal,
  onExit?: () => void,
): Promise<EngineClient> {
  return await createEngineClient({
    command: engineExecutable,
    authToken: randomBytes(32).toString("base64url"),
    env: {
      DOHC_ENGINE_OWNER_HOST_CONFIG: configPath,
      DOHC_ENGINE_READER_CONFIG: process.env.DOHC_ENGINE_READER_CONFIG,
    },
    privateLiveApplication: selfHostedLiveProfile.nativeClient,
    protocolVersion: 2,
    capabilities: ["blobs"],
    connectTimeoutMs: REQUEST_DEADLINE_MS,
    signal,
    ...(onExit ? { onExit } : {}),
    onStderr: childStderrLog("[automation-replicas]"),
  });
}

// The engine reads this configuration at start.
async function writeEngineConfig(root: string): Promise<string> {
  const configPath = join(root, `owner-ingress-${randomBytes(8).toString("hex")}.json`);
  await writeFile(configPath, JSON.stringify(selfHostedLiveProfile.nativeIngress), {
    flag: "wx",
    mode: 0o600,
  });
  return configPath;
}

// The engine asks for another try after a backoff.
const isBusy = (error: unknown) =>
  error instanceof EngineRequestError && error.wireError?.retry === "afterBackoff";

// Beside the engine's folder: settlement read this incarnation's folder, so its unsent writes are final.
const SETTLED_MARKER = "settled";

const isSettled = (home: string) => pathExists(join(home, SETTLED_MARKER));

/**
 * Marks an incarnation's folder settled, durably, so no later open, after a
 * restart too, reuses it for sync. Settlement calls it once the receipts are
 * read and before any verdict is recorded. A read that fails marks nothing,
 * so a copy whose writes nothing judged can still open and publish them.
 */
async function markSettled(home: string): Promise<void> {
  const marker = await openFile(join(home, SETTLED_MARKER), "w", 0o600);
  try {
    await marker.sync();
  } finally {
    await marker.close();
  }
  // Windows cannot open a folder to sync it.
  if (process.platform !== "win32") {
    const folder = await openFile(home, "r");
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  }
}

// A copy's folder or incarnation renamed to go: no workspace or incarnation owns a name with it.
const DISCARDED = ".discarded-";

/**
 * Removes a copy's folder, or one incarnation's, whole or not at all: it is
 * first renamed, in the same parent, to a name nothing owns, then removed. A
 * removal that fails partway can't leave a settled folder without its
 * marker where a copy would open it. The leftover goes when the parent's
 * unowned names are next removed: open() removes every name in a copy's
 * folder but its incarnation, and the sweep every name in the root that no
 * copy's row names. A path already gone is nothing to do. A leftover is
 * removed as it is: renaming it again would only lengthen its name on each
 * retry, until no rename fits.
 */
async function discard(path: string): Promise<void> {
  if (basename(path).includes(DISCARDED)) {
    await rm(path, { recursive: true, force: true });
    return;
  }
  const discarded = `${path}${DISCARDED}${randomBytes(8).toString("hex")}`;
  try {
    await rename(path, discarded);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await rm(discarded, { recursive: true, force: true });
}

function replicaFolder(root: string, namespace: string, workspaceId: string): string {
  return join(
    root,
    createHash("sha256")
      .update(JSON.stringify([namespace, workspaceId]))
      .digest("hex"),
  );
}

/**
 * Opens a copy's workspace folder that no replica holds open, with no relay,
 * only to read the receipts of the phone's writes in it, then closes it.
 * Report an unclosed handle so the caller keeps the folder. If both the read
 * and the close fail, propagate the read failure.
 */
async function readFolder<T>(
  engineClient: EngineClient,
  nextRequestId: () => number,
  root: string,
  workspaceId: string,
  read: (reader: ReceiptReader) => Promise<T>,
  unclosed?: (handle: string) => void,
): Promise<T> {
  const send = requester(nextRequestId);
  const opened = (await send(engineClient, "workspace.open", {
    rootDir: root,
    workspaceId,
    captureMode: "none",
    recoverRunningDispatches: false,
  })) as { workspace?: unknown } | null;
  if (typeof opened?.workspace !== "string" || !opened.workspace)
    throw new Error("The engine did not open the copy's folder.");
  const handle = opened.workspace;
  let result: T;
  try {
    result = await read(receiptReader({ client: engineClient, nextRequestId }, handle));
  } catch (error) {
    await send(engineClient, "workspace.close", {}, handle).catch(() => unclosed?.(handle));
    throw error;
  }
  try {
    await send(engineClient, "workspace.close", {}, handle);
  } catch (error) {
    unclosed?.(handle);
    throw new Error(
      `The engine didn't close the copy of workspace "${workspaceId}" after reading it.`,
      { cause: error },
    );
  }
  return result;
}

/**
 * The server keeps no copies: they go at once, with their rows, rather than
 * after the retention a host move keeps them for. Call it at start when the
 * server keeps no copies of workspaces. The phone's unfinished writes in a
 * copy settle first, read with `settle`'s engine, started for that alone.
 * A copy whose writes couldn't be settled keeps its folder and its row, so a
 * later start tries again; without `settle`, every folder stays while one
 * holds such writes, since only the namespace tells the folders apart.
 */
export async function removeAutomationReplicas(
  storage: SyncRelayStorage,
  root: string,
  settle?: { namespace: string; engineExecutable: string },
): Promise<void> {
  const unsettled = storage.listUnfinishedOperationCopies();
  if (unsettled.length > 0 && settle) await settleRemovedCopies(storage, root, settle, unsettled);
  const kept = [
    ...new Set(storage.listUnfinishedOperationCopies().map((copy) => copy.workspaceId)),
  ];
  storage.forgetAutomationWorkspaces(kept);
  if (kept.length === 0) {
    // Each copy's folder goes whole or not at all, so a later server that keeps copies never reopens a settled one.
    if (await pathExists(root))
      for (const entry of await readdir(root)) await discard(join(root, entry));
    await rm(root, { recursive: true, force: true });
    return;
  }
  console.error(
    `[sync-relay] Kept ${kept.length} copies of workspaces whose phone writes couldn't be settled yet.`,
  );
  if (!settle) return;
  const folders = new Set(
    kept.map((workspaceId) => replicaFolder(root, settle.namespace, workspaceId)),
  );
  for (const entry of await readdir(root)) {
    if (!folders.has(join(root, entry))) await discard(join(root, entry));
  }
}

// Copies are off, so nothing will push from these folders again: each write ends saved or refused.
async function settleRemovedCopies(
  storage: SyncRelayStorage,
  root: string,
  settle: { namespace: string; engineExecutable: string },
  copies: ReadonlyArray<{ workspaceId: string; incarnation: number }>,
): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const configPath = await writeEngineConfig(root);
  let requestId = 0;
  const nextRequestId = () => ++requestId;
  try {
    const engineClient = await spawnEngine(
      settle.engineExecutable,
      configPath,
      storage.unavailable,
    );
    try {
      for (const { workspaceId, incarnation } of copies) {
        const records = storage.listUnfinishedAccountOperations({ workspaceId, incarnation });
        const home = join(replicaFolder(root, settle.namespace, workspaceId), String(incarnation));
        try {
          if (!(await pathExists(home)))
            await settleOperations(storage, records, null, COULD_NOT_SEND, Date.now());
          else
            await readFolder(
              engineClient,
              nextRequestId,
              join(home, "workspace"),
              workspaceId,
              (read) =>
                settleOperations(storage, records, read, COULD_NOT_SEND, Date.now(), () =>
                  markSettled(home),
                ),
            );
        } catch (error) {
          console.error(
            `[sync-relay] The phone's writes in the copy of workspace "${workspaceId}" couldn't be settled.`,
            serverLogLine(error),
          );
        }
      }
    } finally {
      engineClient.close();
      await engineClient.waitForExit();
    }
  } catch (error) {
    console.error(
      "[sync-relay] The engine that settles the phone's writes in removed copies didn't start.",
      serverLogLine(error),
    );
  } finally {
    await rm(configPath, { force: true });
  }
}
