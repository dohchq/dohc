import type { AccessRefreshResult } from "@dohc/workspace-contracts/access";
import type { RegistryEntry, ShareViewIdentity } from "../workspaces/registryStore";
import type { SyncHistory } from "../workspaces/syncHistory";
import type { ReachRoster } from "@dohc/automation-executor/automation-reach";
import { RELAY_FETCH_TIMEOUT_MS } from "../workspaces/sharedChannels";
import {
  readStoredRoster,
  ownerRoster,
  UNUSABLE_ROSTER,
  type ListedGrant,
  type RosterAnswer,
  type RosterListing,
  type HistoryAccount,
} from "@dohc/automation-executor/roster-listing";

export const SHARE_ROSTER_REFRESH_MS = 10 * 60_000;
// Before a run, a roster listed longer ago than this is listed again if the
// relay answers. Listings are also at most this frequent when they fail.
export const SHARE_ROSTER_FRESH_MS = 60_000;
// How long a listing stays fresh. The timer lists again a minute before this
// lapses, so a listing that answers within a minute keeps it fresh.
const SHARE_ROSTER_FRESH_FOR_MS = SHARE_ROSTER_REFRESH_MS + SHARE_ROSTER_FRESH_MS;
// How long a share's check waits for a running pull before it lists.
const SHARE_PULL_WAIT_MS = 10_000;
// While listings get no usable answer, a Room's write lists again at most this often.
const ROOM_UNANSWERED_RELIST_MS = 15_000;
// While agents wait on a home's Rooms, each check starts at least the next of
// these after the one before, and then a minute after. A listing that lets
// the Rooms be checked starts them over.
export const ROOM_CHECK_GAPS_MS = [2_000, 5_000, 15_000, 60_000] as const;
// The Room checks of every home on one relay account share an allowance: this
// many at once, then one each ROOM_CHECK_REFILL_MS. The relay limits each
// owner's listings of their webhooks to 30 at once, then one a second.
const ROOM_CHECK_BURST = 10;
const ROOM_CHECK_REFILL_MS = 4_000;
const NOT_OPEN: ReachRoster = {
  kind: "unknown",
  problem: { kind: "unchecked", next: "Open this workspace, then try again." },
};
const SYNC_AGAIN = "Sync this workspace in Settings › Sync and sharing, then try again.";

/**
 * The stored copy. `version` rises when the listing changes.
 * `pulledAfter` records that this computer started a pull from the relay
 * after this listing started, so the pull may have brought changes the
 * listing did not see. It is written before the pull request is sent, and
 * only the next listing replaces it.
 */
export type RosterObservation = {
  listing: RosterListing | null;
  checkedAtMs: number | null;
  freshness: "fresh" | "stale" | "unknown";
  /** A pull started since this listing, so it may have brought a share the listing didn't see. */
  pulled?: true;
};

export type ShareRoster = RosterListing & {
  version: number;
  listedAtMs: number;
  pulledAfter?: true;
};

/**
 * What the reach check knows on this computer.
 *
 * `latest` is a listing this computer learned but could not save yet. It is
 * newer than the registry's copy, so it wins. `next` is what a person can do
 * when dohc has no listing it can use. `localPersonId` is this computer's
 * own id for its person, given only for a workspace proved never shared.
 * `history` is what the folder's record says for a workspace with no
 * server connection in the registry.
 */
export function reachRosterFor(input: {
  entry: RegistryEntry;
  localUserId: string | null;
  localPersonId: string | null;
  history: SyncHistory | null;
  latest: RosterListing | null;
  next: string;
}): ReachRoster {
  const { entry } = input;
  if (entry.shareView) return { kind: "shared-view" };
  const remote = entry.remote ?? entry.pausedRemote;
  if (!remote && (input.history === "synced" || input.history === "unknown")) {
    return { kind: "unknown", problem: { kind: "unchecked", next: SYNC_AGAIN } };
  }
  // Only this computer's person can edit a workspace that does not sync, even
  // with no account signed in.
  if (!remote) {
    const local = input.localPersonId === null ? {} : { localPersonId: input.localPersonId };
    return { kind: "owner", ownerUserId: input.localUserId, grants: [], ...local };
  }
  // The registry is a file on disk. A copy it cannot read is unchecked, not empty.
  return ownerRoster(remote.ownerUserId, input.latest ?? entry.shareRoster, input.next);
}

interface RosterState {
  timer: ReturnType<typeof setInterval> | null;
  // When the last listing started, on a clock that never steps backwards.
  // It only paces listings.
  lastAttemptMs: number | null;
  // Pulls this computer started for the workspace in this session, and how
  // many are still running.
  pullStarts: number;
  pullsRunning: number;
  // Called when the last running pull ends.
  pullsEnded: Array<() => void>;
  // A pull mark could not be saved. The roster is unknown until a mark or an
  // answered listing is saved.
  markFailed: boolean;
  // Set while listings get no answer, and cleared only when one answers.
  // `partial` is true when the relay answered part of one of them.
  noAnswer: { next: string; partial: boolean } | null;
  // A listing the registry has not saved yet.
  unsaved: {
    listing: RosterListing;
    pulledAfter: boolean;
    listedAtMs: number;
    context: unknown;
  } | null;
  running: Promise<"requested" | "unavailable"> | null;
  again: boolean;
  // The listing a paced request scheduled. `settle` resolves its waiters with
  // whichever listing replaces it, or with unavailable when the roster closes.
  // `room` is true while only agents waiting on a Room want it.
  retry: {
    timer: ReturnType<typeof setTimeout>;
    listed: Promise<"requested" | "unavailable">;
    settle: (status: Promise<"requested" | "unavailable"> | "unavailable") => void;
    room: boolean;
  } | null;
  changeGeneration: number;
  checkedAtMs: number | null;
  checkedContext: unknown;
  invalidated: boolean;
  retired: boolean;
  parsedSource: unknown;
  parsed: RosterListing | null;
  // The Room check under way or due, whether an agent asked for the one under
  // way, when the last one started, when the next may start and how many ran
  // since a usable listing. Whether an agent asked since the last wake, and
  // how many wait. Whether checks wait for the
  // paced listing because the last one gave no usable answer, and whether
  // that listing answered with nothing usable.
  roomCheck: Promise<unknown> | null;
  roomCheckAsked: boolean;
  roomNext: ReturnType<typeof setTimeout> | null;
  roomCheckedAtMs: number | null;
  roomNextAtMs: number;
  roomChecks: number;
  roomWaits: boolean;
  roomWaiters: number;
  roomPaced: boolean;
  answeredUnusable: boolean;
}

// One relay account's Room checks: what is left of its allowance, when that
// was counted, and the checks waiting their turn. A turn its check no
// longer needs when it comes up is given back without listing.
interface RoomAllowance {
  left: number;
  atMs: number;
  turns: Array<{ state: RosterState; needed: () => boolean; take: (taken: boolean) => void }>;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Keeps each open workspace's roster current: at open, after this computer
 * changes a share, when relay sync recovers, and every 10 minutes. The
 * executor asks `forRun` before a run.
 *
 * While listings get no answer, the cached roster stands in only if this
 * computer has not pulled from the relay since that roster was listed. A
 * pull can bring an automation from someone whose grant the cached roster
 * does not show, so after one the roster is unknown until a listing answers.
 * The registry records the pull before its request is sent, so neither a
 * crash nor a lost response can hide it. When the registry cannot record it,
 * the pull does not run. The pull does not say who wrote what
 * it brought, so a person's own changes from another computer count too.
 */
export function createShareRosters(dependencies: {
  findWorkspace(workspaceId: string): RegistryEntry | null;
  saveRoster(
    workspaceId: string,
    listing: RosterListing,
    pulledAfter: boolean,
    listedAtMs: number,
  ): void;
  // Records that a pull started after the stored listing.
  markRosterPulled(workspaceId: string): void;
  listRoster(workspace: RegistryEntry): Promise<RosterAnswer>;
  localUserId(): Promise<string | null>;
  /** This computer's own id for its person, when the workspace is proved never shared; otherwise null. */
  localPersonId(workspace: RegistryEntry): Promise<string | null>;
  /** What the folder's record says about whether the workspace ever synced. */
  syncHistory(workspace: RegistryEntry): Promise<SyncHistory>;
  logError(workspaceId: string, error: unknown): void;
  /** Shares changed. The listing that says how may take a while. */
  onChanged?(workspaceId: string): void;
  /** A listing answered, so claims waiting to check who can edit can run. */
  onListed?(workspaceId: string): void;
  /** A listing answered after `checkRoom` asked, so agents waiting on a Room can read again. */
  onRoomListed?(workspaceId: string): void;
  /** A listing got no answer, so what the roster says is in doubt until one does. */
  onUnanswered?(workspaceId: string): void;
  // A clock that never steps backwards, for pacing listings.
  nowMs?: () => number;
  wallNowMs?: () => number;
  /** Account session and physical attachment identity, compared before publication. */
  context?(workspaceId: string): unknown;
}) {
  const wallNowMs = dependencies.wallNowMs ?? Date.now;
  const context = dependencies.context ?? (() => null);
  const nowMs = dependencies.nowMs ?? (() => performance.now());
  const states = new Map<string, RosterState>();
  const allowances = new Map<string, RoomAllowance>();

  function stateFor(workspaceId: string): RosterState {
    let state = states.get(workspaceId);
    if (!state || state.retired) {
      state = {
        timer: null,
        lastAttemptMs: null,
        pullStarts: 0,
        pullsRunning: 0,
        pullsEnded: [],
        markFailed: false,
        noAnswer: null,
        unsaved: null,
        running: null,
        again: false,
        retry: null,
        changeGeneration: 0,
        checkedAtMs: null,
        checkedContext: null,
        invalidated: false,
        retired: false,
        parsedSource: undefined,
        parsed: null,
        roomCheck: null,
        roomNext: null,
        roomCheckedAtMs: null,
        roomNextAtMs: -Infinity,
        roomChecks: 0,
        roomWaits: false,
        roomWaiters: 0,
        roomCheckAsked: false,
        roomPaced: false,
        answeredUnusable: false,
      };
      states.set(workspaceId, state);
    }
    return state;
  }

  function save(workspaceId: string, state: RosterState): void {
    if (!state.unsaved) return;
    if (state.retired || state.unsaved.context !== context(workspaceId)) {
      state.unsaved = null;
      return;
    }
    try {
      dependencies.saveRoster(
        workspaceId,
        state.unsaved.listing,
        state.unsaved.pulledAfter,
        state.unsaved.listedAtMs,
      );
      state.unsaved = null;
      state.markFailed = false;
    } catch (error) {
      dependencies.logError(workspaceId, error);
    }
  }

  // Record, before its request is sent, that a pull follows the latest
  // listing. Throws when the registry cannot be written.
  function markPulled(workspaceId: string, state: RosterState): void {
    if (state.unsaved && state.unsaved.context !== context(workspaceId)) state.unsaved = null;
    if (state.unsaved) {
      state.unsaved.pulledAfter = true;
      dependencies.saveRoster(workspaceId, state.unsaved.listing, true, state.unsaved.listedAtMs);
      state.unsaved = null;
    } else {
      const stored = dependencies.findWorkspace(workspaceId)?.shareRoster;
      if (stored && !stored.pulledAfter) dependencies.markRosterPulled(workspaceId);
    }
    state.markFailed = false;
  }

  // A pull followed the latest listing, so it may have brought changes the
  // listing did not see.
  function pulledSinceListing(workspaceId: string, state: RosterState): boolean {
    if (state.unsaved) return state.unsaved.pulledAfter;
    return dependencies.findWorkspace(workspaceId)?.shareRoster?.pulledAfter === true;
  }

  // The roster may be missing an editor: a pull mark could not be saved, or
  // the latest listing got no answer and a pull followed the one before it.
  function stale(workspaceId: string, state: RosterState): boolean {
    if (state.markFailed) return true;
    if (state.noAnswer === null) return false;
    return state.noAnswer.partial || pulledSinceListing(workspaceId, state);
  }

  async function listOnce(
    workspaceId: string,
    state: RosterState,
  ): Promise<"requested" | "unavailable"> {
    const workspace = dependencies.findWorkspace(workspaceId);
    const remote = workspace?.remote ?? workspace?.pausedRemote;
    if (!workspace || !remote || workspace.shareView) return "unavailable";
    state.lastAttemptMs = nowMs();
    const listedAtMs = wallNowMs();
    const capturedContext = context(workspaceId);
    const capturedChange = state.changeGeneration;
    // A pull that runs at any time after this listing starts may bring
    // changes the listing does not see.
    const pullStartsBefore = state.pullStarts;
    const pullRunning = state.pullsRunning > 0;
    let answer: RosterAnswer;
    try {
      answer = await dependencies.listRoster(workspace);
    } catch (error) {
      dependencies.logError(workspaceId, error);
      answer = UNUSABLE_ROSTER;
    }
    const current = dependencies.findWorkspace(workspaceId);
    const currentRemote = current?.remote ?? current?.pausedRemote;
    if (
      state.retired ||
      context(workspaceId) !== capturedContext ||
      !current ||
      current.rootPath !== workspace.rootPath ||
      currentRemote?.ownerUserId !== remote.ownerUserId ||
      currentRemote?.serverUrl !== remote.serverUrl
    )
      return "unavailable";
    if (answer.kind === "unanswered") {
      state.invalidated = true;
      const streak = state.noAnswer !== null;
      state.noAnswer = {
        next: answer.next,
        partial: (state.noAnswer?.partial ?? false) || answer.partial,
      };
      scheduleRetry(workspaceId, state);
      if (!streak) dependencies.onUnanswered?.(workspaceId);
      roomListed(workspaceId, state);
      return "unavailable";
    }
    state.noAnswer = null;
    state.answeredUnusable = answer.listing.grants === null;
    state.checkedAtMs = listedAtMs;
    state.checkedContext = capturedContext;
    state.invalidated = capturedChange !== state.changeGeneration || answer.listing.grants === null;
    state.unsaved = {
      listing: answer.listing,
      listedAtMs,
      context: capturedContext,
      pulledAfter: pullRunning || state.pullStarts !== pullStartsBefore,
    };
    save(workspaceId, state);
    dependencies.onListed?.(workspaceId);
    roomListed(workspaceId, state);
    return "requested";
  }

  // Whether an agent waits on a home's Rooms.
  function roomWanted(state: RosterState): boolean {
    return state.roomWaiters > 0;
  }

  // Clears the next Room check due, and a paced listing only agents waiting
  // on a Room wanted.
  function stopRoomChecks(state: RosterState): void {
    if (state.roomNext) clearTimeout(state.roomNext);
    state.roomNext = null;
    if (!state.retry?.room) return;
    clearTimeout(state.retry.timer);
    state.retry.settle("unavailable");
    state.retry = null;
  }

  // After a listing: a roster fresh with no pull since its listing wakes the
  // agents that asked, and clears the checks due. While one still waits, a
  // roster a pull followed is checked again after the gap, and one with no
  // usable answer is left to the paced listing.
  function roomListed(workspaceId: string, state: RosterState): void {
    if (state.retired) return;
    const { freshness, pulled } = observation(workspaceId);
    state.roomPaced = freshness !== "fresh";
    if (!state.roomPaced && !pulled) {
      state.roomChecks = 0;
      state.roomNextAtMs = (state.roomCheckedAtMs ?? -Infinity) + ROOM_CHECK_GAPS_MS[0];
      stopRoomChecks(state);
      if (!state.roomWaits) return;
      state.roomWaits = false;
      dependencies.onRoomListed?.(workspaceId);
      return;
    }
    if (!state.roomWaits) return;
    if (!roomWanted(state)) {
      state.roomWaits = false;
      return stopRoomChecks(state);
    }
    startRoomCheck(workspaceId, state);
  }

  // Starts a Room check for an agent that asks, or while one waits, once its
  // gap has passed. While the last listing gave no usable answer, the paced
  // listing checks instead, and only while an agent waits. Starts nothing
  // while a check runs.
  function startRoomCheck(workspaceId: string, state: RosterState, asked = false): void {
    if (state.roomCheck || state.retired) return;
    if (state.roomPaced) {
      if (roomWanted(state)) scheduleRetry(workspaceId, state, true);
      return;
    }
    const wait = state.roomNextAtMs - nowMs();
    if (wait > 0) {
      if (state.roomNext || !roomWanted(state)) return;
      state.roomNext = setTimeout(() => {
        state.roomNext = null;
        startRoomCheck(workspaceId, state);
      }, wait);
      state.roomNext.unref?.();
      return;
    }
    state.roomCheckAsked = asked;
    state.roomCheckedAtMs = nowMs();
    state.roomNextAtMs =
      state.roomCheckedAtMs +
      ROOM_CHECK_GAPS_MS[Math.min(state.roomChecks, ROOM_CHECK_GAPS_MS.length - 1)]!;
    state.roomChecks += 1;
    state.roomCheck = checkRoomOnce(workspaceId, state)
      .catch((error: unknown) => dependencies.logError(workspaceId, error))
      .finally(() => {
        state.roomCheck = null;
        // An agent waits on, or a pull overlapped its listing.
        roomListed(workspaceId, state);
      });
  }

  // One Room check: one listing, after any running pull, unless the roster is
  // fresh with no pull since. A check that meets a listing under way takes
  // its outcome instead. The listing waits its turn in its relay account's
  // allowance, then for any pull that started meanwhile, and gives the turn
  // back once no agent needs it. Any other wait lasts at most the relay's
  // timeout.
  async function checkRoomOnce(workspaceId: string, state: RosterState): Promise<void> {
    if (!state.running) await bounded(pullsSettled(state));
    if (state.running) return await bounded(state.running);
    const due = () => {
      const { freshness, pulled } = observation(workspaceId);
      return !state.retired && (freshness !== "fresh" || pulled === true);
    };
    if (!due()) return;
    const needed = () => !state.running && due() && (state.roomCheckAsked || roomWanted(state));
    const taken = await roomTurn(workspaceId, state, needed);
    if (taken && !state.running) await bounded(pullsSettled(state));
    if (state.running) return await bounded(state.running);
    if (taken && due()) await bounded(refresh(workspaceId));
  }

  // The relay account a home's listings count against: its server and owner.
  function accountOf(workspaceId: string): string | null {
    const entry = dependencies.findWorkspace(workspaceId);
    const remote = entry?.remote ?? entry?.pausedRemote;
    return remote ? `${remote.serverUrl}\n${remote.ownerUserId}` : null;
  }

  // Resolves true when a Room check may list, taking the homes on its relay
  // account in turn, or false when it no longer needs to or its home closes.
  function roomTurn(
    workspaceId: string,
    state: RosterState,
    needed: () => boolean,
  ): Promise<boolean> {
    const account = accountOf(workspaceId);
    if (account === null) return Promise.resolve(true);
    let allowance = allowances.get(account);
    if (!allowance) {
      allowance = { left: ROOM_CHECK_BURST, atMs: nowMs(), turns: [], timer: null };
      allowances.set(account, allowance);
    }
    const waiting = allowance;
    return new Promise((take) => {
      waiting.turns.push({ state, needed, take });
      serveTurns(waiting);
    });
  }

  function serveTurns(allowance: RoomAllowance): void {
    const now = nowMs();
    allowance.left = Math.min(
      ROOM_CHECK_BURST,
      allowance.left + (now - allowance.atMs) / ROOM_CHECK_REFILL_MS,
    );
    allowance.atMs = now;
    for (let turn = allowance.turns[0]; turn; turn = allowance.turns[0]) {
      const needed = turn.needed();
      if (needed && allowance.left < 1) break;
      if (needed) allowance.left -= 1;
      allowance.turns.shift();
      turn.take(needed);
    }
    if (allowance.turns.length === 0 || allowance.timer) return;
    allowance.timer = setTimeout(
      () => {
        allowance.timer = null;
        serveTurns(allowance);
      },
      Math.ceil((1 - allowance.left) * ROOM_CHECK_REFILL_MS),
    );
    allowance.timer.unref?.();
  }

  // Pace Access requests independently of immediate share-change and pull
  // relisting for automation reach.
  // A request that waits joins the scheduled listing instead of answering paced.
  function pacedRefresh(workspaceId: string, wait = false): Promise<AccessRefreshResult["status"]> {
    const state = stateFor(workspaceId);
    const joined = (running: Promise<"requested" | "unavailable">) =>
      running.then((status) => (status === "requested" ? "joined" : status));
    if (state.running) return joined(state.running);
    if (due(state)) return refresh(workspaceId);
    const retry = scheduleRetry(workspaceId, state);
    return wait ? joined(retry.listed) : Promise.resolve("paced");
  }

  // Lists again a minute after the last listing started, unless one is due
  // sooner. `room` is true when it is only for agents waiting on a Room.
  function scheduleRetry(
    workspaceId: string,
    state: RosterState,
    room = false,
  ): NonNullable<RosterState["retry"]> {
    if (state.retry) {
      state.retry.room &&= room;
      return state.retry;
    }
    let settle!: (status: Promise<"requested" | "unavailable"> | "unavailable") => void;
    const listed = new Promise<"requested" | "unavailable">((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(
      () => void refresh(workspaceId),
      Math.max(0, SHARE_ROSTER_FRESH_MS - (nowMs() - state.lastAttemptMs!)),
    );
    timer.unref?.();
    state.retry = { timer, listed, settle, room };
    return state.retry;
  }

  function refresh(workspaceId: string): Promise<"requested" | "unavailable"> {
    const state = stateFor(workspaceId);
    if (state.running) {
      state.again = true;
      return state.running;
    }
    const retry = state.retry;
    if (retry) {
      clearTimeout(retry.timer);
      state.retry = null;
    }
    const running = (async () => {
      try {
        let status: "requested" | "unavailable";
        do {
          state.again = false;
          status = await listOnce(workspaceId, state);
        } while (state.again && !state.retired);
        return status;
      } finally {
        // In the same turn as the last look at `again`, so no request joins a listing that ended.
        state.running = null;
      }
    })();
    state.running = running;
    retry?.settle(running);
    return running;
  }

  // Whether a Room's write or a pull that brought changes may list now: at
  // most every 15 s while listings get no usable answer.
  function relistable(state: RosterState): boolean {
    return (
      (state.noAnswer === null && !state.answeredUnusable) ||
      nowMs() - state.lastAttemptMs! >= ROOM_UNANSWERED_RELIST_MS
    );
  }

  function due(state: RosterState): boolean {
    return state.lastAttemptMs === null || nowMs() - state.lastAttemptMs >= SHARE_ROSTER_FRESH_MS;
  }

  // Resolves when `work` ends, or after the relay's timeout. Rejects when `signal` aborts.
  function bounded(work: Promise<unknown>, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const stop = () => {
        end();
        reject(new Error("The Room check was stopped."));
      };
      const end = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
      };
      const timer = setTimeout(() => {
        end();
        resolve();
      }, RELAY_FETCH_TIMEOUT_MS);
      timer.unref?.();
      if (signal?.aborted) return stop();
      signal?.addEventListener("abort", stop, { once: true });
      void work.finally(() => {
        end();
        resolve();
      });
    });
  }

  /**
   * Who can read a Room now, before a Room run or a post that wakes one. A
   * listing under way is awaited. Unless the roster is fresh and no pull
   * followed it, it lists again, at most every 15 s while listings get no
   * answer or answer with nothing usable: the cached roster never stands in.
   * Each wait lasts at most the relay's timeout. A home with no server
   * connection is private.
   */
  async function forRoom(workspaceId: string, signal?: AbortSignal): Promise<ReachRoster> {
    const entry = dependencies.findWorkspace(workspaceId);
    if (entry && !entry.remote && !entry.pausedRemote && !entry.shareView)
      return { kind: "owner", ownerUserId: null, grants: [] };
    const state = stateFor(workspaceId);
    const fresh = () =>
      observation(workspaceId).freshness === "fresh" && !pulledSinceListing(workspaceId, state);
    if (state.running) await bounded(state.running, signal);
    else if (!fresh() && relistable(state)) await bounded(refresh(workspaceId), signal);
    // A pull that overlapped that listing may have brought what it didn't see.
    if (
      !fresh() &&
      state.noAnswer === null &&
      !state.answeredUnusable &&
      pulledSinceListing(workspaceId, state)
    ) {
      await bounded(pullsSettled(state), signal);
      if (!state.retired) await bounded(refresh(workspaceId), signal);
    }
    save(workspaceId, state);
    return await known(workspaceId, state, state.noAnswer === null && !fresh());
  }

  async function forRun(workspaceId: string): Promise<ReachRoster> {
    const state = stateFor(workspaceId);
    // While the cached roster stands in, the relay is answering nothing, so a
    // run does not wait on another listing. While the relay answers, a pull
    // since the last listing means the run lists again first.
    const cacheStandsIn = state.noAnswer !== null && !stale(workspaceId, state);
    const pulledSince = state.noAnswer === null && pulledSinceListing(workspaceId, state);
    if (state.running) await state.running;
    else if ((due(state) || pulledSince) && !cacheStandsIn) await refresh(workspaceId);
    // A pull that ran during that listing may have brought changes the
    // listing did not see, so the run lists once more. If a pull overlaps
    // that listing too, the roster is unknown for this run.
    const overlapped = () => state.noAnswer === null && pulledSinceListing(workspaceId, state);
    if (overlapped()) await refresh(workspaceId);
    save(workspaceId, state);
    return await known(workspaceId, state, overlapped());
  }

  // Resolves once no pull is running, the workspace closed, or after SHARE_PULL_WAIT_MS.
  function pullsSettled(state: RosterState): Promise<void> {
    if (state.retired || state.pullsRunning === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const settle = () => {
        clearTimeout(timer);
        const waiting = state.pullsEnded.indexOf(settle);
        if (waiting !== -1) state.pullsEnded.splice(waiting, 1);
        resolve();
      };
      const timer = setTimeout(settle, SHARE_PULL_WAIT_MS);
      timer.unref?.();
      state.pullsEnded.push(settle);
    });
  }

  // Who can edit now, for the share dialog, from a listing that starts after
  // this call: unknown when it gets no answer, or a pull overlaps it twice.
  async function forShare(workspaceId: string): Promise<ReachRoster> {
    const state = stateFor(workspaceId);
    const entry = dependencies.findWorkspace(workspaceId);
    if (!entry || (!entry.remote && !entry.pausedRemote) || entry.shareView)
      return await known(workspaceId, state, false);
    // A pull running when the listing starts overlaps it, as one the push
    // just started may, so each listing waits for running pulls first.
    await pullsSettled(state);
    if (state.retired) return NOT_OPEN;
    let listed = await refresh(workspaceId);
    if (listed === "requested" && pulledSinceListing(workspaceId, state)) {
      await pullsSettled(state);
      if (state.retired) return NOT_OPEN;
      listed = await refresh(workspaceId);
    }
    save(workspaceId, state);
    if (listed !== "requested")
      return {
        kind: "unknown",
        problem: { kind: "unchecked", next: state.noAnswer?.next ?? "Try again in a moment." },
      };
    return await known(workspaceId, state, pulledSinceListing(workspaceId, state));
  }

  /**
   * The shares as the relay lists them now, from a listing that starts after
   * this call, or null when none dohc can use answers within the relay's
   * timeout. A pull doesn't matter here, unlike in `forShare`: it can bring
   * someone's edits, but only the relay's own listing says who has a share.
   */
  async function sharesNow(workspaceId: string): Promise<RosterListing | null> {
    let listed: "requested" | "unavailable" | undefined;
    await bounded(refresh(workspaceId).then((status) => (listed = status)));
    if (listed !== "requested") return null;
    const { listing, freshness } = observation(workspaceId);
    return freshness === "fresh" ? listing : null;
  }

  // What this computer knows now, with no listing.
  async function known(
    workspaceId: string,
    state: RosterState,
    overlapped: boolean,
  ): Promise<ReachRoster> {
    const entry = dependencies.findWorkspace(workspaceId);
    if (state.unsaved && state.unsaved.context !== context(workspaceId)) state.unsaved = null;
    if (!entry) return NOT_OPEN;
    const noAnswer = state.noAnswer;
    const remote = entry.remote ?? entry.pausedRemote;
    const next =
      noAnswer?.next ??
      (entry.pausedRemote
        ? "Turn sync on in Settings › Sync and sharing, then try again."
        : "Try again in a moment.");
    if (remote && !entry.shareView && (overlapped || stale(workspaceId, state))) {
      return {
        kind: "unknown",
        problem: {
          kind: "unchecked",
          next: state.markFailed ? "Check that your disk has free space, then try again." : next,
        },
      };
    }
    return reachRosterFor({
      entry,
      localUserId: remote ? null : await dependencies.localUserId(),
      localPersonId: remote ? null : await dependencies.localPersonId(entry),
      history: remote ? null : await dependencies.syncHistory(entry),
      latest: state.unsaved?.listing ?? null,
      next,
    });
  }

  function observation(workspaceId: string): RosterObservation {
    const state = stateFor(workspaceId);
    if (state.unsaved && state.unsaved.context !== context(workspaceId)) state.unsaved = null;
    const raw = state.unsaved?.listing ?? dependencies.findWorkspace(workspaceId)?.shareRoster;
    if (state.parsedSource !== raw) {
      state.parsedSource = raw;
      state.parsed = readStoredRoster(raw);
    }
    const listing = state.parsed;
    const checkedAtMs =
      state.checkedAtMs ?? dependencies.findWorkspace(workspaceId)?.shareRoster?.listedAtMs ?? null;
    const freshness =
      !listing || listing.grants === null
        ? "unknown"
        : state.checkedAtMs === null ||
            state.invalidated ||
            state.markFailed ||
            state.checkedContext !== context(workspaceId) ||
            wallNowMs() - state.checkedAtMs < 0 ||
            wallNowMs() - state.checkedAtMs >= SHARE_ROSTER_FRESH_FOR_MS
          ? "stale"
          : "fresh";
    return {
      listing,
      checkedAtMs,
      freshness,
      ...(pulledSinceListing(workspaceId, state) && { pulled: true as const }),
    };
  }

  return {
    open(workspaceId: string): void {
      const state = stateFor(workspaceId);
      if (state.timer) return;
      state.timer = setInterval(() => void pacedRefresh(workspaceId), SHARE_ROSTER_REFRESH_MS);
      state.timer.unref?.();
      void pacedRefresh(workspaceId);
    },

    close(workspaceId: string): void {
      const state = states.get(workspaceId);
      if (!state) return;
      if (state.timer) clearInterval(state.timer);
      if (state.retry) {
        clearTimeout(state.retry.timer);
        state.retry.settle("unavailable");
      }
      state.timer = null;
      state.retry = null;
      stopRoomChecks(state);
      for (const allowance of allowances.values())
        allowance.turns = allowance.turns.filter((turn) => {
          if (turn.state === state) turn.take(false);
          return turn.state !== state;
        });
      state.changeGeneration += 1;
      state.invalidated = true;
      state.again = false;
      state.retired = true;
      state.unsaved = null;
      for (const settle of state.pullsEnded.splice(0)) settle();
    },

    /** This computer created, ended, or changed a share. Null names no workspace, so every open one refreshes. */
    sharesChanged(workspaceId: string | null): void {
      const invalidate = (id: string) => {
        const state = stateFor(id);
        state.changeGeneration += 1;
        state.invalidated = true;
        dependencies.onChanged?.(id);
        void refresh(id);
      };
      if (workspaceId !== null) invalidate(workspaceId);
      else for (const [id, state] of states) if (state.timer) invalidate(id);
    },

    /**
     * A relay sync pass succeeded, so the relay answers. `recovered` is true
     * when the pass before it failed, and `applied` when its pull applied
     * another computer's changes, which may include a share. The roster lists
     * again then, at most every 15 s while listings get no answer, and after
     * a listing that got no answer, at most once a minute. Resolves when that
     * listing ends.
     */
    pulled(workspaceId: string, recovered: boolean, applied: boolean): Promise<void> {
      const state = stateFor(workspaceId);
      if (recovered || (applied && relistable(state)))
        return refresh(workspaceId).then(() => undefined);
      return state.noAnswer !== null && due(state)
        ? pacedRefresh(workspaceId).then(() => undefined)
        : Promise.resolve();
    },

    /**
     * A pull from the relay is about to start. Records it durably before it
     * returns, and returns the function to call when the pull ends. Throws
     * when the registry cannot record it, so the pull does not run.
     */
    pullStarting(workspaceId: string): () => void {
      const state = stateFor(workspaceId);
      try {
        markPulled(workspaceId, state);
      } catch (error) {
        state.markFailed = true;
        throw new Error(
          `dohc did not pull because it could not save the share roster's pull mark to the workspace registry: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      state.pullStarts += 1;
      state.pullsRunning += 1;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        state.pullsRunning -= 1;
        if (state.pullsRunning === 0) for (const settle of state.pullsEnded.splice(0)) settle();
      };
    },

    /**
     * Sharing, Access, and the CLI use this same pacing decision. With `wait`,
     * a paced request resolves when the scheduled listing ends.
     */
    requestRefresh(
      workspaceId: string,
      options?: { wait?: boolean },
    ): Promise<AccessRefreshResult["status"]> {
      return pacedRefresh(workspaceId, options?.wait === true);
    },

    observation,
    forRoom,

    /**
     * Checks a home's Rooms again for an agent that one keeps out until then.
     * One check runs at a time per home, with one listing, each the next of
     * ROOM_CHECK_GAPS_MS after the last; a usable listing starts them over.
     * The checks of the homes on one relay account share an allowance of 10
     * at once, then one every 4 s. An agent that only asks gets a check once
     * its gap has passed; checks go on only while one holds `waitRoom`. After
     * a listing with no usable answer, only a paced listing checks, a minute
     * after it and only while an agent holds `waitRoom`; an agent that only
     * asks is checked at the home's regular listing. A usable listing calls
     * `onRoomListed`.
     */
    checkRoom(workspaceId: string): void {
      const state = stateFor(workspaceId);
      state.roomWaits = true;
      if (state.roomCheck) state.roomCheckAsked = true;
      startRoomCheck(workspaceId, state, true);
    },

    /**
     * An agent waits on a home's Rooms, which are checked as `checkRoom`
     * says, until it calls the function this returns.
     */
    waitRoom(workspaceId: string): () => void {
      const state = stateFor(workspaceId);
      state.roomWaiters += 1;
      state.roomWaits = true;
      startRoomCheck(workspaceId, state);
      let waiting = true;
      return () => {
        if (!waiting) return;
        waiting = false;
        state.roomWaiters -= 1;
        if (!roomWanted(state)) stopRoomChecks(state);
      };
    },
    relist: refresh,

    forRun,
    forShare,
    sharesNow,

    /**
     * What the roster says now, without listing again, for showing reach.
     * Runs use `forRun`, which lists again when the roster is stale.
     */
    cached(workspaceId: string): Promise<ReachRoster> {
      return known(workspaceId, stateFor(workspaceId), false);
    },
  };
}

const ACCESS_WORDS: Record<ListedGrant["access"], string> = {
  view: "View",
  comment: "Comment",
  edit: "Edit",
  "read-only": "View",
  "read-write": "Edit",
};

/**
 * How a home's Rooms and the agents waiting on them meet its roster. A
 * listing that lets a Room in wakes them, and a Room dohc can't check asks
 * for its check. A pull reaches the roster before it wakes anyone, so a check
 * a woken agent asks for joins the listing the pull starts.
 */
export function roomWiring(
  rosters: () => Pick<ReturnType<typeof createShareRosters>, "checkRoom" | "waitRoom" | "pulled">,
  signalChatWrite: (workspaceId: string) => void,
) {
  return {
    onRoomListed: (workspaceId: string) => signalChatWrite(workspaceId),
    relistRoom: (workspaceId: string) => rosters().checkRoom(workspaceId),
    waitRoom: (workspaceId: string) => rosters().waitRoom(workspaceId),
    pulled(workspaceId: string, recovered: boolean, applied: boolean): Promise<void> {
      const listed = rosters().pulled(workspaceId, recovered, applied);
      // Waits rerun their inbox query, so only a pull that brought ops wakes them.
      if (applied) signalChatWrite(workspaceId);
      return listed;
    },
  };
}

/**
 * How History names a person who wrote a Collection's own files directly
 * (ADR 0013): their email and level from the owner's roster, as
 * "ana@example.com (Edit)". A grant the roster no longer lists as active,
 * such as a revoked one, still names the person without a level: by another
 * active grant of theirs, or by a former or ended grant the roster keeps.
 * Anyone else, or anyone when the saved roster could not be read (null), is
 * "Someone you shared with". Read the saved roster once per History read
 * with `readStoredRoster`.
 */
export function rosterAuthorLabel(
  listing: RosterListing | null,
  author: { userId: string; grantId: string },
): string {
  if (listing === null || listing.grants === null) return "Someone you shared with";
  const grant = listing.grants.find((candidate) => candidate.grantId === author.grantId);
  if (
    grant?.recipientEmail &&
    (grant.recipientUserId === null || grant.recipientUserId === author.userId)
  ) {
    return `${grant.recipientEmail} (${ACCESS_WORDS[grant.access]})`;
  }
  return rosterPersonLabel(listing, author.userId);
}

/** A Button presser's name, including people whose grants have ended. */
export function rosterPersonLabel(listing: RosterListing | null, userId: string): string {
  if (listing === null || listing.grants === null) return "Someone you shared with";
  const grant = [
    ...listing.grants,
    ...listing.formerGrants.map((former) => former.grant),
    ...listing.endedGrants,
  ].find((candidate) => candidate.recipientUserId === userId && candidate.recipientEmail !== null);
  if (!grant?.recipientEmail) return "Someone you shared with";
  return grant.recipientEmail;
}

/** History's window-lifetime cache. Reads never wait for account lookups. */
export function createHistoryLabels(dependencies: {
  snapshot(workspaceId: string): {
    roster: RosterListing | null;
    owner: boolean;
    context: unknown;
    inventory: unknown;
    shareView?: Pick<ShareViewIdentity, "granterUserId" | "sharerName" | "granterEmail">;
  };
  lookupAccounts(
    workspaceId: string,
    ids: { grantIds: string[]; userIds: string[] },
  ): Promise<HistoryAccount[] | null>;
  ready?(workspaceId: string): void;
  nowMs?(): number;
}) {
  type Snapshot = ReturnType<typeof dependencies.snapshot>;
  type Cache = {
    snapshot: Snapshot;
    grants: Map<string, HistoryAccount>;
    people: Map<string, HistoryAccount>;
    asked: Set<string>;
    pending: Map<string, { userId: string; grantId?: string }>;
    running: boolean;
    retryAt: number;
  };
  const caches = new Map<string, Cache>();
  const now = dependencies.nowMs ?? (() => performance.now());
  const key = (person: { userId: string; grantId?: string }) =>
    person.grantId === undefined ? `user:${person.userId}` : `grant:${person.grantId}`;
  const same = (left: Snapshot, right: Snapshot) =>
    left.context === right.context && left.inventory === right.inventory;
  const current = (workspaceId: string, snapshot: Snapshot) => {
    const cache = caches.get(workspaceId);
    return cache && same(cache.snapshot, snapshot) ? cache : undefined;
  };
  const live = (workspaceId: string, cache: Cache) =>
    caches.get(workspaceId) === cache &&
    same(cache.snapshot, dependencies.snapshot(workspaceId)) &&
    dependencies.snapshot(workspaceId).owner;
  function cachedLabel(workspaceId: string, userId: string, grantId?: string): string {
    const snapshot = dependencies.snapshot(workspaceId);
    const cache = snapshot.owner ? current(workspaceId, snapshot) : undefined;
    const account = grantId === undefined ? cache?.people.get(userId) : cache?.grants.get(grantId);
    return account?.recipientUserId === userId && account.recipientEmail
      ? `${account.recipientEmail} (via share link)`
      : "Someone you shared with";
  }
  function schedule(workspaceId: string, target: Cache): void {
    if (target.running || target.pending.size === 0 || now() < target.retryAt) return;
    target.running = true;
    // Let the IPC read answer and release its workspace lease before starting I/O.
    setImmediate(() => {
      void (async () => {
        if (!live(workspaceId, target)) return;
        const batch = [...target.pending.entries()].slice(0, 200);
        for (const [id] of batch) {
          target.pending.delete(id);
          target.asked.add(id);
        }
        let accounts: HistoryAccount[] | null;
        try {
          accounts = await dependencies.lookupAccounts(workspaceId, {
            grantIds: batch.flatMap(([, person]) =>
              person.grantId === undefined ? [] : [person.grantId],
            ),
            userIds: batch.flatMap(([, person]) =>
              person.grantId === undefined ? [person.userId] : [],
            ),
          });
        } catch {
          accounts = null;
        }
        if (!live(workspaceId, target)) return;
        if (accounts === null) {
          for (const [id] of batch) target.asked.delete(id);
          target.retryAt = now() + 60_000;
          target.pending.clear();
          return;
        }
        for (const [id] of batch) target.asked.add(id);
        for (const account of accounts) {
          target.grants.set(account.grantId, account);
          if (!target.people.has(account.recipientUserId))
            target.people.set(account.recipientUserId, account);
        }
        if (accounts.some((account) => account.recipientEmail)) dependencies.ready?.(workspaceId);
      })().finally(() => {
        target.running = false;
        if (live(workspaceId, target)) schedule(workspaceId, target);
      });
    });
  }
  return {
    invalidate(workspaceId: string | null): void {
      if (workspaceId === null) caches.clear();
      else caches.delete(workspaceId);
    },
    prepare(
      workspaceId: string,
      principals: readonly { userId: string; grantId?: string }[],
    ): void {
      const snapshot = dependencies.snapshot(workspaceId);
      if (!snapshot.owner) return;
      let cache = current(workspaceId, snapshot);
      if (cache && now() < cache.retryAt) return;
      const missing = principals.filter(
        (person) =>
          !cache?.asked.has(key(person)) &&
          !(person.grantId === undefined
            ? cache?.people.has(person.userId)
            : cache?.grants.has(person.grantId)) &&
          (person.grantId === undefined
            ? rosterPersonLabel(snapshot.roster, person.userId)
            : rosterAuthorLabel(snapshot.roster, {
                userId: person.userId,
                grantId: person.grantId,
              })) === "Someone you shared with",
      );
      if (missing.length === 0) return;
      if (!cache) {
        cache = {
          snapshot,
          grants: new Map(),
          people: new Map(),
          asked: new Set(),
          pending: new Map(),
          running: false,
          retryAt: 0,
        };
        caches.set(workspaceId, cache);
      }
      if (now() < cache.retryAt) return;
      for (const person of missing) {
        const id = key(person);
        if (
          !cache.asked.has(id) &&
          (person.grantId === undefined
            ? !cache.people.has(person.userId)
            : !cache.grants.has(person.grantId))
        )
          cache.pending.set(id, person);
      }
      schedule(workspaceId, cache);
    },
    author(workspaceId: string, author: { userId: string; grantId: string }): string {
      const known = rosterAuthorLabel(dependencies.snapshot(workspaceId).roster, author);
      return known !== "Someone you shared with"
        ? known
        : cachedLabel(workspaceId, author.userId, author.grantId);
    },
    person(workspaceId: string, userId: string): string {
      const snapshot = dependencies.snapshot(workspaceId);
      const share = snapshot.shareView;
      if (share?.granterUserId && share.granterUserId === userId) {
        const label = share.sharerName || share.granterEmail;
        if (label) return label;
      }
      const known = rosterPersonLabel(snapshot.roster, userId);
      return known !== "Someone you shared with" ? known : cachedLabel(workspaceId, userId);
    },
  };
}
