import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import {
  accountFeedGatherGroup,
  accountFeedWaitGroup,
  DiscussionActivityCapacityError,
  type DiscussionActivityHub,
} from "./discussionActivity";
import { badRequest, isServerBusy, notFound, RelayError } from "./errors";
import { observeAcceptedLiveUpdates } from "./relayWriteChanges";
import type { SyncRelayStorage } from "./storage";
import type { AccountFeedStanding } from "./storage/accountFeed";

// The server's own path rules: the copies live on its disk.
const PLATFORM = process.platform;

/** Whether the server keeps `path` from every account read: a secret file, or a path the engine ignores. */
export function hiddenFile(path: string | undefined): boolean {
  return path !== undefined && classifyEngineFilePathForRead(path, PLATFORM).kind !== "tracked";
}

/** Whether a read shows this path: never a secret or ignored file. */
export const pathShown = (path: string | undefined): boolean =>
  path === undefined || !hiddenFile(path);

/** A path a phone read shows: never a secret, ignored or folder-marker file. */
export const fileShown = (path: string | null): path is string =>
  path !== null && !isFolderMarkerPath(path) && pathShown(path);

const isPage = (path: string) => liveDocumentKindForPath(path) === "richdoc";

/**
 * Whether a thread shows, judged from the relay's log alone as its reads
 * judge it: hidden when its create names a hidden path, or the log last put
 * its file at one.
 */
export function threadShownByLog(
  storage: Pick<SyncRelayStorage, "accountFeedThreadPaths">,
  workspaceId: string,
  threadId: string,
): boolean {
  const paths = storage.accountFeedThreadPaths(workspaceId, threadId);
  return paths.named.every(pathShown) && pathShown(paths.lastKnownPath ?? undefined);
}

// A cursor's `reach` is set only on cursors answered to a workspace Member, which no one is now: such a cursor answers
// `replace`.
type Cursor = Pick<AccountFeedStanding, "floor" | "log" | "journal"> & { reach: string | null };

type FeedStorage = Pick<
  SyncRelayStorage,
  "accountFeedStanding" | "accountFeedLogRows" | "accountFeedJournalRows" | "accountFeedThreadPaths"
>;

const format = (cursor: Cursor) =>
  `${cursor.floor}.${cursor.log}.${cursor.journal}${cursor.reach === null ? "" : `.${cursor.reach}`}`;

function parseCursor(value: string | null): Cursor {
  const match =
    /^(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})(?:\.([0-9a-f]{16}))?$/u.exec(
      value ?? "",
    );
  const [floor, log, journal] = (match?.slice(1, 4) ?? []).map(Number);
  if (
    floor === undefined ||
    log === undefined ||
    journal === undefined ||
    ![floor, log, journal].every(Number.isSafeInteger)
  ) {
    throw badRequest("since must be a cursor this server answered");
  }
  return { floor, log, journal, reach: match?.[4] ?? null };
}

/** The cursor of everything the workspace's log and journal hold now. */
export function currentAccountFeedCursor(
  storage: Pick<SyncRelayStorage, "accountFeedStanding">,
  workspaceId: string,
): string {
  const standing = storage.accountFeedStanding(workspaceId);
  if (standing === null) throw notFound();
  return format({ ...standing, reach: null });
}

/** What changed, by kind. A kind is present when anything of it changed, and lists the objects or threads known to have. */
export interface AccountFeedChanges {
  files?: string[];
  /**
   * Every change in `files` only wrote new content, so no file was added, moved or removed. Absent when any might
   * have been, or the log can't tell.
   */
  fileListUnchanged?: true;
  pages?: string[];
  chats?: string[];
}

/** A cursor this workspace can't continue from answers `replace`: drop what was read and read it again. */
export type AccountFeedAnswer =
  | { cursor: string; replace: true }
  | { cursor: string; changed: AccountFeedChanges };

// The log rows, and the journal rows, one answer reads at most. A longer gap answers in parts.
const ROWS_PER_READ = 1_000;
/** How old a live edit gets before the feed answers it, so steady typing answers about once a second, not at each edit. */
const GATHER_MS = 1_000;
/** The longest an answer that holds only read marks waits for something else to join it. */
const READ_MARKS_MS = 5_000;
/** The feed requests one account may hold waiting at once, across its sign-ins. */
export const ACCOUNT_FEED_WAITS_PER_ACCOUNT = 16;

function readChanges(
  storage: FeedStorage,
  workspaceId: string,
  since: Cursor,
  standing: Omit<Cursor, "reach">,
): {
  next: Cursor;
  changed: AccountFeedChanges | null;
  /** When the oldest live edit was accepted, if live edits are all that changed and this part read them all. */
  editsSinceMs: number | null;
  /** Whether read marks are all that changed and this part read everything. */
  onlyReadMarks: boolean;
} {
  const files = new Set<string>(),
    pages = new Set<string>(),
    chats = new Set<string>();
  let chatsChanged = false,
    chatsOnlyRead = true,
    fileListUnchanged = true;
  const rows = storage.accountFeedLogRows({
    workspaceId,
    after: since.log,
    through: standing.log,
    limit: ROWS_PER_READ,
  });
  const log = rows.length === ROWS_PER_READ ? rows.at(-1)!.relaySeq : standing.log;
  const threadShown = new Map<string, boolean>();
  const shown = (threadId: string) => {
    let known = threadShown.get(threadId);
    if (known === undefined) {
      known = threadShownByLog(storage, workspaceId, threadId);
      threadShown.set(threadId, known);
    }
    return known;
  };
  for (const row of rows) {
    if (row.moment) {
      // An object that moves into or out of a secret path shows as changed, from where it can be seen.
      const visible = [row.moment.path, row.moment.previousPath].filter(
        (path): path is string => path !== null && pathShown(path),
      );
      if (visible.length === 0) continue;
      files.add(row.moment.objectId);
      if (!row.moment.contentOnly || row.moment.previousPath !== row.moment.path)
        fileListUnchanged = false;
      if (visible.some(isPage)) pages.add(row.moment.objectId);
    } else if (row.chat) {
      if (row.threadId !== null && !shown(row.threadId)) continue;
      chatsChanged = true;
      if (row.opKind !== "chat.thread.read.set") chatsOnlyRead = false;
      if (row.threadId !== null) chats.add(row.threadId);
    }
  }
  const accepted = storage.accountFeedJournalRows({
    workspaceId,
    after: since.journal,
    through: standing.journal,
    limit: ROWS_PER_READ,
  });
  const journal =
    accepted.length === ROWS_PER_READ ? accepted.at(-1)!.journalCursor : standing.journal;
  let oldestEditAtMs: number | null = null;
  for (const row of accepted) {
    if (!pathShown(row.path)) continue;
    pages.add(row.objectId);
    oldestEditAtMs ??= row.receivedAtMs;
  }
  const changed: AccountFeedChanges = {
    ...(files.size > 0 ? { files: [...files] } : {}),
    ...(files.size > 0 && fileListUnchanged ? { fileListUnchanged } : {}),
    ...(pages.size > 0 ? { pages: [...pages] } : {}),
    ...(chatsChanged ? { chats: [...chats] } : {}),
  };
  const readAll = log === standing.log && journal === standing.journal;
  const gathers = changed.files === undefined && changed.chats === undefined && readAll;
  return {
    next: { floor: standing.floor, log, journal, reach: since.reach },
    changed: Object.keys(changed).length > 0 ? changed : null,
    editsSinceMs: gathers ? oldestEditAtMs : null,
    onlyReadMarks:
      chatsChanged &&
      chatsOnlyRead &&
      changed.files === undefined &&
      changed.pages === undefined &&
      readAll,
  };
}

/**
 * Feed waits, in each workspace's own group. A write to the workspace's log
 * wakes them through the hub's wakeLog, an accepted live edit through the
 * journal, and a credential fence through wakeAccount. A feed gathering live
 * edits waits in a second group, which all of those wake but the next edit. A
 * change to the owner, "Show on phone" or the account fence is found at the
 * next check.
 */
export function createAccountFeedWaits(
  storage: object,
  hub: Pick<DiscussionActivityHub, "wait" | "wake">,
) {
  // Each account's held requests, by workspace.
  const accounts = new Map<string, Map<string, number>>();
  const held = (userId: string) =>
    [...(accounts.get(userId)?.values() ?? [])].reduce((total, count) => total + count, 0);
  const stopObserving = observeAcceptedLiveUpdates(storage, (workspaceId) =>
    hub.wake(accountFeedWaitGroup(workspaceId)),
  );
  const busy = () =>
    new RelayError(
      "server_busy",
      "Your server is holding as many change requests as it can. Try again shortly.",
    );

  return {
    /** Parks until a wake or `holdMs`. Answers server_busy past the account's or the server's waits. */
    async wait(input: {
      workspaceId: string;
      userId: string;
      caller: string;
      holdMs: number;
      signal: AbortSignal;
      /** Whether it gathers live edits, so the next one doesn't wake it. */
      gather?: boolean;
      shouldPark(): boolean;
    }): Promise<void> {
      if (held(input.userId) >= ACCOUNT_FEED_WAITS_PER_ACCOUNT) throw busy();
      const workspaces = accounts.get(input.userId) ?? new Map<string, number>();
      accounts.set(input.userId, workspaces);
      workspaces.set(input.workspaceId, (workspaces.get(input.workspaceId) ?? 0) + 1);
      try {
        const group = input.gather ? accountFeedGatherGroup : accountFeedWaitGroup;
        await hub.wait(group(input.workspaceId), `account:${input.caller}`, {
          holdMs: input.holdMs,
          signal: input.signal,
          shouldPark: input.shouldPark,
        });
      } catch (error) {
        throw error instanceof DiscussionActivityCapacityError ? busy() : error;
      } finally {
        const left = workspaces.get(input.workspaceId)! - 1;
        if (left > 0) workspaces.set(input.workspaceId, left);
        else workspaces.delete(input.workspaceId);
        if (workspaces.size === 0) accounts.delete(input.userId);
      }
    },
    /** The account's credentials changed: its waits check them again. */
    wakeAccount(userId: string): void {
      for (const workspaceId of accounts.get(userId)?.keys() ?? []) {
        hub.wake(accountFeedWaitGroup(workspaceId));
        hub.wake(accountFeedGatherGroup(workspaceId));
      }
    },
    close: stopObserving,
  };
}

export type AccountFeedWaits = ReturnType<typeof createAccountFeedWaits>;

/**
 * Answers what changed in the workspace after `since`, waiting up to
 * `holdMs` for a change when nothing has. A change on a hidden file never
 * answers, and neither does it end the wait. A gap longer than one part
 * answers each part, changed or not, so one request reads at most one part.
 * When only live edits changed and one part holds them, it waits once more,
 * until the oldest is a second old, and answers them with any that joined
 * them. Any other change ends that wait. When only read marks changed while
 * it waited, it waits up to 5 s more for the next log row or live edit, so a
 * phone that marks each message read isn't sent back to read the chat again
 * between messages. Read marks already here when the request came answer at
 * once, so a phone that asks again and again never waits longer for one.
 * `authorize` checks the caller again after every wait; the caller checks it
 * once more before it answers.
 */
export async function readAccountFeed(
  storage: FeedStorage,
  waits: AccountFeedWaits,
  input: {
    workspaceId: string;
    userId: string;
    caller: string;
    since: string | null;
    holdMs: number;
    signal: AbortSignal;
    authorize(): Promise<void>;
  },
): Promise<AccountFeedAnswer> {
  let since = parseCursor(input.since);
  const deadlineAtMs = Date.now() + input.holdMs;
  let gathered = false;
  let waited = false;
  // Where the workspace stood when read marks alone began to wait, and when that wait ends.
  let marks: { at: string; untilMs: number } | null = null;
  for (;;) {
    const standing = storage.accountFeedStanding(input.workspaceId);
    if (standing === null) throw notFound();
    const reach = null;
    // A restore since, a cursor outside what the workspace holds, or one from another reach can't be continued.
    if (
      standing.floor !== since.floor ||
      since.log < since.floor ||
      since.log > standing.log ||
      since.journal > standing.journal ||
      since.reach !== reach
    ) {
      return { cursor: format({ ...standing, reach }), replace: true };
    }
    const read = readChanges(storage, input.workspaceId, since, standing);
    if (read.changed) {
      const now = Date.now();
      const at = format(read.next);
      if (read.onlyReadMarks && waited)
        marks ??= { at, untilMs: Math.min(now + READ_MARKS_MS, deadlineAtMs) };
      // A wake that moved nothing leaves the marks waiting.
      const marksMs = read.onlyReadMarks && marks?.at === at ? marks.untilMs - now : 0;
      // GATHER_MS bounds the wait if the clock moved back since the edit.
      const gatherMs =
        gathered || read.editsSinceMs === null
          ? 0
          : Math.min(GATHER_MS, read.editsSinceMs + GATHER_MS - now, deadlineAtMs - now);
      const waitMs = Math.max(gatherMs, marksMs);
      if (waitMs <= 0 || input.signal.aborted)
        return { cursor: format(read.next), changed: read.changed };
      const gather = gatherMs > 0;
      if (gather) gathered = true;
      try {
        await waits.wait({
          workspaceId: input.workspaceId,
          userId: input.userId,
          caller: input.caller,
          holdMs: waitMs,
          signal: input.signal,
          gather,
          shouldPark: () => {
            const current = storage.accountFeedStanding(input.workspaceId);
            return (
              current?.floor === standing.floor &&
              current.log === standing.log &&
              (gather || current.journal === standing.journal)
            );
          },
        });
      } catch (error) {
        // With no room to wait, what is already here still answers.
        if (!isServerBusy(error)) throw error;
        if (marks) marks.untilMs = 0;
      }
      await input.authorize();
      // `since` hasn't moved, so the next read answers these changes again, with what the wait added.
      continue;
    }
    since = read.next;
    if (since.log < standing.log || since.journal < standing.journal)
      return { cursor: format(since), changed: {} };
    const holdMs = deadlineAtMs - Date.now();
    if (holdMs <= 0 || input.signal.aborted) return { cursor: format(since), changed: {} };
    await waits.wait({
      workspaceId: input.workspaceId,
      userId: input.userId,
      caller: input.caller,
      holdMs,
      signal: input.signal,
      shouldPark: () => {
        const now = storage.accountFeedStanding(input.workspaceId);
        return now !== null && format({ ...now, reach: since.reach }) === format(since);
      },
    });
    waited = true;
    await input.authorize();
  }
}
