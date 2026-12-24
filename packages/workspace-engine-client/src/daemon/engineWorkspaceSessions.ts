import { STORE_BUSY_RETRY_BUDGET_MS, storeBusyBackoffMs } from "./storeBusyRetry";
import {
  DaemonRefusalError,
  isDaemonReconnectError,
  isEngineStoreBusyRefusal,
  isLiveSettlementCapacityRefusal,
  isWorkspaceUpdatingRefusal,
  isYdocFileNotReadRefusal,
  isYdocOpenOperationCrashedRefusal,
  isYdocOpenStorageFailureRefusal,
  isYdocSessionBusyRefusal,
  isYdocArtifactAssetsPendingRefusal,
  isYdocArtifactAssetsInvalidRefusal,
  WorkspaceDaemonRequester,
} from "../live/daemonLiveAdapter";
import type { AgentAuthor } from "../versioned/versionedWireContract";
import { WORKSPACE_METHOD, decodeWorkspaceResult } from "../workspace/workspaceWireContract";
import type { Event, WorkspaceHandle } from "../protocol";
import { YdocOpenTimedOutError } from "../ydoc/ydocLiveAdapter";
import {
  DOHC_ENGINE_GUARD,
  DOHC_METADATA_GUARD,
  notARealFolderRefusal,
  outsideWorkspaceRefusal,
  type DohcPathGuard,
} from "@dohc/workspace-core";
import { AsyncLocalStorage } from "node:async_hooks";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { EngineDaemonUnavailableError, type EngineDaemonClient } from "./engineDaemonLifecycle";
import { inEngineRun, insideEngineRun } from "./engineRunScope";

export interface EngineWorkspace {
  workspaceId: string;
  rootPath: string;
  /** Process-local identity for one attachment of this physical workspace. */
  attachmentId?: symbol;
  shareMount?: true;
  // One-shot maintenance/bootstrap opens can suppress capture, then close the
  // session before the ordinary desktop activity opens it with capture.
  captureMode?: "none";
}

export type AttachedEngineWorkspace = EngineWorkspace & {
  attachmentId: symbol;
};

export type ShareMountEngineWorkspace = EngineWorkspace & {
  shareMount: true;
};

export interface EngineWorkspaceBinding {
  client: EngineDaemonClient;
  workspace: WorkspaceHandle;
  /** The open prepared `.dohc/local` for this computer's state. */
  localStateReady: boolean;
}

export interface EngineDaemonClientSource {
  currentClient(): EngineDaemonClient;
  /** Fires when the current client is retired or a replacement is published. */
  onClientChanged?(handler: () => void): () => void;
}

// The import's progress wakes a document that waits for its own file; the
// settle wakes every other fenced read.
const INITIAL_CAPTURE_WAKE_EVENTS = new Set(["capture.importProgress", "capture.initialSettled"]);
// Matches the daemon's EARLY_IMPORT_APPLY_DEADLINE. Initial capture is
// separate from the much shorter budget for recovering a failed transport.
const INITIAL_CAPTURE_WAIT_MS = 120_000;

type StoreBusyRetryState = { deadline?: number; attempts: number };

class InitialCaptureBindingChangedError extends Error {}

function isInitialCaptureWake(event: Event, workspaceId: string): boolean {
  if (!INITIAL_CAPTURE_WAKE_EVENTS.has(event.name)) return false;
  if (typeof event.payload !== "object" || event.payload === null) return false;
  return (event.payload as { workspaceId?: unknown }).workspaceId === workspaceId;
}

interface SessionEntry {
  readonly workspaceId: string;
  readonly rootPath: string;
  binding: EngineWorkspaceBinding | null;
  // A binding was published once. Until then nothing was accepted through
  // this session, so quit may abandon its open.
  opened: boolean;
  opening: {
    client: EngineDaemonClient;
    promise: Promise<EngineWorkspaceBinding>;
    // Settles once this open's step is over: its binding is published, or it
    // failed or was superseded.
    settled: Promise<void>;
    // Settles when its daemon request starts, after the workspace is prepared.
    requested: Promise<void>;
  } | null;
  // Runs opening the workspace, from their first attempt to their last,
  // including the waits between attempts.
  openingRuns: number;
  // Woken when an attempt starts, the last opening run ends, or the
  // workspace starts closing or rebuilding.
  openWaiters: Set<() => void>;
  closing: Promise<void> | null;
  retiring: boolean;
  // From a close that keeps the workspace until a run starts opening it
  // again, as the sync client closes a binding to reopen it at once.
  reopening: boolean;
  activeRuns: number;
  idleWaiters: Set<() => void>;
  captureWaitController: AbortController;
}

export interface EngineWorkspaceRunOptions {
  /**
   * Replays the operation after transport rebinding. Callers must enable this
   * only for idempotent operations or calls that verify a possibly committed
   * first attempt before applying another write.
   */
  retryTransportErrors?: boolean;
  /**
   * Wait for initial capture for a bounded caller. Enable only
   * for a read whose initial-capture refusal occurs before any side effect.
   */
  retryInitialCapture?: boolean;
  /**
   * Stop waiting for the operation at quit, so the session can close. Enable
   * only for work the daemon may finish or drop after the app exits, such as
   * a relay request.
   */
  abandonAtQuit?: boolean;
  /**
   * At quit, the run retries no more. A retry that quit cuts short, whether
   * waiting or about to start, raises `EngineWorkspaceShuttingDownError`. A
   * run that used up its tries before quit keeps its usual error, an attempt
   * already running finishes, and a store-busy refusal keeps its own wait,
   * because a busy daemon answers. Enable only for a read that no write
   * depends on.
   */
  endRetriesAtQuit?: boolean;
}

export interface EngineWorkspaceSessionsOptions {
  onOpened?(workspace: EngineWorkspace): void;
  transportRebindAttempts?: number;
  sleep?: (delayMs: number) => Promise<void>;
  // Test injection for the retry-deadline clock; production uses
  // performance.now, which is monotonic — a wall-clock jump (NTP, DST,
  // sleep/wake) must not spend or extend a retry budget.
  now?: () => number;
  /**
   * Deadline for a single daemon `workspace.open`. Defaults to
   * WORKSPACE_OPEN_DEADLINE_MS. An application may pass a larger positive
   * integer within the supported timer range when measured work is deliberately
   * part of `workspace.open`. Test harnesses may also account for aggregate
   * suite contention. This changes only the request deadline, never when a
   * handle becomes usable.
   */
  workspaceOpenDeadlineMs?: number;
}

// Node's setTimeout silently converts a delay above this to 1ms, so a caller
// asking for a 30-day deadline would get near-immediate transport timeouts —
// the exact opposite of widening it. EngineClient passes this value straight to
// setTimeout, so the ceiling has to be enforced here.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const TRANSPORT_REBIND_ATTEMPTS = 6;
const TRANSPORT_REBIND_INITIAL_BACKOFF_MS = 100;
// Exported so a caller deriving a retry budget can size whole recovery
// windows (open deadline + worst-case backoff) instead of restating numbers.
export const TRANSPORT_REBIND_MAX_BACKOFF_MS = 1_000;
export const WORKSPACE_OPEN_DEADLINE_MS = 2_000;

export class EngineWorkspaceRebindError extends Error {
  readonly workspaceId: string;

  constructor(workspaceId: string, cause: unknown) {
    super(`Rust engine could not re-open workspace ${workspaceId}.`, { cause });
    this.name = "EngineWorkspaceRebindError";
    this.workspaceId = workspaceId;
  }
}

export class EngineWorkspaceSessionsClosedError extends Error {
  constructor() {
    super("Rust engine workspace sessions are closed.");
    this.name = "EngineWorkspaceSessionsClosedError";
  }
}

export class EngineWorkspaceRebuildingError extends Error {
  readonly workspaceId: string;

  constructor(workspaceId: string) {
    super(
      `Rust engine cannot open workspace ${workspaceId} while its data store is rebuilding. Try again shortly.`,
    );
    this.name = "EngineWorkspaceRebuildingError";
    this.workspaceId = workspaceId;
  }
}

// A retry limit was reached: the run stopped starting retries. The last
// failure rides as the cause.
//
// `constraint` names the option the caller actually set, so an agent reading
// the message can find the limit that fired instead of an option it never
// passed.
// Two durations, because they are two different facts and one number cannot
// carry both. `measuredMs` is the interval the LIMIT is measured
// over — for a region budget that starts at the first failure, so a slow but
// healthy attempt is not charged against a retry allowance. `totalWaitedMs` is
// what the caller actually waited, first attempt included. They differ, and
// reporting the first as if it were the second sent an agent diagnosing a
// capture chain held for 8s looking for a 6s hold.
export class EngineWorkspaceRetryDeadlineError extends Error {
  readonly workspaceId: string;
  readonly constraint: string;
  readonly limitMs: number;
  readonly measuredMs: number;
  readonly totalWaitedMs: number;
  readonly failedAttempts: number;

  constructor(
    workspaceId: string,
    constraint: string,
    limitMs: number,
    // What the limit is timed from, in words: the reader has to know which
    // interval the number above is, or the two durations look contradictory.
    measuredFrom: string,
    measuredMs: number,
    totalWaitedMs: number,
    failedAttempts: number,
    cause: unknown,
  ) {
    super(
      `Rust engine stopped retrying for workspace ${workspaceId}. ` +
        `The ${constraint} limit of ${limitMs}ms was reached: ` +
        `${measuredMs}ms ${measuredFrom}. ` +
        `The caller waited ${totalWaitedMs}ms in total, across ${failedAttempts} failed attempts. ` +
        `Retry the operation, or wait for the daemon to come back.`,
      { cause },
    );
    this.name = "EngineWorkspaceRetryDeadlineError";
    this.workspaceId = workspaceId;
    this.constraint = constraint;
    this.limitMs = limitMs;
    this.measuredMs = measuredMs;
    this.totalWaitedMs = totalWaitedMs;
    this.failedAttempts = failedAttempts;
  }
}

// Work that quit abandons: a bounded region asked to start after
// `beginShutdown`, a run that would wait on a workspace's first open, a run
// marked `abandonAtQuit`, or a failed run marked `endRetriesAtQuit`. Each is refused before it reaches the daemon or
// stops waiting, because the app is quitting and the work is abandonable.
export class EngineWorkspaceShuttingDownError extends Error {
  constructor() {
    super(
      "Rust engine stopped waiting for abandonable work: the app is quitting. " +
        "Nothing new starts during teardown; retry after the next launch.",
    );
    this.name = "EngineWorkspaceShuttingDownError";
  }
}

// The workspace folder did not answer the checks made before the daemon opens
// the workspace, as a network drive that stopped responding does. The
// message names the workspace id, never the folder: these messages reach
// copy details and agents.
export class EngineWorkspaceFolderTimeoutError extends Error {
  readonly workspaceId: string;
  readonly deadlineMs: number;

  constructor(workspaceId: string, deadlineMs: number) {
    super(
      `Rust engine stopped waiting for the folder of workspace ${workspaceId}: ` +
        `it did not answer within ${deadlineMs}ms. Retry the operation once the folder responds.`,
    );
    this.name = "EngineWorkspaceFolderTimeoutError";
    this.workspaceId = workspaceId;
    this.deadlineMs = deadlineMs;
  }
}

// The refusals a document open must not answer with the writable plain editor.
// Each means the same thing to the surface — the engine did not open this
// document, and the writable plain editor is not safe. The engine may still
// own the document, or initial capture may not have installed its head yet,
// so each keeps it read-only.
//
// `ydoc-session-busy` is the daemon saying SO, and it is not scoped to the
// timeout that motivated it. Whenever a lease is held, the daemon's Y.Doc is
// the canonical copy and the file on disk is not, so a writable plain editor
// over that file is a second writer whatever produced the lease: this client's
// timed-out open, another window, or a session whose close failed. The cost of
// classifying it this way is that a document whose session id was lost stays
// read-only until the workspace closes. That is the honest state, and the
// notice carries a retry.
export function isEngineWorkspaceOpenRefusedError(error: unknown): boolean {
  return (
    error instanceof EngineWorkspaceRetryDeadlineError ||
    error instanceof EngineWorkspaceShuttingDownError ||
    error instanceof EngineWorkspaceFolderTimeoutError ||
    error instanceof YdocOpenTimedOutError ||
    isWorkspaceUpdatingRefusal(error) ||
    isYdocFileNotReadRefusal(error) ||
    isYdocSessionBusyRefusal(error) ||
    isYdocArtifactAssetsPendingRefusal(error) ||
    isYdocArtifactAssetsInvalidRefusal(error) ||
    isYdocOpenStorageFailureRefusal(error) ||
    isYdocOpenOperationCrashedRefusal(error)
  );
}

function requiresReconnect(error: unknown): boolean {
  return error instanceof DaemonRefusalError && error.disposition === "afterReconnect";
}

// The daemon's own "retry, but wait first". It raises this for
// DeadlineExceeded and Overloaded (dohc-engine-protocol error.rs
// Retryability::AfterBackoff) on any method, including the `workspace.open`
// this file deadlines at 2 s — so the open ladder meets it routinely, and
// must both wait and count it against the budget.
function requiresBackoff(error: unknown): boolean {
  return error instanceof DaemonRefusalError && error.disposition === "afterBackoff";
}

function isTransportError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "transport-error"
  );
}

export function isEngineSessionReconnectError(error: unknown): boolean {
  return isDaemonReconnectError(error);
}

function daemonMayBeRelaunching(error: unknown): boolean {
  return (
    isTransportError(error) ||
    error instanceof EngineDaemonUnavailableError ||
    // A `workspace.open` that refuses with the afterReconnect disposition is
    // the same "come back on a new session" answer as a dropped transport,
    // and the open ladder retries it either way — so it must reach the same
    // shutdown/deadline gate. Without this the ladder ran six full
    // opens on a spent budget, and `beginShutdown` did not stop it.
    requiresReconnect(error)
  );
}

function transportBackoffMs(attempt: number): number {
  return Math.min(
    TRANSPORT_REBIND_INITIAL_BACKOFF_MS * 2 ** Math.max(0, attempt - 1),
    TRANSPORT_REBIND_MAX_BACKOFF_MS,
  );
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

export class EngineWorkspaceSessions {
  private readonly entries = new Map<string | symbol, SessionEntry>();
  private readonly workspaceEntries = new Map<string, SessionEntry>();
  private readonly preparations = new Map<string, Promise<void>>();
  private readonly captureAuthors = new Map<string | symbol, AgentAuthor | null>();
  private readonly shareMounts = new Set<string | symbol>();
  private readonly rebuildingWorkspaces = new Set<string | symbol>();
  // Workspaces whose joined copy main is rebuilding, under every session key.
  private readonly rebuildHolds = new Set<string>();
  private readonly transportRebindAttempts: number;
  private readonly sleep: (delayMs: number) => Promise<void>;
  private readonly now: () => number;
  private readonly workspaceOpenDeadlineMs: number;
  private readonly onOpened: EngineWorkspaceSessionsOptions["onOpened"];
  private acceptingRuns = true;
  // App quit: retry waiting is over. Armed backoff sleeps resolve,
  // and a transport failure after this point is final. Operations themselves
  // still run — the quit teardown's closes go through run() too.
  private shuttingDown = false;
  private readonly shutdownController = new AbortController();
  // The ambient budget a caller put over a REGION of daemon work
  // (`withRetryBudget`). It bounds every run the region makes, together —
  // which is what a caller holding a shared resource across several daemon
  // calls actually needs, and it is the only retry limit this class has.
  private readonly retryBudgets = new AsyncLocalStorage<{
    signal?: AbortSignal;
    budgetMs: number;
    // The clock starts at the first failure, not at region entry, because the
    // budget bounds recovery and a healthy attempt is not recovery. A slow
    // healthy open, such as a large document's lineage resurrection, must not
    // spend the budget and leave a later transport failure with no retry.
    // The recovery window is derived from the transport contract
    // (WORKSPACE_OPEN_DEADLINE_MS + TRANSPORT_REBIND_MAX_BACKOFF_MS).
    failedAtMs: number | null;
    // Region entry. Reporting only — it bounds nothing, and must not, or the
    // slow-healthy-attempt case comes straight back. It exists so the refusal
    // can state what the caller actually waited, which is the observed usage
    // AGENTS.md asks a rejection to name.
    startedAtMs: number;
    // Failed attempts across every run the region made, because the region
    // is what the budget spans: a per-run counter resets on each `run` and
    // would report "1" for a wait that covered six. It counts failures, and
    // the message says so — a run that failed and then recovered late is one
    // failed attempt out of two, and reporting "2 attempts" for one recovery
    // window would be a different (also true) number the reader cannot use.
    failedAttempts: number;
    // What the region was recovering from. A run refused at its start has no
    // failure of its own to name, and a refusal that names none sends the
    // reader looking for the wrong thing.
    lastError: unknown;
    // THE REGION IS THE OPEN, AND NOTHING BEYOND IT.
    //
    // An async context is inherited by everything created inside it, and a
    // document open installs things that outlive it: the settle debounce
    // timer, the remote-update subscription, the save-state reporter, an
    // armed backoff. Node timers keep the context they were created in, so
    // those callbacks kept reading as work inside the abandonable open
    // region — for the whole life of the session. A settle for an edit the
    // engine had already accepted would then be refused by a budget spent
    // during the open, or stopped by quit, which is the one thing this class
    // must never do to an accepted write.
    //
    // The context cannot be un-inherited, so the REGION ends instead: every
    // reader asks `activeBudget()`, and that answers undefined once the task
    // has returned. One statement, and it covers every callback the open
    // installs rather than each one separately.
    ended: boolean;
  }>();

  // The ambient budget, but only while its region is still running. See
  // `ended` above: a context that outlived the open is not a region.
  private activeBudget() {
    const budget = this.retryBudgets.getStore();
    return budget === undefined || budget.ended ? undefined : budget;
  }

  constructor(
    private readonly source: EngineDaemonClientSource,
    options: EngineWorkspaceSessionsOptions = {},
  ) {
    this.onOpened = options.onOpened;
    this.transportRebindAttempts = options.transportRebindAttempts ?? TRANSPORT_REBIND_ATTEMPTS;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => performance.now());
    // `??` alone would accept 0, a negative, NaN or Infinity — an exported
    // option, so an invalid value would either fail every workspace.open or
    // quietly void the deadline guarantee this option exists to preserve.
    // Reject rather than clamp: silently substituting a value is how a caller
    // ends up believing it widened a deadline it did not.
    const deadline = options.workspaceOpenDeadlineMs;
    if (
      deadline !== undefined &&
      (!Number.isInteger(deadline) || deadline <= 0 || deadline > MAX_TIMER_DELAY_MS)
    ) {
      // Integer, not merely finite: the protocol declares deadlineMs as uint32
      // and the Rust wire field is a u32, so 12.5 would ship an invalid envelope
      // and can terminate the transport instead of widening anything.
      // Number.isInteger also rejects NaN and Infinity.
      throw new TypeError(
        `workspaceOpenDeadlineMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}, received ${String(deadline)}.`,
      );
    }
    this.workspaceOpenDeadlineMs = deadline ?? WORKSPACE_OPEN_DEADLINE_MS;
  }

  /**
   * Checks publication without opening a workspace or calling the daemon. Given
   * a client, whether that one is still published.
   */
  hasAvailableClient(client?: EngineDaemonClient): boolean {
    try {
      const available = this.source.currentClient();
      return client === undefined || available === client;
    } catch {
      return false;
    }
  }

  /**
   * Calls `handler` when the daemon client is retired or a relaunched one is
   * published. `hasAvailableClient` tells the two apart.
   */
  onClientChanged(handler: () => void): () => void {
    return this.source.onClientChanged?.(handler) ?? (() => undefined);
  }

  /**
   * The current open of a workspace at `rootPath` that prepared its
   * `.dohc/local`, once each open of one already under way settles, or null,
   * for a caller that knows only the root. The engine binds one workspace to
   * a root. Its `current` says whether that binding is still current, so the
   * engine has held the folder since. Never opens.
   */
  async localStateOpenAt(rootPath: string): Promise<{ current(): boolean } | null> {
    const workspaces: EngineWorkspace[] = [];
    for (const [key, entry] of this.entries) {
      if (entry.rootPath !== rootPath) continue;
      workspaces.push(
        typeof key === "symbol"
          ? { workspaceId: entry.workspaceId, rootPath, attachmentId: key }
          : { workspaceId: entry.workspaceId, rootPath },
      );
    }
    // oxlint-disable-next-line typescript/await-thenable -- await needed: some entries are promises
    await Promise.all(workspaces.map((workspace) => this.openInProgress(workspace)));
    for (const workspace of workspaces) {
      const binding = this.currentBinding(workspace);
      if (binding?.localStateReady)
        return { current: () => this.currentBinding(workspace) === binding };
    }
    return null;
  }

  /**
   * The workspace's binding while it is current: its open finished, and it is
   * not closing, retiring or rebuilding, and is on the current client. A new
   * open makes a new binding. Never opens or reconnects a workspace.
   */
  currentBinding(workspace: EngineWorkspace): EngineWorkspaceBinding | null {
    const key = this.sessionKey(workspace);
    const entry = this.entries.get(key);
    if (
      !this.acceptingRuns ||
      this.isRebuilding(key, workspace.workspaceId) ||
      !entry ||
      entry.closing ||
      entry.retiring ||
      entry.workspaceId !== workspace.workspaceId ||
      entry.rootPath !== workspace.rootPath ||
      !entry.binding ||
      entry.binding.client !== this.source.currentClient()
    )
      return null;
    return entry.binding;
  }

  /**
   * The open of this workspace already under way, or null when none is, or
   * the session is closing or rebuilding. An open is under way from a run's
   * first attempt to its last, including a wait for a busy store and the
   * pause before a retry. A close that keeps the workspace, such as the sync
   * client's rebind, counts as an open under way until the next open starts.
   * Settles when the open does, with its binding published, when its last
   * attempt fails, or when the workspace starts closing for good or
   * rebuilding. It also settles if an attempt's preparation outlasts the open
   * deadline, if its daemon request outlasts that deadline from when it
   * started, or after two deadlines in all. Null once the workspace is open.
   * Never opens, and never counts as a run. A close waits for runs, so while
   * one does, a caller inside a run (engineRunScope) is given nothing to wait
   * on.
   */
  openInProgress(
    workspace: EngineWorkspace,
    until = this.now() + 2 * this.workspaceOpenDeadlineMs,
  ): Promise<void> | null {
    const key = this.sessionKey(workspace),
      entry = this.entries.get(key);
    if (
      !this.acceptingRuns ||
      this.isRebuilding(key, workspace.workspaceId) ||
      !entry ||
      (!entry.opening && entry.openingRuns === 0 && !entry.reopening) ||
      (entry.closing && entry.activeRuns > 0 && insideEngineRun()) ||
      entry.retiring ||
      entry.workspaceId !== workspace.workspaceId ||
      entry.rootPath !== workspace.rootPath ||
      (this.hasAvailableClient() && this.currentBinding(workspace)) ||
      this.now() >= until
    )
      return null;
    const attempt = entry.opening,
      deadlineMs = this.workspaceOpenDeadlineMs;
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (lookAgain: boolean) => {
        clearTimeout(timer);
        entry.openWaiters.delete(again);
        resolve(lookAgain);
      };
      const again = () => finish(true);
      entry.openWaiters.add(again);
      const wait = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(false), Math.min(deadlineMs, until - this.now()));
        timer.unref?.();
      };
      wait();
      if (!attempt) return;
      // The daemon request's own deadline starts with it, after preparation.
      void attempt.requested.then(() => {
        if (entry.openWaiters.has(again)) wait();
      });
      void attempt.settled.then(again);
    }).then((lookAgain) =>
      lookAgain ? (this.openInProgress(workspace, until) ?? undefined) : undefined,
    );
  }

  /** Uses an existing binding without opening or reconnecting a workspace. */
  async runIfOpen<T>(
    workspace: EngineWorkspace,
    operation: (binding: EngineWorkspaceBinding) => Promise<T>,
  ): Promise<T | null> {
    const binding = this.currentBinding(workspace);
    const entry = this.entries.get(this.sessionKey(workspace));
    if (!binding || !entry) return null;
    entry.activeRuns += 1;
    try {
      return await inEngineRun(() => operation(binding));
    } finally {
      this.release(entry);
    }
  }

  async run<T>(
    workspace: EngineWorkspace,
    operation: (binding: EngineWorkspaceBinding) => Promise<T>,
    options: EngineWorkspaceRunOptions = {},
  ): Promise<T> {
    let entry = await this.acquire(workspace);
    let acquired = true;
    try {
      const maxAttempts = options.retryTransportErrors ? this.transportRebindAttempts : 2;
      let rebindStarted = false;
      let lastError: unknown;
      let initialCaptureDeadline: number | undefined;
      const storeBusy: StoreBusyRetryState = { attempts: 0 };
      for (let attempt = 1; attempt <= maxAttempts;) {
        const binding = await this.openForRun(workspace, entry, options, rebindStarted, storeBusy);
        // The second door: the operation is daemon work this class does not
        // issue itself, and the rebind above can take the whole window with it.
        this.assertRegionLive(workspace.workspaceId);
        let initialCaptureWake: Promise<void | "rebind"> | undefined;
        let unsubscribeInitialCapture: (() => void) | undefined;
        let unsubscribeClientChanged: (() => void) | undefined;
        if (
          options.retryInitialCapture === true &&
          this.activeBudget() !== undefined &&
          binding.client.onEvent
        ) {
          // Subscribe before the operation: capture can progress or settle
          // while the daemon's refusal is travelling back to this client.
          initialCaptureWake = new Promise<void | "rebind">((resolve) => {
            unsubscribeClientChanged = this.source.onClientChanged?.(() => {
              try {
                if (this.source.currentClient()) resolve("rebind");
              } catch {
                // Keep the capture deadline while the replacement launches.
              }
            });
            unsubscribeInitialCapture = binding.client.onEvent?.((event) => {
              if (!isInitialCaptureWake(event, workspace.workspaceId)) return;
              let current = false;
              try {
                current =
                  entry.binding === binding && this.source.currentClient() === binding.client;
              } catch {
                // A retired client cannot authorize another read.
              }
              if (current) resolve();
            });
          });
        }
        try {
          const running = inEngineRun(() => operation(binding));
          return await (options.abandonAtQuit ? this.untilQuit(running) : running);
        } catch (error) {
          const retryAfterReconnect = requiresReconnect(error);
          const retryAfterTransport =
            options.retryTransportErrors === true && isTransportError(error);
          if ((retryAfterReconnect || isTransportError(error)) && entry.binding === binding) {
            entry.binding = null;
          }
          // Store admission refuses before the transaction or mutation closure.
          // Retrying preserves the binding and has its own total catch-up budget.
          // Do not retry the whole afterBackoff class: deadline refusals can
          // follow committed work and need the caller's idempotency decision.
          const retryAfterStoreBusy = isEngineStoreBusyRefusal(error);
          const retryAfterInitialCapture =
            options.retryInitialCapture === true &&
            this.activeBudget() !== undefined &&
            error instanceof DaemonRefusalError &&
            error.disposition === "afterBackoff" &&
            isWorkspaceUpdatingRefusal(error);
          if (retryAfterInitialCapture) {
            initialCaptureDeadline ??= this.now() + INITIAL_CAPTURE_WAIT_MS;
            try {
              const deadlineReached = await this.waitForInitialCapture(
                entry,
                binding,
                initialCaptureWake,
                initialCaptureDeadline,
                error,
              );
              if (deadlineReached) initialCaptureDeadline = -Infinity;
            } catch (captureError) {
              if (!(captureError instanceof InitialCaptureBindingChangedError)) throw captureError;
              unsubscribeInitialCapture?.();
              unsubscribeInitialCapture = undefined;
              unsubscribeClientChanged?.();
              unsubscribeClientChanged = undefined;
              // Closing must drain this run before it can free the binding.
              this.release(entry);
              acquired = false;
              entry = await this.acquire(workspace);
              acquired = true;
            }
            continue;
          }
          if (retryAfterStoreBusy) {
            await this.waitForStoreBusy(workspace.workspaceId, error, storeBusy);
            continue;
          }
          if (this.activeBudget() !== undefined && isLiveSettlementCapacityRefusal(error)) {
            await this.waitForLiveCapacity(workspace.workspaceId, entry, error, storeBusy);
            continue;
          }
          this.noteBudgetAttempt(error);
          // A failure this ladder will not retry never reaches the gates: a
          // permission refusal is not a timeout however long we waited.
          if (!retryAfterReconnect && !retryAfterTransport) {
            throw error;
          }
          rebindStarted = true;
          lastError = error;
          const next = await this.settleAttempt({
            workspaceId: workspace.workspaceId,
            attempt,
            lastAttempt: attempt >= maxAttempts,
            backoff: retryAfterTransport,
            endsAtQuit: options.endRetriesAtQuit === true,
            cause: error,
          });
          if (next === "stop") throw error;
          attempt += 1;
        } finally {
          unsubscribeInitialCapture?.();
          unsubscribeClientChanged?.();
        }
      }
      throw new EngineWorkspaceRebindError(workspace.workspaceId, lastError);
    } finally {
      if (acquired) this.release(entry);
    }
  }

  private async waitForInitialCapture(
    entry: SessionEntry,
    binding: EngineWorkspaceBinding,
    wake: Promise<void | "rebind"> | undefined,
    deadline: number,
    refusal: unknown,
  ): Promise<boolean> {
    const started = this.now();
    if (!wake || this.shuttingDown || entry.retiring || started >= deadline) throw refusal;
    const budget = this.activeBudget();
    const signal = budget?.signal;
    if (signal?.aborted) throw refusal;
    const checkBinding = () => {
      let current = false;
      try {
        current = entry.binding === binding && this.source.currentClient() === binding.client;
      } catch {
        // Client retirement can precede publication of its replacement.
      }
      if (entry.closing || !current) throw new InitialCaptureBindingChangedError();
    };
    checkBinding();
    const bindingSignal = entry.captureWaitController.signal;
    try {
      // Capture wakes are advisory. At the bound, allow one final fenced
      // read; another capture refusal cannot start a new wait.
      const exit = await Effect.runPromiseExit(
        Effect.raceFirst(
          Effect.promise(() => wake),
          Effect.as(Effect.sleep(deadline - started), "deadline" as const),
        ),
        {
          signal: AbortSignal.any([
            this.shutdownController.signal,
            bindingSignal,
            ...(signal ? [signal] : []),
          ]),
        },
      );
      if (exit._tag === "Failure") {
        if (!Cause.hasInterruptsOnly(exit.cause)) throw Cause.squash(exit.cause);
        if (signal?.aborted || this.shuttingDown || entry.retiring) throw refusal;
        throw new InitialCaptureBindingChangedError();
      }
      const outcome = exit.value;
      if (
        signal?.aborted ||
        this.shuttingDown ||
        entry.retiring ||
        (outcome !== "deadline" && this.now() >= deadline)
      ) {
        throw refusal;
      }
      if (outcome === "rebind") throw new InitialCaptureBindingChangedError();
      checkBinding();
      return outcome === "deadline";
    } finally {
      // Capture is healthy work, not transport recovery. Preserve any
      // recovery time already spent without charging this wait to it.
      if (budget !== undefined && budget.failedAtMs !== null) {
        budget.failedAtMs += this.now() - started;
      }
    }
  }

  /**
   * App quit: stop holding callers for daemon recovery. Armed backoff sleeps
   * resolve now, and further transport failures are final instead of
   * retried. Operations still run — the quit teardown's own closes come
   * through run() after this.
   */
  beginShutdown(): void {
    this.shuttingDown = true;
    this.shutdownController.abort();
  }

  /**
   * Bound every retry ladder inside `task` by one budget, measured from
   * here. A caller that holds a shared resource across several daemon
   * calls — the capture chain's document open, which reads the active
   * version before it opens the provider — cannot bound itself by giving
   * each call its own deadline: the calls add up. The budget is ambient so
   * it reaches runs this caller does not issue itself (a store method's
   * internal `run`), and per-async-context so two concurrent tasks never
   * share one.
   */
  async withRetryBudget<T>(
    budgetMs: number,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!Number.isInteger(budgetMs) || budgetMs <= 0 || budgetMs > MAX_TIMER_DELAY_MS) {
      throw new TypeError(
        `withRetryBudget budgetMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}, received ${String(budgetMs)}.`,
      );
    }
    // Checked where the work begins, not only where it retries. `shuttingDown`
    // was consulted on the failure path alone, so a task that never failed
    // never saw it: a document open still queued on the capture chain when
    // `will-quit` fired would enter here afterwards, succeed at its first
    // workspace call, and proceed into a `ydoc.open` whose own bound
    // outlasts the 3 s forced-exit timer.
    // Nothing user-visible is lost: a bounded region is the abandonable kind
    // by construction, and an opening document is read-only.
    if (this.shuttingDown) throw new EngineWorkspaceShuttingDownError();
    const budget = {
      signal,
      budgetMs,
      failedAtMs: null as number | null,
      startedAtMs: this.now(),
      failedAttempts: 0,
      lastError: undefined as unknown,
      ended: false,
    };
    try {
      return await this.retryBudgets.run(budget, task);
    } finally {
      // The open has returned, so the region is over — whatever still holds
      // its context. Everything the session installed reads as ordinary work
      // from here, which is what it is.
      budget.ended = true;
    }
  }

  // One failed daemon attempt, counted on the ambient budget so the refusal
  // can report what the wait actually cost rather than one ladder's share.
  // The first failure also starts the budget's clock: see `failedAtMs`.
  private noteBudgetAttempt(cause?: unknown): void {
    const budget = this.activeBudget();
    if (budget === undefined) return;
    budget.failedAttempts += 1;
    budget.failedAtMs ??= this.now();
    // A churned open has no error of its own; it must not erase the one the
    // region is actually recovering from.
    if (cause !== undefined) budget.lastError = cause;
  }

  /**
   * THE INVARIANT: no daemon request starts after the region's budget or its
   * shutdown fired, and none blocks the region between the doors either —
   * whatever the caller awaited in between.
   *
   * A liveness check answers for the instant it runs, so it must sit where
   * daemon work leaves, not before an await that can follow it. Every path
   * reaches one of two doors:
   *
   * - `open`, at the top of its loop. Every `workspace.open` this class issues
   *   goes through there, and re-asking each iteration covers the churned
   *   client, the armed backoff, and the queued `entry.opening` with one line.
   * - `operation(binding)`, which is the caller's own daemon work.
   *
   * `run` does not ask a third time at its own entry: the open door answers
   * first, whether the caller waited on a closing entry or nothing at all.
   *
   * Outside a region this does nothing: work that is not abandonable keeps
   * retrying at quit on purpose, because an accepted write must not be
   * dropped.
   */
  private assertRegionLive(workspaceId: string): void {
    const budget = this.activeBudget();
    if (budget === undefined) return;
    if (this.shuttingDown) throw new EngineWorkspaceShuttingDownError();
    // A healthy attempt costs the budget nothing, however long it took, so a
    // region that has not failed yet is never refused for time alone.
    this.throwPastRetryDeadline(workspaceId, budget.lastError);
  }

  // The one deadline gate every retry ladder consults, on both sides of its
  // backoff: once the ambient budget is spent, no new attempt starts — in any
  // ladder, on any path. A run outside a region is not bounded here, and that
  // is deliberate: only work a caller marked abandonable may be abandoned.
  private throwPastRetryDeadline(workspaceId: string, cause: unknown): void {
    const budget = this.activeBudget();
    if (budget === undefined || budget.failedAtMs === null) return;
    const now = this.now();
    const spentMs = now - budget.failedAtMs;
    if (spentMs < budget.budgetMs) return;
    throw new EngineWorkspaceRetryDeadlineError(
      workspaceId,
      "withRetryBudget budgetMs",
      budget.budgetMs,
      "since the first failure",
      spentMs,
      // The whole hold, first attempt included. `spentMs` deliberately
      // excludes it — that is what stops a slow healthy open being charged —
      // so it cannot also answer "how long was the chain held".
      now - budget.startedAtMs,
      // The REGION's count, not one ladder's: the budget spans several runs,
      // each of which restarts `attempt` at 1.
      budget.failedAttempts,
      cause,
    );
  }

  private async waitForStoreBusy(
    workspaceId: string,
    error: unknown,
    retry: StoreBusyRetryState,
    stop?: AbortSignal,
  ): Promise<void> {
    retry.deadline ??= this.now() + STORE_BUSY_RETRY_BUDGET_MS;
    const remaining = retry.deadline - this.now();
    if (remaining <= 0 || stop?.aborted) throw error;
    this.noteBudgetAttempt(error);
    const next = await this.settleAttempt({
      workspaceId,
      attempt: ++retry.attempts,
      lastAttempt: false,
      backoff: true,
      delayMs: Math.min(storeBusyBackoffMs(retry.attempts), remaining),
      cause: error,
      ...(stop ? { stop } : {}),
    });
    if (next === "stop" || stop?.aborted || this.now() >= retry.deadline) throw error;
  }

  // The engine refuses a live operation before it reads any state while other
  // live work holds the settlement capacity, so a bounded open waits for it on
  // the store-busy schedule. Its abort or a close ends the wait at once. Spent
  // or ended, the open answers with the refusal, as it did before waiting.
  private async waitForLiveCapacity(
    workspaceId: string,
    entry: SessionEntry,
    error: unknown,
    retry: StoreBusyRetryState,
  ): Promise<void> {
    const signal = this.activeBudget()?.signal;
    const stop = AbortSignal.any([entry.captureWaitController.signal, ...(signal ? [signal] : [])]);
    if (entry.closing) throw error;
    try {
      await this.waitForStoreBusy(workspaceId, error, retry, stop);
    } catch (waitError) {
      throw waitError instanceof EngineWorkspaceRetryDeadlineError ? error : waitError;
    }
  }

  /**
   * What happens after one failed attempt, for every ladder that has them:
   * the operation retries, the open ladder, and the client-churn loop.
   *
   * One method owns the gates so that no ladder can skip one. A
   * churn-exhausted open past its budget must reject with
   * `EngineWorkspaceRetryDeadlineError`, not `EngineWorkspaceRebindError`.
   * Main maps only the deadline error to the read-only retry surface, and
   * any other error downgrades an engine-owned document to the writable
   * plain editor: the disk/Y.Doc race the budget exists to prevent. A new
   * ladder must ask here.
   *
   * Throws `EngineWorkspaceRetryDeadlineError` when a deadline is spent,
   * including on the last allowed attempt, which can start inside the budget
   * and finish outside it. Returns "stop" when the ladder must give up with
   * its own terminal error, "retry" when it may start another attempt.
   *
   * The caller decides whether a failure is retryable at all: a permission
   * refusal is not a timeout however long the caller waited.
   */
  private async settleAttempt(gate: {
    workspaceId: string;
    attempt: number;
    lastAttempt: boolean;
    // Transport retries wait. An `afterReconnect` retry takes no backoff, and
    // still passes these gates.
    backoff: boolean;
    delayMs?: number;
    // Ends the backoff early; the caller decides what that means.
    stop?: AbortSignal;
    endsAtQuit?: boolean;
    cause: unknown;
  }): Promise<"retry" | "stop"> {
    const checkDeadline = (): void => {
      this.throwPastRetryDeadline(gate.workspaceId, gate.cause);
    };
    if (gate.lastAttempt) {
      checkDeadline();
      return "stop";
    }
    // At quit a bounded region's failure is final: free the caller in one
    // attempt rather than spend the budget on a daemon that is not coming
    // back.
    //
    // Only a bounded region or a read. `beginShutdown` is a global flag, and its scope
    // is the document open, which is safe to abandon because an opening
    // document is read-only and holds no edit. Work outside a region is the
    // opposite obligation: an already-open document retrying a journal write
    // holds the user's only copy in its canonical Y.Doc, and abandoning that
    // retry discards the edit while `closeAllEngineYDocSessions` swallows the
    // failure. An open that cannot finish is abandoned; a write already
    // accepted is not.
    const abandonable = this.activeBudget() !== undefined || gate.endsAtQuit === true;
    if (this.shuttingDown && abandonable) {
      return this.stopAtQuit(gate);
    }
    checkDeadline();
    if (!gate.backoff) return "retry";
    // Reaching here at quit means this run is outside a bounded region: a
    // write the engine already accepted, racing the forced exit. It keeps its
    // backoff. Retrying at once looked like the way to win that race and was
    // the opposite: the daemon it is racing is relaunching,
    // so a burst of immediate attempts all fail inside that window, the close
    // fails, `closeAllEngineYDocSessions` swallows it, and the edit goes with
    // the exit. Pacing is what lets the second attempt find a daemon.
    //
    // The cancel is registered for abandonable work only, for the same
    // reason: `beginShutdown` resolving this sleep would put the burst back.
    // Checked on both sides of the wait: an attempt that ends just inside the
    // deadline must not ride the backoff over the line and then start a fresh
    // open on a spent budget.
    await this.interruptibleSleep(
      gate.delayMs ?? transportBackoffMs(gate.attempt),
      abandonable,
      gate.stop,
    );
    // Same scope as before the wait: quit ends the retries of a bounded region
    // or a read, and only theirs.
    if (this.shuttingDown && abandonable) {
      return this.stopAtQuit(gate);
    }
    checkDeadline();
    return "retry";
  }

  private stopAtQuit(gate: { endsAtQuit?: boolean }): "stop" {
    if (gate.endsAtQuit === true) throw new EngineWorkspaceShuttingDownError();
    return "stop";
  }

  // `cancellable` marks a wait that quit may end: an abandonable region's or a read's.
  // A wait for work that must not be abandoned runs its full backoff, because
  // the daemon it is waiting for is the one that has to answer.
  // `stop` ends any wait early.
  private async interruptibleSleep(
    delayMs: number,
    cancellable: boolean,
    stop?: AbortSignal,
  ): Promise<void> {
    if (!cancellable && !stop) {
      await this.sleep(delayMs);
      return;
    }
    const sleep =
      this.sleep === defaultSleep
        ? Effect.sleep(delayMs)
        : Effect.promise(() => this.sleep(delayMs));
    const exit = await Effect.runPromiseExit(sleep, {
      signal: AbortSignal.any([
        ...(cancellable ? [this.shutdownController.signal] : []),
        ...(stop ? [stop] : []),
      ]),
    });
    if (exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)) {
      throw Cause.squash(exit.cause);
    }
  }

  rememberCaptureAuthor(workspace: AttachedEngineWorkspace, author: AgentAuthor | null): void {
    this.captureAuthors.set(this.sessionKey(workspace), author);
  }

  rememberShareMount(workspace: ShareMountEngineWorkspace): void {
    this.shareMounts.add(this.sessionKey(workspace));
  }

  private opensAsShareMount(workspace: EngineWorkspace): boolean {
    return workspace.shareMount === true || this.shareMounts.has(this.sessionKey(workspace));
  }

  beginRebuild(workspace: AttachedEngineWorkspace): void {
    const key = this.sessionKey(workspace),
      entry = this.entries.get(key);
    this.rebuildingWorkspaces.add(key);
    if (!entry) return;
    entry.reopening = false;
    this.wakeOpenWaiters(entry);
  }

  endRebuild(workspace: AttachedEngineWorkspace): void {
    this.rebuildingWorkspaces.delete(this.sessionKey(workspace));
  }

  /**
   * Keep every session of a workspace closed while main rebuilds its joined
   * copy: a run already under way finishes, the binding then closes, and no
   * run opens it until `releaseRebuildHold`. Runs meanwhile throw
   * `EngineWorkspaceRebuildingError`.
   */
  async holdForRebuild(workspaceId: string): Promise<void> {
    this.rebuildHolds.add(workspaceId);
    const keys = [...this.entries]
      .filter(([, entry]) => entry.workspaceId === workspaceId)
      .map(([key]) => key);
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry) {
        entry.reopening = false;
        this.wakeOpenWaiters(entry);
      }
    }
    await Promise.all(keys.map((key) => this.closeWorkspaceEntry(key, false)));
  }

  releaseRebuildHold(workspaceId: string): void {
    this.rebuildHolds.delete(workspaceId);
  }

  isHeldForRebuild(workspaceId: string): boolean {
    return this.rebuildHolds.has(workspaceId);
  }

  private isRebuilding(key: string | symbol, workspaceId: string): boolean {
    return this.rebuildingWorkspaces.has(key) || this.rebuildHolds.has(workspaceId);
  }

  async closeWorkspace(workspace: string | EngineWorkspace): Promise<void> {
    await this.closeWorkspaceEntry(this.sessionKey(workspace), true);
  }

  /** Checks a retained binding without opening a workspace or acquiring a run. */
  assertCurrentBinding(workspace: EngineWorkspace, binding: EngineWorkspaceBinding): void {
    const key = this.sessionKey(workspace),
      entry = this.entries.get(key);
    if (
      !this.acceptingRuns ||
      this.isRebuilding(key, workspace.workspaceId) ||
      !entry ||
      entry.closing ||
      entry.workspaceId !== workspace.workspaceId ||
      entry.rootPath !== workspace.rootPath ||
      entry.binding !== binding ||
      binding.client !== this.source.currentClient()
    ) {
      throw new Error("Rust engine workspace binding retired.");
    }
  }

  /** Closes the daemon binding but preserves its session claim and policy. */
  async closeWorkspaceBinding(workspace: EngineWorkspace): Promise<void> {
    await this.closeWorkspaceEntry(this.sessionKey(workspace), false);
  }

  private async closeWorkspaceEntry(key: string | symbol, retire: boolean): Promise<void> {
    for (;;) {
      const entry = this.entries.get(key);
      if (!entry) {
        if (retire) {
          this.captureAuthors.delete(key);
          this.shareMounts.delete(key);
        }
        return;
      }
      if (entry.closing) {
        // A close for good ends a wait on a close that keeps the workspace
        // now, not once that close settles.
        if (retire && !entry.retiring) {
          entry.retiring = true;
          entry.reopening = false;
          this.wakeOpenWaiters(entry);
        }
        // That close reports its own failure. This one still removes the
        // entry, so no live entry stays marked as retiring.
        await entry.closing.catch(() => undefined);
        continue;
      }

      entry.retiring = retire;
      entry.reopening = !retire && !this.isRebuilding(key, entry.workspaceId);
      const closing = this.closeEntry(entry);
      entry.closing = closing;
      this.wakeOpenWaiters(entry);
      try {
        await closing;
      } finally {
        if (entry.closing === closing) entry.closing = null;
        if (retire && this.entries.get(key) === entry) {
          this.entries.delete(key);
          if (this.workspaceEntries.get(entry.workspaceId) === entry) {
            this.workspaceEntries.delete(entry.workspaceId);
          }
          this.captureAuthors.delete(key);
          this.shareMounts.delete(key);
        }
      }
      return;
    }
  }

  async closeAll(): Promise<void> {
    this.acceptingRuns = false;
    const workspaces = [...this.entries.entries()].map(([key, entry]) =>
      typeof key === "symbol"
        ? {
            workspaceId: entry.workspaceId,
            rootPath: entry.rootPath,
            attachmentId: key,
          }
        : key,
    );
    await Promise.allSettled(
      workspaces.map(async (workspace) => {
        await this.closeWorkspace(workspace);
      }),
    );
  }

  private sessionKey(workspace: string | EngineWorkspace): string | symbol {
    return typeof workspace === "string"
      ? workspace
      : (workspace.attachmentId ?? workspace.workspaceId);
  }

  private entry(workspace: EngineWorkspace): SessionEntry {
    const key = this.sessionKey(workspace);
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.workspaceEntries.has(workspace.workspaceId)) {
        throw new Error(
          `Rust engine workspace ${workspace.workspaceId} is already attached under a different session key.`,
        );
      }
      entry = {
        workspaceId: workspace.workspaceId,
        rootPath: workspace.rootPath,
        binding: null,
        opened: false,
        opening: null,
        openingRuns: 0,
        openWaiters: new Set(),
        closing: null,
        retiring: false,
        reopening: false,
        activeRuns: 0,
        idleWaiters: new Set(),
        captureWaitController: new AbortController(),
      };
      this.entries.set(key, entry);
      this.workspaceEntries.set(workspace.workspaceId, entry);
    } else if (
      entry.workspaceId !== workspace.workspaceId ||
      entry.rootPath !== workspace.rootPath
    ) {
      throw new Error(
        "This workspace no longer matches the open session. Open the workspace again.",
      );
    }
    return entry;
  }

  private async acquire(workspace: EngineWorkspace): Promise<SessionEntry> {
    for (;;) {
      if (!this.acceptingRuns) {
        throw new EngineWorkspaceSessionsClosedError();
      }
      if (this.isRebuilding(this.sessionKey(workspace), workspace.workspaceId)) {
        throw new EngineWorkspaceRebuildingError(workspace.workspaceId);
      }
      const entry = this.entry(workspace);
      if (entry.closing) {
        await entry.closing;
        continue;
      }
      entry.activeRuns += 1;
      return entry;
    }
  }

  private release(entry: SessionEntry): void {
    entry.activeRuns -= 1;
    if (entry.activeRuns !== 0) return;
    const waiters = [...entry.idleWaiters];
    entry.idleWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  private async waitForIdle(entry: SessionEntry): Promise<void> {
    if (entry.activeRuns === 0) return;
    await new Promise<void>((resolveIdle) => {
      entry.idleWaiters.add(resolveIdle);
    });
  }

  private async closeEntry(entry: SessionEntry): Promise<void> {
    entry.captureWaitController.abort();
    entry.captureWaitController = new AbortController();
    await this.waitForIdle(entry);
    let binding = entry.binding;
    if (!binding && entry.opening) {
      binding = await entry.opening.promise.catch(() => null);
    }
    entry.binding = null;
    entry.opening = null;
    if (binding) await this.closeBinding(binding);
  }

  private async openForRun(
    workspace: EngineWorkspace,
    entry: SessionEntry,
    options: EngineWorkspaceRunOptions,
    rebindStarted: boolean,
    storeBusy: StoreBusyRetryState,
  ): Promise<EngineWorkspaceBinding> {
    entry.openingRuns += 1;
    if (!entry.closing) entry.reopening = false;
    try {
      return await this.openWithRetries(workspace, entry, options, rebindStarted, storeBusy);
    } finally {
      if (--entry.openingRuns === 0) this.wakeOpenWaiters(entry);
    }
  }

  private wakeOpenWaiters(entry: SessionEntry): void {
    for (const wake of [...entry.openWaiters]) wake();
  }

  private async openWithRetries(
    workspace: EngineWorkspace,
    entry: SessionEntry,
    options: EngineWorkspaceRunOptions,
    rebindStarted: boolean,
    storeBusy: StoreBusyRetryState,
  ): Promise<EngineWorkspaceBinding> {
    const maxAttempts = options.retryTransportErrors ? this.transportRebindAttempts : 2;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts;) {
      try {
        return await this.open(workspace, entry, options);
      } catch (error) {
        if (error instanceof EngineWorkspaceRebindError) throw error;
        // A region's terminal refusals are not ladder failures: counting one
        // would put a phantom attempt on the budget and could start its clock
        // on something that never touched the daemon. The door above raises
        // both, so both leave through here untouched. (Structural: with the
        // region gates in place, a quit refusal cannot reach the wrapping
        // branch below, so no test can tell the wrap from the rethrow.)
        if (isEngineWorkspaceOpenRefusedError(error)) throw error;
        if (isEngineStoreBusyRefusal(error)) {
          await this.waitForStoreBusy(workspace.workspaceId, error, storeBusy);
          continue;
        }
        lastError = error;
        this.noteBudgetAttempt(error);
        // Every retry decision this ladder makes settles here, including the
        // ones for errors it re-opens immediately. A bare `continue` would let
        // an `afterBackoff` refusal re-open at once: six immediate opens, no
        // deadline, no shutdown check, and no backoff against an overload the
        // daemon had just declared. A daemon-down open is also where a caller
        // can spend a whole ladder holding the capture chain.
        const next = await this.settleAttempt({
          workspaceId: workspace.workspaceId,
          attempt,
          lastAttempt: attempt >= maxAttempts,
          // Wait only when the error asks for it: the daemon may be
          // relaunching, or it requested backoff itself. Anything else
          // re-opens at once, as it always has.
          backoff: daemonMayBeRelaunching(error) || requiresBackoff(error),
          endsAtQuit: options.endRetriesAtQuit === true,
          cause: error,
        });
        if (next === "stop") break;
        attempt += 1;
      }
    }
    if (rebindStarted) {
      throw new EngineWorkspaceRebindError(workspace.workspaceId, lastError);
    }
    throw lastError;
  }

  private async open(
    workspace: EngineWorkspace,
    entry: SessionEntry,
    options: EngineWorkspaceRunOptions,
  ): Promise<EngineWorkspaceBinding> {
    for (let attempt = 1; ; attempt += 1) {
      // The door. Every workspace.open this class issues passes here, so this
      // is where the region's invariant is enforced rather than at each of the
      // awaits that can precede it.
      this.assertRegionLive(workspace.workspaceId);
      const client = this.source.currentClient();
      if (entry.binding?.client === client) return entry.binding;
      if (entry.binding?.client !== client) entry.binding = null;
      if (entry.opening?.client === client) {
        return await this.untilFirstOpenAbandoned(entry, entry.opening.promise);
      }
      if (this.shuttingDown && !entry.opened) throw new EngineWorkspaceShuttingDownError();

      let settle!: () => void, request!: () => void;
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const requested = new Promise<void>((resolve) => {
        request = resolve;
      });
      const promise = this.openWithClient(client, workspace, request);
      entry.opening = { client, promise, settled, requested };
      this.wakeOpenWaiters(entry);
      let binding: EngineWorkspaceBinding;
      try {
        binding = await this.untilFirstOpenAbandoned(entry, promise);
      } finally {
        if (entry.opening?.promise === promise) entry.opening = null;
        // Waiters run after this step, which publishes the binding below
        // without an await.
        settle();
      }
      if (this.source.currentClient() !== client) {
        // Not awaited, on purpose. This is cleanup for a client generation
        // nobody will use again: no caller reads its result, and the `.catch`
        // already says failure is acceptable. Awaiting it would put a daemon
        // request with no deadline between two doors, so a stale client that
        // is connected but unresponsive could hold the region here past its
        // budget and past quit. The doors bound what starts; nothing may
        // block the region between them either.
        void this.closeBinding(binding).catch(() => undefined);
        // A churned open is a failed daemon attempt the budget paid for. Left
        // uncounted, a wait this ladder caused reported "across 0 attempts".
        this.noteBudgetAttempt();
        const lastAttempt = attempt >= this.transportRebindAttempts;
        // The client-churn ladder settles like every other ladder. Without
        // these gates, churning generations hold a caller through six full
        // opens, past its deadline and past quit.
        const churn = new Error("Rust engine client changed while opening the workspace.");
        const next = await this.settleAttempt({
          workspaceId: workspace.workspaceId,
          attempt,
          lastAttempt,
          backoff: true,
          endsAtQuit: options.endRetriesAtQuit === true,
          cause: churn,
        });
        if (next === "stop") {
          throw new EngineWorkspaceRebindError(
            workspace.workspaceId,
            lastAttempt ? new Error("Rust engine client changed on every open attempt.") : churn,
          );
        }
        continue;
      }
      entry.binding = binding;
      entry.opened = true;
      try {
        this.onOpened?.(
          this.opensAsShareMount(workspace) ? { ...workspace, shareMount: true } : workspace,
        );
      } catch (error) {
        console.warn("[engine] workspace-open observer failed", error);
      }
      return binding;
    }
  }

  // Quit does not wait on a workspace's first open. Nothing was accepted
  // through the session yet, and the daemon finishes the open, then closes
  // the workspace itself, after the app exits. A reopen is not abandoned:
  // a live document's accepted write may need it.
  private async untilFirstOpenAbandoned(
    entry: SessionEntry,
    open: Promise<EngineWorkspaceBinding>,
  ): Promise<EngineWorkspaceBinding> {
    if (entry.opened) return await open;
    return await this.untilQuit(open);
  }

  // Quit ends the wait, not the work.
  private async untilQuit<T>(work: Promise<T>): Promise<T> {
    const quit = this.shutdownController.signal;
    let abandon!: () => void;
    const abandoned = new Promise<never>((_resolve, reject) => {
      abandon = () => reject(new EngineWorkspaceShuttingDownError());
    });
    if (quit.aborted) abandon();
    else quit.addEventListener("abort", abandon, { once: true });
    try {
      return await Promise.race([abandoned, work]);
    } finally {
      quit.removeEventListener("abort", abandon);
    }
  }

  private async openWithClient(
    client: EngineDaemonClient,
    workspace: EngineWorkspace,
    requested: () => void,
  ): Promise<EngineWorkspaceBinding> {
    await this.prepareWithinDeadline(workspace);
    requested();
    const requester = new WorkspaceDaemonRequester(client);
    const sessionKey = this.sessionKey(workspace);
    const hasCaptureAuthor = this.captureAuthors.has(sessionKey);
    const shareMount = this.opensAsShareMount(workspace);
    const captureDisabled = shareMount || workspace.captureMode === "none";
    const raw = await requester.request(
      WORKSPACE_METHOD.open,
      {
        rootDir: workspace.rootPath,
        workspaceId: workspace.workspaceId,
        // The desktop recovery sweep owns user-visible crash reconciliation.
        // A daemon-side open must therefore preserve running claims on both a
        // fresh desktop boot and a sidecar-only rebind.
        recoverRunningDispatches: false,
        ...(captureDisabled ? { captureMode: "none" as const } : {}),
        ...(shareMount ? { projectCollections: true } : {}),
        ...(!captureDisabled && hasCaptureAuthor
          ? {
              captureAuthor: this.captureAuthors.get(sessionKey) ?? null,
            }
          : {}),
      },
      { deadlineMs: this.workspaceOpenDeadlineMs },
    );
    const opened = decodeWorkspaceResult(WORKSPACE_METHOD.open, raw);
    return {
      client,
      workspace: opened.workspace as WorkspaceHandle,
      localStateReady: opened.localStateReady === true,
    };
  }

  // A folder that stops answering, as a network drive can, would hold the
  // open here, before the daemon request's own deadline starts. The file
  // system calls cannot be cancelled. A reopen while they are still pending
  // waits on them again under a new deadline, instead of starting more calls
  // that can hang the same way. Once they settle, the preparation is dropped,
  // so a failed one is never reused.
  private async prepareWithinDeadline(workspace: EngineWorkspace): Promise<void> {
    const preparation = this.prepareWorkspace(workspace.rootPath);
    const outcome = await Effect.runPromise(
      Effect.raceFirst(
        Effect.promise(() =>
          preparation.then(
            () => "settled" as const,
            () => "settled" as const,
          ),
        ),
        Effect.as(Effect.sleep(this.workspaceOpenDeadlineMs), "deadline" as const),
      ),
    );
    if (outcome === "deadline") {
      throw new EngineWorkspaceFolderTimeoutError(
        workspace.workspaceId,
        this.workspaceOpenDeadlineMs,
      );
    }
    await preparation;
  }

  private async prepareWorkspace(rootPath: string): Promise<void> {
    let preparation = this.preparations.get(rootPath);
    if (!preparation) {
      preparation = (async () => {
        const workspaceRoot = resolve(rootPath);
        const rootInfo = await lstat(workspaceRoot);
        if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
          throw new Error(`Rust engine workspace root must be a real directory: ${rootPath}.`);
        }
        const realRoot = await realpath(workspaceRoot);
        const dohcDirectory = join(workspaceRoot, ".dohc");
        const engineDirectory = join(dohcDirectory, "engine");
        // The daemon binds the root to its database on first open; this only
        // makes sure the directories it writes into are real folders inside
        // the workspace. The daemon creates its own folder, so on a Mac the
        // folder takes none of the workspace folder's ACL entries.
        await this.ensureRealDirectory(dohcDirectory, realRoot, DOHC_METADATA_GUARD, true);
        await this.ensureRealDirectory(engineDirectory, realRoot, DOHC_ENGINE_GUARD, false);
      })();
      this.preparations.set(rootPath, preparation);
      const release = () => {
        if (this.preparations.get(rootPath) === preparation) {
          this.preparations.delete(rootPath);
        }
      };
      void preparation.then(release, release);
    }
    await preparation;
  }

  // Refuses through the shared .dohc guard copy, so this surface says what
  // the desktop and the MCP server say.
  //
  // Presence-keyed, not errno-keyed: EEXIST is what a file squat raises, but a
  // dangling symlink squat raises ENOENT. When something is at the path, the
  // checks below name it; when nothing is, the mkdir itself failed. With
  // `create` false, a missing directory passes.
  private async ensureRealDirectory(
    directory: string,
    realRoot: string,
    guard: DohcPathGuard,
    create: boolean,
  ): Promise<void> {
    let info = await lstat(directory).catch(() => null);
    if (!info) {
      if (!create) return;
      try {
        await mkdir(directory);
      } catch (error) {
        if (!(await lstat(directory).catch(() => null))) throw error;
      }
      info = await lstat(directory);
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(notARealFolderRefusal(guard, info));
    }
    const resolvedDirectory = await realpath(directory);
    const escape = relative(realRoot, resolvedDirectory);
    if (escape === ".." || escape.startsWith(`..${sep}`) || isAbsolute(escape)) {
      throw new Error(outsideWorkspaceRefusal(guard));
    }
  }

  private async closeBinding(binding: EngineWorkspaceBinding): Promise<void> {
    const requester = new WorkspaceDaemonRequester(binding.client);
    const raw = await requester.request(
      WORKSPACE_METHOD.close,
      {},
      { workspace: binding.workspace },
    );
    decodeWorkspaceResult(WORKSPACE_METHOD.close, raw);
  }
}
