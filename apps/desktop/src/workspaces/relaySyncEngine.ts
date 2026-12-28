import {
  RelayApiVersionError,
  type RelayApiUpdate,
  RelayIdentityMissingError,
  RelayOriginDivergedError,
  RelayUnauthorizedError,
  RelayUnreachableError,
  RelayWorkspaceUnavailableError,
  RelayClaimRefusedError,
  type PullWorkspaceFromRelayResult,
  type RelayMaterializedPath,
  type RunRelayPullBatch,
  type PushWorkspaceToRelayResult,
  type RecoverRelayOriginResult,
  type SharingDeclined,
  type OwnerAdmissionPending,
} from "@dohc/workspace-contracts/relay";
import { DaemonRefusalError, VersionFilesError } from "@dohc/workspace-engine-client";
import { EngineWorkspaceShuttingDownError } from "@dohc/workspace-engine-client/daemon";
import { ProtectedRemovalBlocked } from "./protectedRemovalBlocked";
import { syncBlockedWords } from "../cli/versionFilesWords";
import { RelayBusyError, RelayLimitReachedError, type LargeFilesSent } from "./engineRelayClient";
import type { WorkspaceEngineCapture } from "./workspaceEngineCapture";
import { pushWithIdentity } from "./pushWithIdentity";
import { startRelayWatch } from "./relayWatch";
import { relayIsAway } from "./relayWorkspaceProbe";
import type { RelayLogChange } from "./relayLogWait";

// Files a person or server operator can unblock.
function blockedFilesWords(error: unknown): string | null {
  for (let at = error; at instanceof Error; at = at.cause) {
    if (at instanceof ProtectedRemovalBlocked) return at.message;
    if (at instanceof VersionFilesError) return syncBlockedWords(at.outcome);
    if (
      at instanceof DaemonRefusalError &&
      at.wireCode === "RELAY_METHOD_NOT_ALLOWED" &&
      at.message === "relay-large-files-unsupported"
    )
      return "Uploads are waiting. Ask the server operator to allow files over 10 MB. dohc will retry.";
  }
  return null;
}

export interface RelaySyncOperations {
  claim(): Promise<void>;
  push(): Promise<PushWorkspaceToRelayResult>;
  sendLargeFiles(): Promise<LargeFilesSent>;
  pull(
    runBatch: RunRelayPullBatch,
    filesArriving: () => Promise<void>,
  ): Promise<PullWorkspaceFromRelayResult>;
  recoverOrigin(): Promise<RecoverRelayOriginResult>;
}

export interface CloudSyncEngineOptions {
  rootDir: string;
  // Selected once at the factory boundary and required for every rooted
  // engine. One bound daemon object serves the entire lifetime, so an
  // individual pass cannot fall back across relay identity protocols.
  operations: RelaySyncOperations;
  capture: WorkspaceEngineCapture;
  // `files` is false when only the sync status changed, so no file needs reading again.
  onChange: (change: { files: boolean }) => void;
  // Join bootstrap: this engine belongs to a freshly joined
  // workspace, so it must never append ops to the relay before its first
  // successful pull — pushing first could seed local boilerplate into the
  // remote workspace or mint conflicts against it. The first pass (and
  // every retry until one succeeds) is pull-only; after the first
  // successful pull+materialize+cursor-commit a follow-up pass resumes the
  // normal push-then-pull contract.
  joinBootstrap?: boolean;
  // Shared channels: refresh the workspace's joined shared channels on
  // every sync pass (push member ops, pull peers'). Best-effort — the
  // callback owns its own error handling (revocation marking, logging); a
  // throw here is logged and never fails the workspace's own pass, so a
  // revoked share can't wedge file sync into permanent backoff. Resolves true
  // when it applied ops, so a quiet pass announces its end.
  syncSharedChannels?: () => Promise<boolean>;
  // Runs after the workspace pull has fully succeeded through the capture
  // gate (including materialization and cursor commit). Follow-up projection
  // work such as live chat bookmarks must be prompt, but is ancillary: a
  // failure is logged and contained so it cannot put relay sync into backoff.
  // `recovered` is true for the first successful pass after a failed one,
  // which is when the relay answers again. `uploadRefused` is true when this
  // pass's upload failed, as when the relay had no room for it or it took too
  // long, so nothing else sent now gets through. Such a pass counts as recovered
  // only if the pass before it could not download either, because each retry of
  // the upload can end the same way.
  afterSuccessfulPull?: (pass: {
    recovered: boolean;
    applied: boolean;
    uploadRefused: boolean;
    fastForwardedPaths: readonly RelayMaterializedPath[];
  }) => Promise<void>;
  pagePulled?: (paths: readonly RelayMaterializedPath[]) => void;
  // Runs as every pass ends, while the snapshot still says it is syncing, so
  // the owner can read what the pass left behind, such as a pull it did not
  // finish. Resolves whether that changed what the status shows. A failure
  // is logged and never fails the pass.
  afterPass?: (pass: { failed: boolean }) => Promise<boolean>;
  // Runs before each pull request is sent, and must finish any durable write
  // it needs before it returns. The function it returns runs when that pull
  // ends, whatever the outcome.
  pullStarting?: () => () => void;
  // Waits on the relay until the workspace log holds an op past `since`, and
  // resolves whether it does. After every pull the engine waits past that
  // pull's cursor and pulls when this resolves true, so an idle desktop
  // receives another device's edits, including into a document it has open,
  // without polling. A rejection backs the next wait off. The engine aborts
  // `signal` when it no longer needs the answer, and waits for the promise to
  // settle before it waits again or stops. `known` counts the rows this
  // desktop's own uploads added past `since`, which are no change to pull.
  // `holdMs: 0` asks for an answer at once.
  waitForChange?: (
    since: number,
    signal: AbortSignal,
    known?: number,
    holdMs?: number,
  ) => Promise<RelayLogChange>;
  // How long the engine waits after a pass before it pulls again on its own:
  // the fallback for a change `waitForChange` missed. Omitted, the engine
  // pulls only when asked.
  idlePullMs?: number;
  debounceMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

// Why the last pass failed, as far as dohc knows. "server-unreachable" means
// no connection reached the server; "server-busy" means the server answered
// that it is busy, which a later pass fixes by itself; "claim-refused" names a
// refused setup; "workspace-unavailable" means the server answered that it
// doesn't have the workspace for this account, whether it lost its storage or
// access ended, and sync retries in case it comes back. "files-blocked" names
// a file a person can free or an upload that needs the server operator.
// Other failures are "unknown". Their detail
// is the only account of them. One failure runs from the first failed
// pass (`sinceMs`) until a pass succeeds, and `attempts` counts its failed
// passes, so a surface can tell a blip from an outage.
export interface CloudSyncFailure {
  cause:
    | "server-unreachable"
    | "server-busy"
    | "limit-reached"
    | "claim-refused"
    | "workspace-unavailable"
    | "files-blocked"
    | "unknown";
  detail: string;
  sinceMs: number;
  attempts: number;
}

export interface CloudSyncSnapshot {
  claimingIdentity?: boolean;
  syncing: boolean;
  lastSyncedAtMs: number | null;
  pendingChangeCount: number;
  // How many changes the server took from a backlog that is still uploading.
  // Absent once nothing is left to send. No total: the push doesn't say.
  uploadedChangeCount?: number;
  conflictCount: number;
  authExpired: boolean;
  // Sync stopped because the relay does not serve this build's relay API
  // version. Names the side that must update; sync starts again after dohc
  // restarts on a version the relay serves.
  updateRequired?: RelayApiUpdate;
  sharingDeclined: SharingDeclined[];
  ownerAdmissionPending?: OwnerAdmissionPending[];
  syncFailure: CloudSyncFailure | null;
  // A pass someone asked for with retryNow is running.
  retrying: boolean;
  // Another of the owner's computers waits for this workspace's changes.
  anotherListens?: true;
  // How the last try to send files over 10 MB ended.
  largeFiles?: LargeFilesSent;
}

export interface CloudSyncEngine {
  start(): Promise<void>;
  queueSync(): void;
  queuePull(): void;
  queueWatchedUpload(): void;
  // Runs a pass now instead of waiting out the backoff, and settles when it
  // ends. The outcome is in the next snapshot, not in the promise. A pass that
  // does not count as an attempt (a retry on reconnecting or waking) updates
  // a failure's detail without adding to its attempts.
  retryNow(options: { countsAsAttempt: boolean }): Promise<void>;
  // This computer woke or came back online. A failing sync runs a pass now.
  // Once sync works, the wait on the relay reads again, which pulls only if
  // another device changed something. If the relay is still away, this costs
  // one request and leaves the automatic retry where it was.
  reconnect(): Promise<void>;
  // Runs passes until a push leaves nothing behind, so what the workspace
  // recorded before the call is on the relay. Rejects when a pass fails.
  pushRecorded(): Promise<void>;
  drainRecorded(): Promise<void>;
  // One pass for a waiting move. It leaves every ordinary timer alone, and
  // once `signal` aborts it skips its pull. It never rejects.
  catchUp(options: { signal: AbortSignal }): Promise<void>;
  snapshot(): CloudSyncSnapshot;
  stop(): Promise<void>;
}

const DRAIN_EMPTY_PASS_LIMIT = 8;

// Asking whether a server is back costs it nothing while it is away, so a long
// outage doesn't lengthen the wait after it ends. A server that answers with a
// failure still gets the longer waits.
const MAX_UNREACHABLE_WAIT_MS = 30_000;

type PushOutcome = {
  ran?: boolean;
  hasMore: boolean;
  sent?: number;
  held?: number;
  fileSending?: boolean;
};

// While another computer listens, the first edit uploads at once and steady
// edits follow at this pace. Each upload makes that computer pull.
const WATCHED_UPLOAD_INTERVAL_MS = 1_000;

// How long a pass with nothing new here leaves large files alone after a try
// that failed, or that the server refused.
const LARGE_FILES_RETRY_MS = 60_000;
const LARGE_FILES_REFUSED_MS = 10 * 60_000;

// The server checks the same identity on a download.
const IDENTITY_REFUSALS: ReadonlySet<string> = new Set([
  "EPOCH_SUPERSEDED",
  "IDENTITY_NOT_RECOGNIZED",
  "STREAM_IDENTITY_MISMATCH",
]);

// A failed upload doesn't stop the download, except when the download would
// meet the same answer or must wait until the failure is settled.
function endsPass(error: Error): boolean {
  return (
    error instanceof RelayOriginDivergedError ||
    error instanceof RelayUnauthorizedError ||
    error instanceof RelayApiVersionError ||
    error instanceof RelayIdentityMissingError ||
    error instanceof RelayClaimRefusedError ||
    error instanceof RelayWorkspaceUnavailableError ||
    error instanceof EngineWorkspaceShuttingDownError ||
    (error instanceof DaemonRefusalError && IDENTITY_REFUSALS.has(error.wireCode))
  );
}

export function createRelaySyncEngine(options: CloudSyncEngineOptions): CloudSyncEngine {
  const operations = options.operations;
  const debounceMs = options.debounceMs ?? 1500;
  const initialBackoffMs = options.initialBackoffMs ?? 5000;
  const maxBackoffMs = options.maxBackoffMs ?? 5 * 60_000;
  const longestWait = (unreachable: boolean) =>
    unreachable ? Math.min(maxBackoffMs, MAX_UNREACHABLE_WAIT_MS) : maxBackoffMs;

  let syncing = false;
  let claimingIdentity = false;
  let claimRefusal: RelayClaimRefusedError | null = null;
  let claimFailure: unknown;
  let lastSyncedAtMs: number | null = null;
  let pendingChangeCount = 0;
  let uploadedChangeCount = 0;
  let conflictCount = 0;
  let bootstrapPullPending = options.joinBootstrap === true;
  let updateRequired: RelayApiUpdate | null = null;
  let authExpired = false;
  let syncFailure: CloudSyncFailure | null = null;
  let retrying = false;
  // The current pass's upload, refused at one of the relay's limits or failed
  // on its way. The pass still pulls, then fails with this.
  let uploadRefused: Error | null = null;
  // Whether the last failure was an upload's alone, so downloads get through.
  let onlyUploadFailed = false;
  let sharingDeclined: SharingDeclined[] = [];
  // What the last push that wasn't waiting for a file said is held or declined.
  let standing: Pick<PushWorkspaceToRelayResult, "ownerAdmissionPending" | "sharingDeclined"> = {
    ownerAdmissionPending: [],
    sharingDeclined: [],
  };
  let ownerAdmissionPending: OwnerAdmissionPending[] = [];
  let stopped = false;
  let nextBackoffMs = initialBackoffMs;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let continuationTimer: ReturnType<typeof setTimeout> | undefined;
  let backoffTimer: ReturnType<typeof setTimeout> | undefined;
  // A pull the Chats polls asked for while local writes held the debounce.
  let pullTimer: ReturnType<typeof setTimeout> | undefined;
  // When the pending backoff pass is due, so a failed retry someone asked for
  // can keep that deadline instead of moving it.
  let backoffDueAtMs: number | null = null;
  // Set while large files wait for their next try.
  let largeFilesTimer: ReturnType<typeof setTimeout> | undefined;
  // A reopened home can already have files to send. Only a scan can clear
  // this flag, even if an ordinary push drains the backlog during a pull.
  // The pending count can also mean the last pull failed, which should
  // not bypass a refusal.
  let largeFilesPending = true;
  let largeFilesSent: LargeFilesSent | undefined;
  let referenceRevision = 0;
  // The pull a quiet engine makes on its own after `idlePullMs`.
  let idlePullTimer: ReturnType<typeof setTimeout> | undefined;
  // The cursor a reported change was past, until a pass starts to pull it.
  let changeReported: number | undefined;
  // What the pass that just pulled reached. The wait restarts from it once
  // that pass ends: a change reported while the pass still runs would
  // otherwise yield to a pass that has already pulled.
  let pulled: { cursor: number; servedChange: number | undefined; recovered: boolean } | undefined;
  // Passes queued on the chain or running. Each of them pulls, except a
  // guard pass whose move stopped waiting.
  let passesPending = 0;
  let guardPassesPending = 0;
  // Counts change events, so a quiet pass knows whether anything announced
  // `syncing` while it ran.
  let changeEvents = 0;
  let chain: Promise<void> = Promise.resolve();
  let watched = false;
  let detachDurable: (() => void) | undefined;
  let watchedTimer: ReturnType<typeof setTimeout> | undefined;
  let watchedQueued = false;
  let watchedDirty = false;
  let watchedPushPaused = false;
  let lastWatchedStart = -Infinity;
  // Rows the relay confirmed this desktop's watched uploads added past the
  // cursor the wait starts from. Each new cursor starts it again at zero. A
  // row it misses, such as one whose response was lost, wakes one pull.
  let ownAppended = 0;
  // Pulls 30 s after the first counted row, so a count that is wrong can hide
  // another device's row for no longer than that.
  let ownAppendedTimer: ReturnType<typeof setTimeout> | undefined;
  // The wait on the relay for a change past the last pull.
  const watch =
    options.waitForChange &&
    startRelayWatch({
      wait: options.waitForChange,
      // On the pass chain, so no upload runs while the relay counts.
      ownAppends: {
        known: () => ownAppended,
        recheck: (since, signal) => {
          const result = chain.then(() => {
            signal.throwIfAborted();
            return options.waitForChange!(since, signal, ownAppended, 0);
          });
          chain = result.then(
            () => undefined,
            () => undefined,
          );
          return result;
        },
      },
      initialDelayMs: initialBackoffMs,
      maxDelayMs: maxBackoffMs,
      longestAfter: (error) => longestWait(relayIsAway(error)),
      watched: setWatched,
      changed: (since) => {
        // The pass that pulls this change restarts the wait.
        changeReported = since;
        queuePull(true);
      },
      failed: (error) => {
        // The sign-in expired: the engine stops, and the status says so.
        if (error instanceof RelayUnauthorizedError) {
          handleFailure(error, undefined, true);
          return;
        }
        console.error(`[desktop] relay change wait failed for ${options.rootDir}:`, error);
      },
    });

  function emitChange(files = false): void {
    changeEvents += 1;
    options.onChange({ files });
  }

  function setSyncFailure(value: CloudSyncFailure | null): void {
    if (syncFailure === value) return;
    syncFailure = value;
    emitChange();
  }

  // Settles once the wait on the relay has ended.
  function clearTimers(): Promise<void> {
    setWatched(false);
    clearPassTimers();
    clearTimeout(largeFilesTimer);
    largeFilesTimer = undefined;
    forgetOwnAppends();
    return watch?.stop() ?? Promise.resolve();
  }

  // The timers that would start another pass. A pass leaves the wait on the
  // relay running.
  function clearPassTimers(): void {
    cancelWatchedTimer();
    if (continuationTimer !== undefined) {
      clearTimeout(continuationTimer);
      continuationTimer = undefined;
    }
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (backoffTimer !== undefined) {
      clearTimeout(backoffTimer);
      backoffTimer = undefined;
    }
    if (pullTimer !== undefined) {
      clearTimeout(pullTimer);
      pullTimer = undefined;
    }
    if (idlePullTimer !== undefined) {
      clearTimeout(idlePullTimer);
      idlePullTimer = undefined;
    }
  }

  function cancelWatchedTimer(): void {
    if (watchedTimer !== undefined) clearTimeout(watchedTimer);
    watchedTimer = undefined;
  }

  function setWatched(value: boolean): void {
    if (watched === value) return;
    watched = value;
    if (value && !stopped) {
      detachDurable = options.capture.onDurableLocalChange(queueWatchedUpload);
    } else {
      detachDurable?.();
      detachDurable = undefined;
      cancelWatchedTimer();
      watchedDirty = false;
    }
  }

  function queueWatchedUpload(): void {
    if (!watched || stopped) return;
    watchedDirty = true;
    watchedPushPaused = false;
    scheduleWatchedUpload();
  }

  function canUploadWatched(): boolean {
    return (
      watched &&
      !stopped &&
      !options.capture.shuttingDown &&
      !claimRefusal &&
      !bootstrapPullPending &&
      !syncFailure &&
      backoffTimer === undefined &&
      passesPending === 0
    );
  }

  function scheduleWatchedUpload(): void {
    if (
      !watchedDirty ||
      watchedPushPaused ||
      watchedQueued ||
      watchedTimer !== undefined ||
      !canUploadWatched()
    )
      return;
    const delay = Math.max(0, lastWatchedStart + WATCHED_UPLOAD_INTERVAL_MS - Date.now());
    if (delay === 0) runWatchedUpload();
    else
      watchedTimer = setTimeout(() => {
        watchedTimer = undefined;
        runWatchedUpload();
      }, delay);
  }

  async function pushOnce() {
    const result = await pushWithIdentity({ push: () => operations.push(), claim });
    if (result.fileSending) return { ...result, ...standing };
    // Only these two. The rest of an answer is about its own push.
    standing = {
      ownerAdmissionPending: result.ownerAdmissionPending,
      sharingDeclined: result.sharingDeclined,
    };
    const held = result.ownerAdmissionPending.some((pending) => pending.historyHeld);
    const hasMore = result.hasMore && !held;
    uploadedChangeCount = hasMore && result.pushed > 0 ? uploadedChangeCount + result.pushed : 0;
    return { ...result, hasMore };
  }

  // A fresh origin sends its changes again, so their count starts over.
  async function recoverOrigin() {
    await operations.recoverOrigin();
    uploadedChangeCount = 0;
  }

  // Shares the ordinary pass chain; this pass only pushes, so it stays off the
  // capture chain like every push.
  function runWatchedUpload(): void {
    watchedQueued = true;
    const result = chain
      .then(async () => {
        if (!watchedDirty || watchedPushPaused || !canUploadWatched()) return;
        const before = visibleState();
        const eventsBefore = changeEvents;
        try {
          watchedDirty = false;
          lastWatchedStart = Date.now();
          const pushed = await pushOnce();
          countOwnAppends(pushed.pushed);
          watchedDirty ||= pushed.fileSending || (pushed.pushed > 0 && pushed.hasMore);
          watchedPushPaused = pushed.pushed === 0 && !watchedDirty;
          // A push reports every decline that stands, so one it leaves out has cleared.
          sharingDeclined = mergeSharingDeclined(pushed.sharingDeclined);
          ownerAdmissionPending = pushed.ownerAdmissionPending;
          if (ownerAdmissionPending.length > 0 && !pushed.hasMore) scheduleBackoff();
        } catch (error) {
          cancelWatchedTimer();
          if (error instanceof RelayOriginDivergedError) {
            watchedPushPaused = true;
            queuePull();
          } else {
            // Nothing was downloaded, so only a limit says the relay answers.
            if (error instanceof RelayLimitReachedError) onlyUploadFailed = true;
            handleFailure(error, undefined, true);
          }
        } finally {
          if (visibleState() !== before && changeEvents === eventsBefore) emitChange();
        }
      })
      .finally(() => {
        watchedQueued = false;
        scheduleWatchedUpload();
      });
    chain = result.catch(() => undefined);
  }

  // Wait past the cursor a successful pull reached. A pull that served a
  // reported change and did not move past it would see the same change at
  // once, so that wait backs off instead of turning into a loop of passes.
  function watchPast(cursor: number, servedChange: number | undefined, recovered: boolean): void {
    forgetOwnAppends();
    watch?.watchPast(cursor, servedChange !== undefined && cursor <= servedChange, recovered);
  }

  function countOwnAppends(rows: number): void {
    if (!watch || rows <= 0 || stopped) return;
    ownAppended += rows;
    ownAppendedTimer ??= setTimeout(() => {
      ownAppendedTimer = undefined;
      queuePull();
    }, 30_000);
  }

  function forgetOwnAppends(): void {
    ownAppended = 0;
    if (ownAppendedTimer !== undefined) clearTimeout(ownAppendedTimer);
    ownAppendedTimer = undefined;
  }

  // A pull that records no local change, so it cannot show "Local changes".
  // The Chats polls ask for one, and so does the relay when another device
  // appends. It yields to a queued or running pass and to failure backoff,
  // because those pull too. Each local write restarts the debounce, so the
  // pull keeps its own deadline: steady writes cannot postpone it past one
  // debounce interval. A guard pass may skip its pull, so it never serves this one.
  function queuePull(fromWatch = false): void {
    if (stopped) return;
    if (passesPending > guardPassesPending || backoffTimer !== undefined || pullTimer !== undefined)
      return;
    // Our own append wakes the held read too. Give queued durable uploads the
    // same fixed pull deadline as local writes waiting on the settle debounce.
    const uploading =
      fromWatch && watched && (watchedQueued || watchedDirty || watchedTimer !== undefined);
    if (debounceTimer === undefined && !uploading) {
      void runPass(false, true);
      return;
    }
    pullTimer = setTimeout(() => {
      pullTimer = undefined;
      void runPass(false, true);
    }, debounceMs);
  }

  // The last pass to finish arms the next idle pull, so a quiet workspace
  // pulls once per interval and a busy one never waits on this timer. After a
  // failure the backoff owns the retry.
  function scheduleIdlePull(): void {
    const delay = options.idlePullMs;
    if (delay === undefined || stopped || claimRefusal) return;
    if (passesPending > 0 || backoffTimer !== undefined || idlePullTimer !== undefined) return;
    idlePullTimer = setTimeout(() => {
      idlePullTimer = undefined;
      void runPass(false, true);
    }, delay);
  }

  // After a pass someone asked for fails, `keepDueAtMs` is the automatic
  // pass it displaced: their retry says nothing new about the outage, so the
  // next automatic pass stays where it was, and the interval does not grow.
  // Only a server that is away brings that pass forward.
  // An automatic retry has no argument. A manual one passes null if it displaced no timer.
  function scheduleBackoff(keepDueAtMs?: number | null): void {
    if (stopped || backoffTimer !== undefined) return;
    const longestMs = longestWait(syncFailure?.cause === "server-unreachable");
    const wait = keepDueAtMs == null ? nextBackoffMs : Math.max(0, keepDueAtMs - Date.now());
    const delay = Math.min(longestMs, wait);
    if (keepDueAtMs === undefined) nextBackoffMs = Math.min(maxBackoffMs, nextBackoffMs * 2);
    backoffDueAtMs = Date.now() + delay;
    backoffTimer = setTimeout(() => {
      backoffTimer = undefined;
      if (stopped) return;
      void runPass(false);
    }, delay);
  }

  function handleFailure(
    error: unknown,
    displacedDueAtMs: number | null | undefined,
    countsAsAttempt: boolean,
  ): void {
    // Quit stopped waiting for the relay. Nothing failed, and sync is ending.
    if (error instanceof EngineWorkspaceShuttingDownError) return;
    if (error instanceof RelayUnauthorizedError) {
      authExpired = true;
      stopped = true;
      // The expired sign-in is the state now; an older failure is not.
      syncFailure = null;
      void clearTimers();
      emitChange();
      return;
    }
    // Retrying cannot help until one side updates, so sync stops and says which.
    if (error instanceof RelayApiVersionError) {
      updateRequired = error.update;
      stopped = true;
      syncFailure = null;
      void clearTimers();
      emitChange();
      return;
    }
    // A live edit or a reopened journal can have work this session never counted.
    // An upload that failed along with the download can have had nothing to send.
    if (
      onlyUploadFailed ||
      uploadRefused instanceof RelayLimitReachedError ||
      error instanceof RelayLimitReachedError
    )
      pendingChangeCount = Math.max(1, pendingChangeCount);
    const claimRefused = error instanceof RelayClaimRefusedError;
    if (claimRefused) {
      claimRefusal = error;
    }
    const blocked = blockedFilesWords(error);
    setSyncFailure({
      cause: claimRefused
        ? "claim-refused"
        : error instanceof RelayUnreachableError && !onlyUploadFailed
          ? "server-unreachable"
          : error instanceof RelayBusyError
            ? "server-busy"
            : error instanceof RelayWorkspaceUnavailableError && error.answered
              ? "workspace-unavailable"
              : error instanceof RelayLimitReachedError
                ? "limit-reached"
                : blocked !== null
                  ? "files-blocked"
                  : "unknown",
      detail: claimRefused
        ? error.message
        : (blocked ?? (error instanceof Error ? `${error.name}: ${error.message}` : String(error))),
      sinceMs: syncFailure?.sinceMs ?? Date.now(),
      attempts: syncFailure ? syncFailure.attempts + (countsAsAttempt ? 1 : 0) : 1,
    });
    console.error(`[desktop] relay sync failed for ${options.rootDir}:`, error);
    if (claimRefused) return;
    scheduleBackoff(displacedDueAtMs);
  }

  async function claim(): Promise<void> {
    claimingIdentity = true;
    emitChange();
    try {
      // The daemon reuses its durable identity if a previous claim lost its response.
      await operations.claim();
    } catch (error) {
      claimFailure = error;
      if (error instanceof RelayClaimRefusedError) claimRefusal = error;
      throw error;
    } finally {
      claimingIdentity = false;
      emitChange();
    }
  }

  // Resolves true when the workspace pull applied ops or held ones it fetched,
  // the pass moved to a fresh origin, or the shared-channel pass applied ops. A held op, such as a newer save
  // behind an open conflict, changes what an open review shows though nothing
  // applied. The echo of this computer's own upload is skipped, so it stays
  // quiet. The shared-channel pass tells the renderer itself, and the
  // renderer then reads `syncing`, so a quiet pass must announce that it ended.
  async function doPass(
    retryClaim: boolean,
    pushed?: PushOutcome,
    guard?: { signal: AbortSignal },
  ): Promise<boolean> {
    let beforePending = pendingChangeCount;
    const failureBefore = syncFailure;
    const bootstrapPass = bootstrapPullPending;
    // This pass pulls whatever change the relay reported before it started.
    const servedChange = changeReported;
    changeReported = undefined;
    let passOwnerPending = ownerAdmissionPending;
    let pushHasMore = false;
    let rebased = false;
    const push = async () => {
      uploadRefused = null;
      claimFailure = undefined;
      beforePending = pendingChangeCount;
      if (retryClaim) {
        retryClaim = false;
        await claim();
      }
      let result: Awaited<ReturnType<typeof pushOnce>>;
      try {
        result = await pushOnce();
      } catch (error) {
        if (!(error instanceof Error) || error === claimFailure || endsPass(error)) throw error;
        uploadRefused = error;
        return;
      }
      passOwnerPending = result.ownerAdmissionPending;
      pushHasMore = result.hasMore;
      if (pushed) {
        pushed.ran = true;
        pushed.hasMore = result.hasMore;
        pushed.fileSending = result.fileSending === true;
        pushed.sent = (pushed.sent ?? 0) + result.pushed;
        pushed.held = result.ownerAdmissionPending.length;
      }
      if (watched) watchedDirty ||= result.hasMore;
    };
    // New large uploads can wait without blocking the pass. Once a change
    // names a completed upload, a push must restore it if the server lost it.
    const sendLargeFiles = async () => {
      if (pushed || guard || uploadRefused || stopped) return;
      if (largeFilesTimer !== undefined && !retrying && !largeFilesPending) return;
      if (pushHasMore) {
        largeFilesPending = true;
        return;
      }
      clearTimeout(largeFilesTimer);
      largeFilesTimer = undefined;
      largeFilesPending = false;
      let retryMs = LARGE_FILES_RETRY_MS;
      let sent: LargeFilesSent | undefined;
      try {
        sent = await operations.sendLargeFiles();
        largeFilesSent = sent;
        retryMs =
          !sent.accepted || (!sent.hasMore && sent.refused.length > 0) ? LARGE_FILES_REFUSED_MS : 0;
      } catch (error) {
        // A retry may have made progress before it was interrupted.
        largeFilesSent = undefined;
        if (error instanceof Error && endsPass(error)) throw error;
        console.error(`[desktop] sending large files failed for ${options.rootDir}:`, error);
      }
      if (stopped) return;
      if (retryMs > 0) {
        const timer = setTimeout(() => {
          // A pull still in flight can fail and set its own backoff. Let that
          // pass finish before asking for a retry, unless it already sent.
          void chain.then(() => {
            if (largeFilesTimer !== timer) return;
            largeFilesTimer = undefined;
            // A queued sharing pass can take this pull without sending parts.
            largeFilesPending = true;
            queuePull();
          });
        }, retryMs);
        largeFilesTimer = timer;
      }
      if (sent?.accepted) largeFilesPending ||= sent.hasMore;
      // The engine journals each completed file. A later error or refusal
      // can lose the batch result after earlier files are ready to publish.
      if (!sent?.accepted || sent.hasChanges) await push();
    };
    let pageWritten = false;
    const stoppedWaiting = new Error("The move stopped waiting while large files arrived.");
    const endIfStopped = () => {
      if (stopped) throw new EngineWorkspaceShuttingDownError();
      if (guard?.signal.aborted) throw stoppedWaiting;
    };
    // Undefined when a move stopped waiting before everything had arrived.
    const pull = async (): Promise<PullWorkspaceFromRelayResult | undefined> => {
      const ended = options.pullStarting?.();
      try {
        return await operations.pull(
          (apply) =>
            options.capture.runRelaySync((materializePage) =>
              apply(async (changed) => {
                try {
                  await materializePage(changed);
                } finally {
                  pageWritten = true;
                  options.pagePulled?.(changed);
                }
              }),
            ),
          // Large files can take many minutes. Edits made meanwhile don't wait for them,
          // unless an upload failed. That one waits for its next try.
          async () => {
            endIfStopped();
            if (bootstrapPass || uploadRefused !== null) return;
            await push();
            endIfStopped();
          },
        );
      } catch (error) {
        if (error !== stoppedWaiting) throw error;
        return undefined;
      } finally {
        ended?.();
      }
    };
    if (!bootstrapPass) {
      try {
        await push();
        await sendLargeFiles();
      } catch (error) {
        if (!(error instanceof RelayOriginDivergedError)) throw error;
        // The local engine.db was restored-from-older or cloned, so its
        // origin diverged from the relay's authoritative record. Re-baseline
        // onto a fresh origin — preserving local-only work as conflicts where
        // it clashes, never dropping it — then push under the fresh origin.
        await recoverOrigin();
        rebased = true;
        await push();
        await sendLargeFiles();
      }
    }
    // A move that stopped waiting needs no pull, and neither does an engine
    // stopped during an upload that failed. Unless it recovered the origin or
    // wrote a page, the pass then changes nothing a person sees. A bootstrap
    // engine stays pull-only, and the change it would have served waits for the
    // next pull.
    const pullUnneeded = () => guard?.signal.aborted || (stopped && uploadRefused !== null);
    const skipPull = () => {
      changeReported ??= servedChange;
      if (uploadRefused) throw uploadRefused;
      return rebased || pageWritten;
    };
    if (pullUnneeded()) return skipPull();
    let pullResult: PullWorkspaceFromRelayResult | undefined;
    try {
      pullResult = await pull();
    } catch (error) {
      if (!(error instanceof RelayOriginDivergedError)) throw error;
      // A pull can find that this machine's local origin disagrees with its
      // own relay echo. Re-baseline that origin, preserve its local suffix,
      // and retry the pass instead of backing off against the same page.
      await recoverOrigin();
      rebased = true;
      if (!bootstrapPass) {
        await push();
        await sendLargeFiles();
      }
      if (pullUnneeded()) return skipPull();
      pullResult = await pull();
    }
    if (!pullResult) return skipPull();
    if (pullResult.referencesChanged) referenceRevision += 1;
    // Only a fully successful pull (materialized + cursor committed inside
    // runRelaySync) completes the bootstrap; a throw above leaves the next
    // retry pull-only.
    bootstrapPullPending = false;
    const recovered = failureBefore !== null && !(uploadRefused && onlyUploadFailed);
    pulled = { cursor: pullResult.nextCursor, servedChange, recovered };
    // Before anything reads the open conflicts, so nobody is asked about two
    // changes to different widgets. The next pass uploads the result. A page
    // fetched again doesn't count the conflicts its first try opened.
    let combinedCanvas = false;
    if (pullResult.conflictsOpened > 0 || pullResult.refetched || conflictCount > 0) {
      try {
        if ((await options.capture.combineCanvasLayouts()) > 0) {
          combinedCanvas = true;
          pushHasMore = true;
          if (pushed) pushed.hasMore = true;
        }
      } catch (error) {
        // It may have written some layouts first.
        combinedCanvas = true;
        console.error(`[desktop] combining canvas layouts failed for ${options.rootDir}:`, error);
      }
    }
    const applied = pullResult.applied > 0 || pullResult.refetched;
    if (options.afterSuccessfulPull) {
      try {
        await options.afterSuccessfulPull({
          recovered,
          applied,
          uploadRefused: uploadRefused !== null,
          fastForwardedPaths: pullResult.fastForwardedPaths,
        });
      } catch (error) {
        console.error(`[desktop] post-pull work failed for ${options.rootDir}:`, error);
      }
    }
    // Shared channels ride the same cadence but never gate the pass: chat
    // replay touches no workspace files, so it runs outside runRelaySync's
    // capture gate, and its failures are contained here.
    let sharedChannelsApplied = false;
    if (options.syncSharedChannels) {
      try {
        sharedChannelsApplied = await options.syncSharedChannels();
      } catch (error) {
        console.error(`[desktop] shared channel sync failed for ${options.rootDir}:`, error);
      }
    }
    conflictCount = await options.capture.countOpenConflicts();
    ownerAdmissionPending = passOwnerPending;
    // A push reports every decline that stands, so only one that got through
    // says which have cleared.
    sharingDeclined = mergeSharingDeclined([
      ...standing.sharingDeclined,
      ...(pullResult.sharingDeclined ?? []),
    ]);
    standing = { ...standing, sharingDeclined };
    if (uploadRefused) throw uploadRefused;
    // Sharing and waiting moves can take the next pass without sending parts.
    // A new edit may be outside the scan that just finished. Its own timer
    // schedules the next pass, but the intervening push cannot clear it.
    const continuePush = pushHasMore || (largeFilesPending && debounceTimer === undefined);
    pushHasMore ||= largeFilesPending;
    // A reopened journal can have more to push before this session sees
    // its first edit. Keep at least one pending until a pass drains it.
    pendingChangeCount = Math.max(
      ownerAdmissionPending.length,
      pushHasMore ? Math.max(1, pendingChangeCount) : pendingChangeCount - beforePending,
    );
    // A bounded push that leaves changes behind has not synced them.
    if (!pushHasMore) lastSyncedAtMs = Date.now();
    nextBackoffMs = initialBackoffMs;
    onlyUploadFailed = false;
    setSyncFailure(null);
    if (ownerAdmissionPending.length > 0 && !pushHasMore) scheduleBackoff();
    // A bounded push leaves the rest to another pass, and each pass releases
    // the capture chain after its pull, so document opens and writes can
    // proceed between them. Bootstrap also needs a normal pass after its
    // initial pull. After a guard pass the continuation waits one debounce,
    // so the waiting move queues its capture work first. Writes and later
    // guards do not move it.
    if (
      (continuePush || bootstrapPass) &&
      !stopped &&
      !(guard && continuationTimer !== undefined)
    ) {
      continuationTimer = setTimeout(
        () => {
          continuationTimer = undefined;
          void runPass(false);
        },
        guard ? debounceMs : 0,
      );
    }
    // Work held from an earlier pull, or a retry of one cut off, writes files
    // while every op it fetched counts as skipped.
    return (
      rebased ||
      applied ||
      combinedCanvas ||
      pullResult.fetched > pullResult.skipped ||
      pullResult.fastForwardedPaths.length > 0 ||
      pullResult.conflictsOpened > 0 ||
      sharedChannelsApplied
    );
  }

  // What the snapshot shows a person. `syncing` and `lastSyncedAtMs` move on
  // every pass, so they do not count.
  function visibleState(): string {
    return JSON.stringify([
      pendingChangeCount,
      uploadedChangeCount,
      conflictCount,
      sharingDeclined,
      ownerAdmissionPending,
      largeFilesSent,
      referenceRevision,
    ]);
  }

  async function afterPass(failed: boolean): Promise<boolean> {
    if (!options.afterPass) return false;
    try {
      return await options.afterPass({ failed });
    } catch (error) {
      console.error(`[desktop] after-pass check failed for ${options.rootDir}:`, error);
      return false;
    }
  }

  function mergeSharingDeclined(declines: readonly SharingDeclined[]): SharingDeclined[] {
    const byObject = new Map<string, SharingDeclined>();
    for (const declined of declines) {
      byObject.set(JSON.stringify([declined.versionId, declined.objectId]), declined);
    }
    return [...byObject.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  // A quiet pass serves queuePull. Each change event refreshes Chats, so a
  // quiet pass announces nothing at its start, and at its end only when it
  // applied or held ops, changed what the snapshot shows, or something announced
  // `syncing` while it ran. An idle poll then costs one pass and wakes nothing.
  // `retry` marks a pass someone asked for with retryNow. `pushed` learns
  // whether the pass's push left more behind.
  function runPass(
    rethrow: boolean,
    quiet = false,
    retry?: { countsAsAttempt: boolean },
    pushed?: PushOutcome,
    // A guard pass never cancels, moves or re-arms ordinary work.
    guard?: { signal: AbortSignal },
  ): Promise<void> {
    passesPending += 1;
    if (guard) guardPassesPending += 1;
    // This pass pulls, so it serves a pull waiting on its own deadline.
    if (!guard && pullTimer !== undefined) {
      clearTimeout(pullTimer);
      pullTimer = undefined;
    }
    if (!guard && idlePullTimer !== undefined) {
      clearTimeout(idlePullTimer);
      idlePullTimer = undefined;
    }
    const result = chain.then(async () => {
      try {
        if (stopped || (claimRefusal && !retry?.countsAsAttempt) || guard?.signal.aborted) return;
        // Checked when its turn comes: the pass it waited for may have failed,
        // and running now would repeat a failing upload ahead of its backoff.
        if (guard && syncFailure) return;
        const retryClaim = claimRefusal !== null && retry?.countsAsAttempt === true;
        if (retry?.countsAsAttempt) claimRefusal = null;
        // A retry someone asked for keeps the automatic pass it displaces, in
        // case it fails. `undefined` marks an automatic pass.
        const displacedDueAtMs = retry
          ? backoffTimer !== undefined
            ? backoffDueAtMs
            : null
          : undefined;
        // This pass carries everything queued so far, so any timer waiting to
        // start another is now stale. Its own outcome sets the next one. Done
        // here, in the serialized lifecycle, so a pass that ends before this
        // one starts cannot leave its backoff behind.
        if (!guard) clearPassTimers();
        // Its push covers edits already queued.
        if (!bootstrapPullPending) watchedDirty = false;
        watchedPushPaused = false;
        const eventsBefore = changeEvents;
        const stateBefore = visibleState();
        const conflictsBefore = conflictCount;
        let received = false;
        // A pass that throws may have written the pages it pulled first.
        let files = true;
        let failed = false;
        let statusChanged = false;
        syncing = true;
        retrying = retry !== undefined;
        if (!quiet) emitChange();
        try {
          received = await doPass(retryClaim, pushed, guard);
          files = received || conflictCount !== conflictsBefore;
        } catch (error) {
          failed = !(error instanceof EngineWorkspaceShuttingDownError);
          // A pass that skipped its download learned nothing about the relay.
          if (error !== uploadRefused) onlyUploadFailed = false;
          else if (pulled !== undefined || error instanceof RelayLimitReachedError)
            onlyUploadFailed = true;
          handleFailure(error, displacedDueAtMs, retry?.countsAsAttempt ?? true);
          // The status names a pull that failed after a failed upload, but
          // whoever waits here waits on the upload, and sync still retries.
          if (rethrow) throw stopped || !failed ? error : (uploadRefused ?? error);
        } finally {
          uploadRefused = null;
          statusChanged = await afterPass(failed);
          syncing = false;
          retrying = false;
          if (
            !quiet ||
            received ||
            statusChanged ||
            changeEvents !== eventsBefore ||
            visibleState() !== stateBefore
          ) {
            emitChange(files || statusChanged);
          }
        }
      } finally {
        passesPending -= 1;
        if (guard) guardPassesPending -= 1;
        if (pulled !== undefined) {
          const { cursor, servedChange, recovered } = pulled;
          pulled = undefined;
          // The pass can still fail after its pull, and then nothing recovered,
          // unless only its upload failed.
          watchPast(cursor, servedChange, recovered && (syncFailure === null || onlyUploadFailed));
        }
        scheduleIdlePull();
        scheduleWatchedUpload();
      }
    });
    chain = result.catch(() => undefined);
    return result;
  }

  function retryNow(options: { countsAsAttempt: boolean }): Promise<void> {
    if (stopped) return Promise.resolve();
    return runPass(false, false, options);
  }

  return {
    start() {
      return runPass(true);
    },

    queueSync() {
      if (stopped) return;
      largeFilesPending = true;
      pendingChangeCount += 1;
      emitChange();
      if (backoffTimer !== undefined) return;
      if (debounceTimer !== undefined) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        void runPass(false);
      }, debounceMs);
    },

    queuePull,
    queueWatchedUpload,

    retryNow,

    async reconnect() {
      if (!syncFailure) {
        watch?.probe();
        return;
      }
      // A pass that works starts the wait again if it was backing off or the
      // cursor moved. A held read it left alone may sit on a dead connection.
      const held = watch?.reading();
      await retryNow({ countsAsAttempt: false });
      const receives = !syncFailure || onlyUploadFailed;
      if (receives && held !== undefined && watch?.reading() === held) watch.probe();
    },

    async pushRecorded() {
      // A pass that does not push, as when sync stopped, ends the loop.
      for (;;) {
        if (stopped) return;
        const pushed = { hasMore: false };
        await runPass(true, false, undefined, pushed);
        if (!pushed.hasMore) return;
      }
    },

    async drainRecorded() {
      let emptyPasses = 0;
      for (;;) {
        if (claimRefusal) throw claimRefusal;
        if (stopped)
          throw new Error(
            "dohc could not send changes to your server because sync stopped for this workspace.",
          );
        const pushed: PushOutcome & { sent: number; held: number } = {
          ran: false,
          hasMore: true,
          sent: 0,
          held: 0,
        };
        await runPass(true, false, undefined, pushed);
        if (!pushed.ran) continue;
        // A file on its way is progress. One that stops moving fails the pass.
        emptyPasses =
          pushed.hasMore && pushed.sent === 0 && !pushed.fileSending ? emptyPasses + 1 : 0;
        if (emptyPasses === DRAIN_EMPTY_PASS_LIMIT)
          throw new Error(
            `dohc could not send changes to your server. It took none of them ${DRAIN_EMPTY_PASS_LIMIT} times in a row and said more were waiting.`,
          );
        if (pushed.hasMore) continue;
        if (pushed.held === 1)
          throw new Error(
            "dohc could not send every change to your server yet. 1 change is waiting for the owner to admit it.",
          );
        if (pushed.held > 1)
          throw new Error(
            `dohc could not send every change to your server yet. ${pushed.held} changes are waiting for the owner to admit them.`,
          );
        return;
      }
    },

    catchUp({ signal }) {
      if (stopped || signal.aborted) return Promise.resolve();
      return runPass(false, true, undefined, undefined, { signal });
    },

    snapshot() {
      return {
        syncing,
        claimingIdentity,
        lastSyncedAtMs,
        pendingChangeCount,
        ...(uploadedChangeCount > 0 ? { uploadedChangeCount } : {}),
        conflictCount,
        authExpired,
        ...(updateRequired ? { updateRequired } : {}),
        ownerAdmissionPending: ownerAdmissionPending.map((pending) => ({ ...pending })),
        sharingDeclined: sharingDeclined.map((declined) => ({ ...declined })),
        syncFailure: syncFailure ? { ...syncFailure } : null,
        retrying,
        ...(watched ? { anotherListens: true as const } : {}),
        ...(largeFilesSent ? { largeFiles: largeFilesSent } : {}),
      };
    },

    async stop() {
      stopped = true;
      await Promise.all([clearTimers(), chain]);
    },
  };
}
