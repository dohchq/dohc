import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import { atomicWriteFile, type DurableFileOperations } from "../atomicReplaceFile";
import { basename, join } from "node:path";
import { z } from "zod";
import { sharingWords } from "@dohc/interface-words/sharing";
import {
  SETTLEMENT_ATTRIBUTION_REFUSED,
  SETTLEMENT_BINDING_CHANGED,
  SHARE_CHAT_REFUSED,
  SHARE_CHAT_WITHHELD,
  SHARE_COMMENT_LEVEL_LOWERED,
} from "./settlementRefusal";
import { NoticeNotSentError } from "@dohc/automation-executor/automation-chat";
import { cutText } from "@dohc/workspace-contracts/names";
import {
  agentRunResult,
  type AgentRunResult,
  isNoticeBody,
  isAutomationWake,
  AUTOMATION_WAKE_PREFIX,
  SKIPPED_AGENT_WAKE,
  type AutomationWake,
  isNoticeLine,
  isNoticeTarget,
  NOTICE_BODY_MAX_CHARS,
  NOTICE_DISMISSED_RETENTION_MS,
  NOTICE_FROM_PREFIX,
  NOTICE_KINDS,
  NOTICE_LIST_ROW_LIMIT,
  NOTICE_MARKS_PER_REQUEST,
  NOTICE_PAGE_MAX,
  NOTICE_POSTED_ID_MAX_CHARS,
  NOTICE_READ_RETENTION_MS,
  NOTICE_TITLE_MAX_CHARS,
  NOTICE_UNREAD_RETENTION_MS,
  type NoticeKind,
  type ComputerNoticeMark,
  type NoticeReach,
  type NoticeRecipient,
  type NoticeTarget,
  type PostNoticeRequest,
  type SyncRelayConnection,
  type PostableNoticeKind,
} from "@dohc/workspace-contracts/relay";
import {
  NoticeRow,
  NoticeTargetShape,
  RefusalCoordinate,
  type NoticeRef,
  type SharedAppWait,
} from "../ipc/bridgeContract";
import { APP_WAITS_KIND } from "../ipc/bridgeConstants";
import type { AppWaits } from "../workspaces/appApproval";
import { relayRequest } from "../workspaces/relayRequest";
import { isRefusalNoticeKind, MARKDOWN_SAVE_PENDING } from "./refusalNoticeKind";

// The local file holds only this computer's notices, so it keeps fewer rows.
const LOCAL_NOTICE_ROW_LIMIT = 500;
const SERVER_OUTDATED_KIND = "server-outdated";

// The signed-in session a notice list belongs to.
export interface NoticeAccount {
  // Names the server, relay, and user, so each account has its own file.
  key: string;
  userId: string;
  relay: SyncRelayConnection;
}

// One signed-in session, read from one credential snapshot, so the account
// and every reach come from the same credentials. Once `isCurrent` turns
// false, nothing more is queued or sent for the session.
export interface NoticeSession {
  account: NoticeAccount;
  // How this session reaches this computer's workspace on its relay, or
  // null when the workspace does not sync through it.
  reachFor(workspaceId: string): NoticeReach | null;
  isCurrent(): boolean;
}

export interface PostNoticeInput {
  // This computer's workspace id.
  workspaceId: string;
  noticeId: string;
  kind: PostableNoticeKind;
  title: string;
  body: string;
  target?: NoticeTarget;
  // How an agent-run notice's run ended. The server keeps it for your other
  // devices; this computer's own list doesn't.
  runResult?: AgentRunResult;
  // Another person's relay user id. Absent, or your own id, sends the
  // notice to yourself.
  recipientUserId?: string;
  // Sends it to the owner of the workspace instead. From the owner's own
  // computer that is yourself; through a share, the relay finds the owner.
  toWorkspaceOwner?: true;
  // Keeps the notice in this computer's own list whoever signs in, for this
  // computer's person named by this computer's id for them. Takes neither
  // recipientUserId nor toWorkspaceOwner.
  onlyHere?: true;
  // Ends the post before it sends or queues, as when an automation run stops.
  signal?: AbortSignal;
}

export interface PendingAutomationWake {
  ownerStarted?: true;
  account: string;
  workspaceId: string;
  noticeId: string;
  wake: AutomationWake;
}

/** Whether a shared app waits no more. */
export type SettledApps = (appRoot: string, wait: SharedAppWait) => boolean | Promise<boolean>;

export interface NoticeStore {
  /** Relay-created personal steps in this signed-in owner's workspace. Main process only. */
  pendingAutomationWakes(): Promise<PendingAutomationWake[]>;
  skipAutomationWake(intent: PendingAutomationWake & { claimed: boolean }): Promise<void | "defer">;
  // Throws when the notice breaks the relay's rules, before keeping it.
  postNotice(input: PostNoticeInput): Promise<void>;
  setShareMoveFailure(workspaceId: string, failed: boolean): Promise<void>;
  // One row for each app and place that waits. The same request again changes nothing, also
  // once dismissed. Answers whether anything changed.
  setAppWaits(workspaceId: string, appRoot: string, asks: AppWaits | null): Promise<boolean>;
  // Leaves what was asked after the answer that settles them started, as `early` tells.
  settleSharedApps(
    workspaceId: string,
    settled: SettledApps,
    early: (appRoot: string, wait: SharedAppWait) => boolean,
  ): Promise<void>;
  // The rows and the key of the signed-in account they belong to, read
  // from one session.
  list(): Promise<{ account: string | null; notices: NoticeRow[] }>;
  // `account` is the key the caller's list showed. Account rows are marked
  // only while that account is signed in; local rows always are.
  mark(refs: readonly NoticeRef[], mark: ComputerNoticeMark, account: string | null): Promise<void>;
  // Dismisses one notice now and says whether this was its first dismissal,
  // as Run now needs: "unanswered" when the relay could not say.
  dismissFirst(
    ref: NoticeRef,
    account: string | null,
  ): Promise<"first" | "not-first" | "unanswered">;
  // Takes back a notice this computer posted: an unsent post goes, and a
  // sent one is dismissed.
  withdraw(noticeId: string, options?: { mayReturn: boolean }): Promise<void>;
  // Sends waiting posts and marks, then pulls changes. A scoped pass stops
  // when its caller is no longer current. Never rejects.
  sync(isCurrent?: () => boolean): Promise<void>;
  refreshRefusals(openedWorkspaceId?: string): Promise<void>;
  // Stops refusal work for good, as quit does before workspaces close: work
  // not started yet never reads or dismisses a refusal, and the promise
  // settles once the work already queued is done.
  stopWorkspaceRefusals(): Promise<void>;
  // The failure notice the signed-in person sent themselves about one run,
  // dismissed or not, with the computer that posted it, or null. Only read,
  // never shown.
  sentFailure(run: {
    workspaceId: string;
    automationId: string;
    claimId: string;
  }): Promise<SentFailure | null>;
}

export interface SentFailure {
  title: string;
  body: string;
  originInstallId: string;
}

const kindValues = Object.keys(NOTICE_KINDS) as [NoticeKind, ...NoticeKind[]];
const postableKindValues = kindValues.filter(
  (kind): kind is PostableNoticeKind => NOTICE_KINDS[kind].recipients !== "relay",
) as [PostableNoticeKind, ...PostableNoticeKind[]];
// A saved result from a newer dohc can name an outcome this one doesn't know. It
// drops alone: refusing it would set the whole account file aside.
const RunResult = z
  .unknown()
  .transform((value) => agentRunResult(value) ?? undefined)
  .optional();
// The relay's rules, checked before a notice is kept anywhere.
const NoticeContent = z.object({
  noticeId: z
    .string()
    .refine(
      (value) =>
        isNoticeLine(value, NOTICE_POSTED_ID_MAX_CHARS) && !value.startsWith(NOTICE_FROM_PREFIX),
    ),
  workspaceId: z.string().refine((value) => isNoticeLine(value, 256)),
  kind: z.enum(postableKindValues),
  title: z.string().refine((value) => isNoticeLine(value, NOTICE_TITLE_MAX_CHARS)),
  body: z.string().refine(isNoticeBody),
  target: z.custom<NoticeTarget>(isNoticeTarget),
  runResult: RunResult,
});
type NoticeContent = z.infer<typeof NoticeContent>;

const Reach = z.union([
  z.object({ workspaceId: z.string().min(1), shareId: z.undefined().optional() }),
  z.object({ shareId: z.string().min(1), workspaceId: z.undefined().optional() }),
]);
// Only your own posts wait in the outbox, so each names you.
const PostRequest = z
  .object({
    noticeId: z.string(),
    recipientUserId: z.string().min(1),
    kind: z.enum(kindValues),
    title: z.string(),
    body: z.string(),
    target: NoticeTargetShape,
    runResult: RunResult,
    originInstallId: z.string().min(1),
  })
  .and(Reach);

const LocalRow = z.object({
  refusalCoordinates: NoticeRow.shape.refusalCoordinates,
  pendingRefusalDismissals: z.array(RefusalCoordinate).optional(),
  noticeId: NoticeRow.shape.noticeId,
  kind: NoticeRow.shape.kind,
  workspaceId: NoticeRow.shape.workspaceId,
  title: NoticeRow.shape.title,
  body: NoticeRow.shape.body,
  detail: NoticeRow.shape.detail,
  target: NoticeTargetShape,
  sharedApp: NoticeRow.shape.sharedApp,
  createdAtMs: NoticeRow.shape.createdAtMs,
  readAtMs: NoticeRow.shape.readAtMs,
  // Kept as a tombstone until its retention ends, so the same notice is
  // not posted again.
  dismissedAtMs: z.number().int().nonnegative().nullable(),
});
type LocalRow = z.infer<typeof LocalRow>;

export const RefusalNotices = z.object({
  notices: z.array(
    z.object({
      refusalCoordinates: z.array(RefusalCoordinate),
      noticeId: z.string(),
      originId: z.string().nullable(),
      originSeq: z.number().nullable(),
      reason: z.string(),
      document: z
        .object({
          versionId: z.string().nullable(),
          path: z.string().nullable(),
          objectId: z.string(),
          lineageClaimId: z.string(),
          conflictId: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
});
type RefusalNotice = z.infer<typeof RefusalNotices>["notices"][number];

function coordinateKey(coordinate: RefusalCoordinate): string {
  return "obligationOrder" in coordinate
    ? JSON.stringify([
        "local",
        coordinate.obligationOrder,
        coordinate.checkpointSha256,
        coordinate.headSha256,
      ])
    : JSON.stringify([coordinate.originId, coordinate.originSeq, coordinate.reasonSha256]);
}

function withoutCoordinates(
  rows: RefusalCoordinate[],
  removed: RefusalCoordinate[],
): RefusalCoordinate[] {
  const keys = new Set(removed.map(coordinateKey));
  return rows.filter((row) => !keys.has(coordinateKey(row)));
}

// Names the file last, cut to fit a title, so a row's two-line clamp cuts only
// the name. A name a title can't hold is left out.
function unattributedTitle(path: string | null | undefined): string {
  const lead = "Some author names did not sync";
  const name = path?.slice(path.lastIndexOf("/") + 1) ?? "";
  if (!name) return lead;
  // Room for the name between its two quotes.
  const room = NOTICE_TITLE_MAX_CHARS - lead.length - " for ".length - 2;
  const title = `${lead} for "${cutText(name, room)}"`;
  return isNoticeLine(title, NOTICE_TITLE_MAX_CHARS) ? title : lead;
}

function noteTitle(lead: string, path: string | null | undefined): string {
  const name = path?.slice(path.lastIndexOf("/") + 1) ?? "";
  const title = `${lead}${cutText(name, NOTICE_TITLE_MAX_CHARS - lead.length)}`;
  return name && isNoticeLine(title, NOTICE_TITLE_MAX_CHARS) ? title : `${lead}a note`;
}

const RelayRow = z.object({
  ownerStarted: z.literal(true).optional(),
  wake: z.custom<AutomationWake>(isAutomationWake).optional(),
  noticeId: NoticeRow.shape.noticeId,
  changeSeq: z.number().int().positive(),
  workspaceId: NoticeRow.shape.workspaceId,
  recipientShareId: NoticeRow.shape.recipientShareId,
  kind: NoticeRow.shape.kind,
  senderKind: z.enum(["person", "agent", "automation"]),
  senderUserId: z.string().min(1).max(1_024),
  senderLabel: NoticeRow.shape.senderLabel.unwrap(),
  title: NoticeRow.shape.title,
  body: NoticeRow.shape.body,
  target: NoticeRow.shape.target,
  originInstallId: z.string().min(1).max(256),
  createdAtMs: NoticeRow.shape.createdAtMs,
  readAtMs: NoticeRow.shape.readAtMs,
  dismissedAtMs: z.number().int().nonnegative().nullable(),
  // The relay's own retention for the row, which each mark starts again.
  expiresAtMs: z.number().int().positive(),
  removed: z.boolean(),
});
type RelayRow = z.infer<typeof RelayRow>;

const LocalFile = z.object({
  version: z.literal(1),
  rows: z.array(LocalRow),
});
type LocalFile = z.infer<typeof LocalFile>;

const OutboxMark = z.object({
  withdraw: z.literal(true).optional(),
  noticeId: NoticeRow.shape.noticeId,
  mark: z.enum(["read", "dismissed"]),
  atMs: z.number().int().nonnegative(),
});
type OutboxMark = z.infer<typeof OutboxMark>;

// Version 2 keeps each row's expiry from the relay. A version 1 file is read
// once for its waiting marks; its rows, cursor, and unsent posts go, and the
// list refills from the relay.
const AccountFile = z.object({
  version: z.literal(2),
  cursor: z.string().max(64).nullable(),
  hasMore: z.boolean().optional(),
  // The server answered that it has no notice list. Notices for this account
  // stay on this computer until a pull succeeds.
  routesMissing: z.boolean(),
  rows: z.array(RelayRow),
  posts: z.array(
    z.object({
      request: PostRequest,
      // This computer's workspace, which a notice through a share does not
      // name, so the notice can move to this computer's list.
      workspaceId: z.string().min(1),
      createdAtMs: NoticeRow.shape.createdAtMs,
      // The relay accepted it; the next finished pull settles it.
      sent: z.boolean(),
      // Taken back while unsent. A post never sent is dropped; one that went
      // out is dismissed once the relay confirms it holds it.
      withdrawn: z.literal(true).optional(),
      // It went out at least once, and the relay may hold it even though no
      // answer came back.
      attempted: z.literal(true).optional(),
    }),
  ),
  marks: z.array(OutboxMark),
});
type AccountFile = z.infer<typeof AccountFile>;

// What a version 1 account file still gives: the marks this computer had not sent, withdrawals
// included. Other fields are left unread.
const AccountFileVersion1 = z.object({ version: z.literal(1), marks: z.array(OutboxMark) });

const RelayPage = z.object({
  ok: z.literal(true),
  notices: z.array(z.unknown()).max(NOTICE_PAGE_MAX),
  nextCursor: z.string().min(1).max(64),
  hasMore: z.boolean(),
  replace: z.boolean(),
  // A relay from before personal agents sends no revision.
  personalAgentsRevision: z.number().int().nonnegative().optional(),
});

class RelayRefusal extends Error {
  constructor(
    readonly reason: "invalid" | "refused" | "rate-limited" | "list-full" | "routes-missing",
  ) {
    super(reason);
  }
}

class SessionChanged extends Error {}

/**
 * Notices sent to a person, kept in main under `directory`: one file for this
 * computer and one per signed-in account. Your own account notices go through
 * the account's outbox to its relay list, and every computer pulls that list.
 * A notice stays on this computer when nobody is signed in, when its workspace
 * does not sync through the signed-in server, or when that server has no
 * notice list. A local notice stays local.
 */
export function createNoticeStore(deps: {
  directory: string;
  // The signed-in session, or null when nobody is signed in to a relay.
  session(): Promise<NoticeSession | null>;
  installId(): string;
  onChanged(): void;
  // A pull read the account's personal agents revision. The roster cache
  // reads the roster again when it holds another.
  onPersonalAgentsRevision?(account: NoticeAccount, revision: number): void;
  // Null keeps cached rows for a workspace whose engine could not be read.
  refusalNotices?(
    openedWorkspaceId?: string,
  ): Promise<{ workspaceId: string; notices: RefusalNotice[] | null }[]>;
  dismissRefusal?(
    workspaceId: string,
    noticeId: string,
    refusalCoordinates: RefusalCoordinate[],
  ): Promise<void>;
  nowMs?: () => number;
  outboxPostLimit?: number;
  fileOperations?: DurableFileOperations;
}): NoticeStore {
  const nowMs = deps.nowMs ?? Date.now;
  const outboxPostLimit = deps.outboxPostLimit ?? NOTICE_LIST_ROW_LIMIT;
  let localFile: LocalFile | null = null;
  const accountFiles = new Map<string, AccountFile>();

  // File operations run one at a time; relay calls run outside the queue.
  // Saves sync file data. On Windows, a power cut can still undo the rename.
  let queue: Promise<unknown> = Promise.resolve();
  function locked<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  }
  let refusalsStopped = false;
  let refusalsDrained: Promise<void> | null = null;
  function stopWorkspaceRefusals(): Promise<void> {
    refusalsStopped = true;
    return (refusalsDrained ??= queue.then(() => undefined));
  }

  const accountFileName = (account: NoticeAccount) =>
    `account-${createHash("sha256").update(account.key).digest("hex").slice(0, 32)}.json`;

  // `upgrade` reads a file in an older shape, or answers null to treat it as damaged.
  async function load<T>(
    name: string,
    schema: z.ZodType<T>,
    empty: T,
    upgrade?: (json: unknown) => T | null,
  ): Promise<T> {
    const path = join(deps.directory, name);
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      json = undefined;
    }
    const parsed = schema.safeParse(json);
    if (parsed.success) return parsed.data;
    const upgraded = upgrade?.(json) ?? null;
    if (upgraded !== null) return upgraded;
    // Keep a damaged file for inspection and start again. An account list
    // refills from the relay because its cursor starts over.
    console.error(`[notices] ${name} is damaged; it was moved aside`, parsed.error);
    await rename(path, `${path}.damaged`);
    return empty;
  }

  async function save(name: string, value: LocalFile | AccountFile): Promise<void> {
    try {
      await mkdir(deps.directory, { recursive: true });
      await atomicWriteFile(join(deps.directory, name), JSON.stringify(value), deps.fileOperations);
    } catch (error) {
      localFile = null;
      accountFiles.clear();
      throw error;
    }
  }

  async function loadLocal(): Promise<LocalFile> {
    if (!localFile) {
      localFile = await load("local.json", LocalFile, { version: 1, rows: [] });
      if (pruneLocal(localFile)) await saveLocal(localFile);
    }
    return localFile;
  }

  // The cache takes a file only once it is saved. A caller that must not
  // change the cache on a failed save changes a copy and saves that.
  async function saveLocal(file: LocalFile): Promise<void> {
    await save("local.json", file);
    localFile = file;
  }

  function pruneLocal(file: LocalFile): boolean {
    // Dismissed refusal rows also wait for the engine to acknowledge them on next open.
    const pending = file.rows.filter((row) => isRefusalNoticeKind(row.kind));
    const rest = file.rows.filter((row) => !isRefusalNoticeKind(row.kind));
    const kept = [...pending, ...retained(rest, LOCAL_NOTICE_ROW_LIMIT, localRowLive(nowMs()))];
    if (kept.length === file.rows.length) return false;
    file.rows = kept;
    return true;
  }

  async function loadAccount(account: NoticeAccount): Promise<AccountFile> {
    const name = accountFileName(account);
    let file = accountFiles.get(name);
    if (!file) {
      const empty = (marks: OutboxMark[]): AccountFile => ({
        version: 2,
        cursor: null,
        routesMissing: false,
        rows: [],
        posts: [],
        marks,
      });
      const read = { upgraded: false };
      file = await load(name, AccountFile, empty([]), (json) => {
        const old = AccountFileVersion1.safeParse(json);
        if (!old.success) return null;
        read.upgraded = true;
        return empty(old.data.marks);
      });
      // Older desktops saved the payload and cursor but dropped the relay's
      // origin check. Refresh those rows without resetting posts or marks.
      if (file.rows.some((row) => row.wake && !row.ownerStarted && row.dismissedAtMs === null))
        file.cursor = null;
      accountFiles.set(name, file);
      if (pruneAccount(file) || read.upgraded) await saveAccount(account, file);
    }
    return file;
  }

  async function saveAccount(account: NoticeAccount, file: AccountFile): Promise<void> {
    await save(accountFileName(account), file);
    accountFiles.set(accountFileName(account), file);
  }

  // Only cached relay rows age out, when the relay lets them go; the outbox has its own limit.
  function pruneAccount(file: AccountFile): boolean {
    const now = nowMs();
    const kept = retained(file.rows, NOTICE_LIST_ROW_LIMIT, (row) => row.expiresAtMs > now);
    if (kept === file.rows) return false;
    file.rows = kept;
    return true;
  }

  function addLocal(
    file: LocalFile,
    content: Omit<LocalRow, "createdAtMs" | "readAtMs" | "dismissedAtMs">,
    createdAtMs: number,
  ): boolean {
    if (file.rows.some((existing) => existing.noticeId === content.noticeId)) return false;
    file.rows.push({ ...content, createdAtMs, readAtMs: null, dismissedAtMs: null });
    return true;
  }

  // One waiting mark per notice. Dismissed takes the place of read, and read
  // adds nothing to dismissed. Returns false when nothing changed.
  function queueMark(
    file: AccountFile,
    noticeId: string,
    mark: ComputerNoticeMark,
    withdraw = false,
  ): boolean {
    const index = file.marks.findIndex((waiting) => waiting.noticeId === noticeId);
    const waiting = file.marks[index];
    if (
      waiting &&
      (waiting.mark === "dismissed" || mark === "read") &&
      (!withdraw || waiting.withdraw)
    )
      return false;
    // A new object, so a batch already on its way still names the old mark.
    const entry = {
      noticeId,
      mark,
      atMs: nowMs(),
      ...(withdraw ? { withdraw: true as const } : {}),
    };
    if (waiting) file.marks[index] = entry;
    else file.marks.push(entry);
    return true;
  }

  async function relay(session: NoticeSession, path: string, body?: unknown): Promise<Response> {
    if (!session.isCurrent()) throw new SessionChanged();
    const refusal = (reason: RelayRefusal["reason"]) => () => new RelayRefusal(reason);
    return relayRequest({
      relay: session.account.relay,
      path,
      init:
        body === undefined
          ? undefined
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      // An older server answers 404 for every notice route.
      errors: {
        400: refusal("invalid"),
        403: refusal("refused"),
        404: refusal("routes-missing"),
        409: refusal("list-full"),
        429: refusal("rate-limited"),
      },
      label: "Notices",
    });
  }

  // The server has no notice list. Waiting notices move to this computer's
  // list, and one local notice says why, once per account.
  async function noteRoutesMissing(session: NoticeSession): Promise<void> {
    const changed = await locked(async () => {
      const account = session.account;
      const file = await loadAccount(account);
      const local = await loadLocal();
      if (!session.isCurrent()) throw new SessionChanged();
      if (file.routesMissing && file.posts.length === 0 && file.marks.length === 0) return false;
      for (const { request, workspaceId, createdAtMs } of file.posts) {
        addLocal(
          local,
          {
            noticeId: request.noticeId,
            kind: request.kind,
            workspaceId,
            title: request.title,
            body: request.body,
            target: request.target,
          },
          createdAtMs,
        );
      }
      file.posts = [];
      file.marks = [];
      if (!file.routesMissing) {
        file.routesMissing = true;
        addLocal(
          local,
          {
            noticeId: `${SERVER_OUTDATED_KIND}:${accountFileName(account)}`,
            kind: SERVER_OUTDATED_KIND,
            workspaceId: null,
            title: "Your server does not sync Notices",
            body: "Notices stay on this computer until the server runs a newer version of dohc.",
            target: {},
          },
          nowMs(),
        );
      }
      await saveLocal(local);
      await saveAccount(account, file);
      return true;
    });
    if (changed) deps.onChanged();
  }

  // Sends waiting posts one at a time. A post the relay refuses, such as one
  // through a share that ended, moves to this computer's list; an invalid one
  // is dropped. Anything else leaves the rest waiting for the next pass.
  async function sendPosts(session: NoticeSession): Promise<"done" | "routes-missing"> {
    const account = session.account;
    for (;;) {
      const post = await locked(async () => {
        const file = await loadAccount(account);
        // A post taken back before it ever left never needs to go. One that
        // went out may already be on the relay: it goes again, which the
        // relay takes once, so its dismissal can follow.
        const withdrawn = file.posts.filter(
          (waiting) => !waiting.sent && waiting.withdrawn && !waiting.attempted,
        );
        if (withdrawn.length > 0) {
          const ids = new Set(withdrawn.map((waiting) => waiting.request.noticeId));
          file.posts = file.posts.filter((waiting) => !withdrawn.includes(waiting));
          file.marks = file.marks.filter((waiting) => !ids.has(waiting.noticeId));
        }
        const next = file.posts.find((waiting) => !waiting.sent);
        // Recorded before it leaves, so a lost answer leaves it uncertain.
        if (next && !next.attempted) next.attempted = true;
        if (withdrawn.length > 0 || next) await saveAccount(account, file);
        return next;
      });
      if (!post) return "done";
      let outcome: "sent" | "refused" | "invalid" = "sent";
      try {
        await relay(session, "/sync/notices", post.request);
      } catch (error) {
        if (error instanceof SessionChanged) throw error;
        if (!(error instanceof RelayRefusal) || error.reason === "rate-limited") {
          console.warn("[notices] a notice could not be sent; the next pass tries again", error);
          return "done";
        }
        if (error.reason === "routes-missing") return "routes-missing";
        if (error.reason === "invalid") {
          console.error("[notices] the server refused a notice as invalid; it was dropped");
          outcome = "invalid";
        } else {
          outcome = "refused";
        }
      }
      // The outbox as it is now: the person may have read or dismissed the
      // notice while the post was on its way, and a dismissal takes the
      // post out of the outbox.
      const moved = await locked(async () => {
        const file = await loadAccount(account);
        const noticeId = post.request.noticeId;
        const current = file.posts.find((waiting) => waiting.request.noticeId === noticeId);
        if (outcome === "sent") {
          // The relay holds the row now, so a waiting mark goes with the
          // next batch.
          if (current) current.sent = true;
          await saveAccount(account, file);
          return false;
        }
        file.posts = file.posts.filter((waiting) => waiting !== current);
        const mark = file.marks.find((waiting) => waiting.noticeId === noticeId);
        file.marks = file.marks.filter((waiting) => waiting !== mark);
        // A skipped schedule's notice the relay refuses was one it already
        // settled: kept here, its Run now would skip the relay's check.
        if (outcome === "refused" && post.request.kind !== "schedule-skipped") {
          const local = await loadLocal();
          const { request } = post;
          addLocal(
            local,
            {
              noticeId,
              kind: request.kind,
              workspaceId: post.workspaceId,
              title: request.title,
              body: request.body,
              target: request.target,
            },
            post.createdAtMs,
          );
          const row = local.rows.find((candidate) => candidate.noticeId === noticeId);
          if (row && mark?.mark === "read") row.readAtMs ??= mark.atMs;
          if (row && mark?.mark === "dismissed") row.dismissedAtMs ??= mark.atMs;
          await saveLocal(local);
        }
        await saveAccount(account, file);
        return outcome === "refused" && post.request.kind !== "schedule-skipped";
      });
      if (moved) deps.onChanged();
    }
  }

  // A mark for one of your posts waits until the relay has accepted the
  // post, or the relay would answer for a row it does not hold yet.
  async function sendMarks(session: NoticeSession): Promise<"done" | "routes-missing"> {
    const account = session.account;
    for (;;) {
      const batch = await locked(async () => {
        const file = await loadAccount(account);
        const unsent = new Set(
          file.posts.filter((post) => !post.sent).map((post) => post.request.noticeId),
        );
        return file.marks
          .filter((waiting) => !unsent.has(waiting.noticeId))
          .slice(0, NOTICE_MARKS_PER_REQUEST);
      });
      if (batch.length === 0) return "done";
      try {
        await relay(session, "/sync/notices/marks", {
          marks: batch.map(({ noticeId, mark, withdraw }) => ({
            noticeId,
            mark,
            ...(withdraw ? { withdraw } : {}),
          })),
        });
      } catch (error) {
        if (error instanceof SessionChanged) throw error;
        if (error instanceof RelayRefusal && error.reason === "routes-missing")
          return "routes-missing";
        if (!(error instanceof RelayRefusal) || error.reason === "rate-limited") {
          console.warn("[notices] marks could not be sent; the next pass tries again", error);
          return "done";
        }
        console.error("[notices] the server refused marks; they were dropped", error.reason);
      }
      await locked(async () => {
        const file = await loadAccount(account);
        // A mark replaced while the batch was on its way stays for the next one.
        file.marks = file.marks.filter((waiting) => !batch.includes(waiting));
        // Keep the marks on the rows until the next pull brings them back. The relay kept each
        // marked row for the mark's retention, so a pull that fails can't let this copy go first.
        for (const { noticeId, mark, atMs } of batch) {
          const row = file.rows.find((candidate) => candidate.noticeId === noticeId);
          if (!row) continue;
          if (mark === "read") row.readAtMs ??= atMs;
          else row.dismissedAtMs ??= atMs;
          const retentionMs =
            mark === "read" ? NOTICE_READ_RETENTION_MS : NOTICE_DISMISSED_RETENTION_MS;
          row.expiresAtMs = Math.max(row.expiresAtMs, atMs + retentionMs);
        }
        await saveAccount(account, file);
      });
    }
  }

  async function syncAccount(
    session: NoticeSession,
    accountIsCurrent: () => boolean,
  ): Promise<void> {
    const account = session.account;
    if ((await sendPosts(session)) === "routes-missing") return await noteRoutesMissing(session);
    if ((await sendMarks(session)) === "routes-missing") return await noteRoutesMissing(session);

    let changed = false;
    let personalAgentsRevision: number | null = null;
    try {
      for (let more = true; more;) {
        const cursor = await locked(async () => (await loadAccount(account)).cursor);
        const query = new URLSearchParams({
          limit: String(NOTICE_PAGE_MAX),
          ...(cursor === null ? {} : { cursor }),
        });
        let page: z.infer<typeof RelayPage>;
        try {
          page = RelayPage.parse(await (await relay(session, `/sync/notices?${query}`)).json());
        } catch (error) {
          if (error instanceof RelayRefusal && error.reason === "routes-missing") {
            return await noteRoutesMissing(session);
          }
          throw error;
        }
        changed =
          (await locked(async () => {
            const file = await loadAccount(account);
            if (!session.isCurrent()) throw new SessionChanged();
            const merged = merge(file, page);
            if (!merged && file.cursor === page.nextCursor && !file.routesMissing) return false;
            file.cursor = page.nextCursor;
            file.hasMore = page.hasMore;
            file.routesMissing = false;
            await saveAccount(account, file);
            return merged;
          })) || changed;
        personalAgentsRevision = page.personalAgentsRevision ?? personalAgentsRevision;
        more = page.hasMore;
      }
      if (personalAgentsRevision !== null && session.isCurrent()) {
        deps.onPersonalAgentsRevision?.(account, personalAgentsRevision);
      }
      // Every sent post went out before this pull began, so the pull has
      // settled it: its row arrived, or the relay already had that notice.
      changed =
        (await locked(async () => {
          const file = await loadAccount(account);
          const waiting = file.posts.filter((post) => !post.sent);
          const settled = waiting.length !== file.posts.length;
          file.posts = waiting;
          const pruned = pruneAccount(file);
          if (settled || pruned) await saveAccount(account, file);
          return pruned;
        })) || changed;
    } finally {
      // Saved rows outlive the share scope; announce them for this account.
      if (changed && accountIsCurrent()) deps.onChanged();
    }
  }

  let running: Promise<void> | null = null;
  let again = false;
  let nextCurrent: (() => boolean) | undefined;
  function sync(isCurrent?: () => boolean): Promise<void> {
    if (running) {
      // An account-wide request must survive the closure of a share window.
      if (!again) nextCurrent = isCurrent;
      else if (nextCurrent && isCurrent) {
        const waiting = nextCurrent;
        nextCurrent = () => waiting() || isCurrent();
      } else nextCurrent = undefined;
      again = true;
      return running;
    }
    nextCurrent = isCurrent;
    running = (async () => {
      try {
        do {
          again = false;
          const current = nextCurrent;
          nextCurrent = undefined;
          try {
            const session = await deps.session();
            if (current && !current()) continue;
            if (session)
              await syncAccount(
                current
                  ? {
                      ...session,
                      isCurrent: () => current() && session.isCurrent(),
                    }
                  : session,
                session.isCurrent,
              );
            if (current && !current()) continue;
            const pruned = await locked(async () => {
              const local = await loadLocal();
              if (!pruneLocal(local)) return false;
              await saveLocal(local);
              return true;
            });
            if (pruned) deps.onChanged();
          } catch (error) {
            // A pass for a session that ended stops; the next pass uses the new one.
            if (error instanceof SessionChanged) {
              if (!current) again = true;
            } else console.warn("[notices] sync failed; the next pass tries again", error);
          }
        } while (again);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  async function refreshRefusals(openedWorkspaceId?: string): Promise<void> {
    if (!deps.refusalNotices || refusalsStopped) return;
    const readRefusals = deps.refusalNotices;
    const changed = await locked(async () => {
      if (refusalsStopped) return false;
      const workspaces = await readRefusals(openedWorkspaceId);
      const prior = await loadLocal();
      const previousRows = new Map(prior.rows.map((row) => [row.noticeId, row]));
      const failedWorkspaces = new Set(
        workspaces.filter((row) => row.notices === null).map((row) => row.workspaceId),
      );
      const rows = prior.rows.filter(
        (row) =>
          !isRefusalNoticeKind(row.kind) ||
          (row.workspaceId !== null && failedWorkspaces.has(row.workspaceId)),
      );
      for (const { workspaceId, notices } of workspaces) {
        if (notices === null) continue;
        for (const refusal of notices) {
          const previous = previousRows.get(refusal.noticeId);
          const currentKeys = new Set(refusal.refusalCoordinates.map(coordinateKey));
          const pendingRefusalDismissals = (previous?.pendingRefusalDismissals ?? []).filter(
            (row) => currentKeys.has(coordinateKey(row)),
          );
          if (pendingRefusalDismissals.length > 0) {
            try {
              await deps.dismissRefusal?.(workspaceId, refusal.noticeId, pendingRefusalDismissals);
            } catch (error) {
              console.warn(
                "[notices] could not apply queued sync refusal dismissal",
                workspaceId,
                error,
              );
            }
          }
          const refusalCoordinates = withoutCoordinates(
            refusal.refusalCoordinates,
            pendingRefusalDismissals,
          );
          if (refusalCoordinates.length === 0 && previous) {
            // Keep only the shown refusals hidden until an engine read confirms their deletion.
            rows.push({
              ...previous,
              refusalCoordinates,
              pendingRefusalDismissals,
              dismissedAtMs: previous.dismissedAtMs ?? nowMs(),
            });
            continue;
          }
          const document = refusal.document;
          const name = document?.path ? `"${[...document.path].slice(0, 180).join("")}"` : "a file";
          const tooLarge = /too large|exceeds|projection.*limit/iu.test(refusal.reason);
          const bindingChanged = refusal.reason === SETTLEMENT_BINDING_CHANGED;
          const markdownHeld = refusal.reason === "markdown-write-held";
          // Reopening the workspace could not write the note's kept edits to its file.
          const savePending = refusal.reason === MARKDOWN_SAVE_PENDING;
          // Says only what holds for every refused save: its author names did not sync.
          const attributionRefused = refusal.reason === SETTLEMENT_ATTRIBUTION_REFUSED;
          // A joined workspace's chat message, comment or reaction. It names no file.
          // A received canvas's comment, kept unsent once the share went to View.
          const commentLowered = refusal.reason === SHARE_COMMENT_LEVEL_LOWERED;
          // A received canvas's Room post, kept unsent once the Room was read-only.
          const roomWithheld = refusal.reason === SHARE_CHAT_WITHHELD;
          const chatRefused =
            refusal.reason === SHARE_CHAT_REFUSED || commentLowered || roomWithheld;
          const newerFormat = refusal.reason === "ydoc-note-uses-a-newer-body-format";
          const target =
            NoticeTargetShape.safeParse(document?.path ? { path: document.path } : {}).data ?? {};
          const body = commentLowered
            ? "The owner changed this share to View before your comment reached them. dohc kept it beside the file. Ask the owner for Comment access, then comment again."
            : roomWithheld
              ? "The Room wasn't taking your posts when dohc tried to send it. dohc kept it on this device and won't send it."
              : chatRefused
                ? "dohc set it aside and sent the messages after it. Send it again if you still need it."
                : newerFormat
                  ? `${document?.path ? name : "This note"} uses a newer format than this version of dohc reads. dohc kept the change it received. Update dohc.`
                  : markdownHeld
                    ? "Saving it might also change parts dohc cannot show."
                    : savePending
                      ? "The file still needs saving. dohc kept your edits. Open the note to save them."
                      : attributionRefused
                        ? "dohc could not confirm who made one or more saves to this file, so it did not sync their author names. Other History entries keep theirs."
                        : bindingChanged
                          ? `The name, location, or sharing of ${name} changed before this save arrived.${target.path ? " Open the file to continue." : ""}`
                          : `dohc could not update ${name}.${tooLarge ? " The change is too large." : ""} ${
                              document?.conflictId
                                ? "Open its conflict and choose a copy."
                                : tooLarge
                                  ? "Make the file smaller, then try sync again."
                                  : "Review the file, then try sync again."
                            }`;
          rows.push(
            LocalRow.parse({
              noticeId: refusal.noticeId,
              workspaceId,
              kind: markdownHeld ? "markdown-write-held" : "sync-refusal",
              refusalCoordinates,
              pendingRefusalDismissals,
              title: commentLowered
                ? "Your comment was not sent"
                : roomWithheld
                  ? "Your Room message was not sent"
                  : chatRefused
                    ? "The server did not accept a chat message"
                    : newerFormat
                      ? "A note needs a newer version of dohc"
                      : attributionRefused
                        ? unattributedTitle(document?.path)
                        : markdownHeld
                          ? noteTitle("Held a change to ", document?.path)
                          : savePending
                            ? noteTitle("Edits not saved to ", document?.path)
                            : bindingChanged
                              ? "dohc skipped an earlier save"
                              : "A change needs your review",
              body,
              detail: [
                refusal.reason,
                `Workspace: ${workspaceId}`,
                ...(chatRefused
                  ? []
                  : [
                      `Object: ${document?.objectId ?? "unknown"}`,
                      `Lineage: ${document?.lineageClaimId ?? "unknown"}`,
                    ]),
                ...(refusal.originId === null
                  ? []
                  : [`Origin: ${refusal.originId}:${refusal.originSeq}`]),
              ].join("\n"),
              target,
              createdAtMs:
                previous?.dismissedAtMs == null ? (previous?.createdAtMs ?? nowMs()) : nowMs(),
              readAtMs:
                withoutCoordinates(refusalCoordinates, previous?.refusalCoordinates ?? [])
                  .length === 0
                  ? (previous?.readAtMs ?? null)
                  : null,
              dismissedAtMs: null,
            }),
          );
        }
      }
      if (JSON.stringify(rows) === JSON.stringify(prior.rows)) return false;
      await saveLocal({ ...prior, rows });
      return true;
    });
    if (changed) deps.onChanged();
  }

  // Keeps the one local row of this kind and target, or none without words.
  async function setLocalNotice(
    { kind, workspaceId, target }: Pick<LocalRow, "kind" | "workspaceId" | "target">,
    words: Pick<LocalRow, "title" | "body" | "detail" | "sharedApp"> | null,
  ): Promise<boolean> {
    const matches = (row: LocalRow) =>
      row.kind === kind &&
      row.workspaceId === workspaceId &&
      row.target.path === target.path &&
      row.target.share === target.share;
    const changed = await locked(async () => {
      const local = await loadLocal();
      const held = local.rows.find(matches);
      if (held ? words && held.detail === words.detail : !words) return false;
      const next = { ...local, rows: local.rows.filter((row) => !matches(row)) };
      const noticeId = kind + ":" + randomUUID();
      if (words) addLocal(next, { noticeId, kind, workspaceId, ...words, target }, nowMs());
      // One row that can't be read back would cost the whole list.
      if (!LocalFile.safeParse(next).success) return false;
      await saveLocal(next);
      return true;
    });
    if (changed) deps.onChanged();
    return changed;
  }

  async function setShareMoveFailure(workspaceId: string, failed: boolean): Promise<void> {
    await setLocalNotice(
      { kind: "share-move-failed", workspaceId, target: {} },
      failed
        ? { title: sharingWords.appLinkMoveFailed, body: sharingWords.appLinkMoveFailedBody }
        : null,
    );
  }

  function setAppWaits(workspaceId: string, appRoot: string, asks: AppWaits | null) {
    const ends = " waits for you";
    const name = cutText(basename(appRoot), NOTICE_TITLE_MAX_CHARS - ends.length);
    const sharedApp = asks?.sharedApp;
    // An app waits once for its links, and once for each person on a canvas.
    const share = sharedApp && { share: (sharedApp.canvas && sharedApp.grantId) || "link" };
    return setLocalNotice(
      { kind: APP_WAITS_KIND, workspaceId, target: { path: appRoot, ...share } },
      asks && {
        title: name + ends,
        body: cutText(asks.words, NOTICE_BODY_MAX_CHARS),
        detail: asks.request,
        sharedApp,
      },
    );
  }

  // `settled` may read files, so it runs outside the lock.
  async function settleSharedApps(
    workspaceId: string,
    settled: SettledApps,
    early: (appRoot: string, wait: SharedAppWait) => boolean,
  ): Promise<void> {
    const ids = new Set<string>();
    for (const { workspaceId: home, noticeId, target, sharedApp } of (await locked(loadLocal)).rows)
      if (home === workspaceId && sharedApp && (await settled(target.path!, sharedApp)))
        ids.add(noticeId);
    if (!ids.size) return;
    await locked(async () => {
      const local = await loadLocal();
      // Read here, since an agent may ask for the same again until now.
      const stays = ({ noticeId, target, sharedApp }: LocalRow) =>
        !ids.has(noticeId) || !early(target.path!, sharedApp!);
      await saveLocal({ ...local, rows: local.rows.filter(stays) });
    });
    deps.onChanged();
  }

  async function postNotice(input: PostNoticeInput): Promise<void> {
    const content = NoticeContent.parse({
      noticeId: input.noticeId,
      workspaceId: input.workspaceId,
      kind: input.kind,
      title: input.title,
      body: input.body,
      target: input.target ?? {},
      runResult: input.runResult,
    });
    // A session that changes while the notice is placed is read again.
    for (let attempt = 1; ; attempt += 1) {
      try {
        const to: NoticeRecipient | null = input.onlyHere
          ? null
          : input.toWorkspaceOwner
            ? { toWorkspaceOwner: true }
            : input.recipientUserId === undefined
              ? null
              : { recipientUserId: input.recipientUserId };
        return await postOnce(to, content, input.signal, input.onlyHere === true);
      } catch (error) {
        if (!(error instanceof SessionChanged)) throw error;
        if (attempt === 3) throw new NoticeNotSentError("Your server session changed. Try again.");
      }
    }
  }

  // `to` is null for yourself.
  async function postOnce(
    to: NoticeRecipient | null,
    content: NoticeContent,
    signal: AbortSignal | undefined,
    onlyHere: boolean,
  ): Promise<void> {
    // A notice kept only here never reads the session, so a sign-in cannot send it anywhere else.
    const session = onlyHere ? null : await deps.session();
    const reach = session?.reachFor(content.workspaceId) ?? null;
    const fields = {
      noticeId: content.noticeId,
      kind: content.kind,
      title: content.title,
      body: content.body,
      target: content.target,
      ...(content.runResult ? { runResult: content.runResult } : {}),
      originInstallId: deps.installId(),
    };
    // The owner's own computer names the workspace, so its owner is you.
    const toSomeoneElse = to?.toWorkspaceOwner
      ? reach?.shareId !== undefined
      : to !== null && to.recipientUserId !== session?.account.userId;
    if (to !== null && toSomeoneElse) {
      if (!session || !reach) {
        throw new NoticeNotSentError(
          "Notices reach other people through a server. Sync this workspace with an up-to-date server first.",
        );
      }
      return await postToAnotherPerson(session, { ...reach, ...to, ...fields }, signal);
    }
    const createdAtMs = nowMs();
    const queued = await locked(async () => {
      const local = await loadLocal();
      const file = session && reach ? await loadAccount(session.account) : null;
      // Checked after the loads, just before either list changes.
      if (session && !session.isCurrent()) throw new SessionChanged();
      signal?.throwIfAborted();
      // A notice kept on this computer stays here.
      if (local.rows.some((row) => row.noticeId === content.noticeId)) return false;
      if (session && reach && file && !file.routesMissing) {
        const known =
          file.rows.some((row) => row.noticeId === content.noticeId) ||
          file.posts.some((post) => post.request.noticeId === content.noticeId);
        if (known) return false;
        // Copies, so a failed save leaves no post behind that a retry would
        // take for a saved one.
        const next: AccountFile = { ...file, posts: [...file.posts], marks: [...file.marks] };
        dropOldestUnsent(next);
        next.posts.push({
          request: { ...reach, ...fields, recipientUserId: session.account.userId },
          workspaceId: content.workspaceId,
          createdAtMs,
          sent: false,
        });
        await saveAccount(session.account, next);
        return true;
      }
      const next: LocalFile = { ...local, rows: [...local.rows] };
      const { runResult: _runResult, ...row } = content;
      addLocal(next, row, createdAtMs);
      await saveLocal(next);
      return true;
    });
    if (!queued) return;
    deps.onChanged();
    if (session && reach) void sync();
  }

  // Makes room for one more unsent post. The oldest unsent posts go, with
  // any marks waiting on them. A skipped schedule's notice never goes: its
  // schedule's mark already moved past what it reports.
  function dropOldestUnsent(file: AccountFile): void {
    const unsent = file.posts.filter(
      (post) => !post.sent && post.request.kind !== "schedule-skipped",
    );
    if (unsent.length < outboxPostLimit) return;
    const dropped = new Set(unsent.slice(0, unsent.length - outboxPostLimit + 1));
    const droppedIds = new Set([...dropped].map((post) => post.request.noticeId));
    file.posts = file.posts.filter((post) => !dropped.has(post));
    file.marks = file.marks.filter((waiting) => !droppedIds.has(waiting.noticeId));
  }

  // Sent at once rather than queued, so the caller learns whether the
  // relay accepted it.
  async function postToAnotherPerson(
    session: NoticeSession,
    request: PostNoticeRequest,
    signal?: AbortSignal,
  ): Promise<void> {
    if (await locked(async () => (await loadAccount(session.account)).routesMissing)) {
      throw new NoticeNotSentError(
        "Your server does not sync Notices. Update the server, then try again.",
      );
    }
    signal?.throwIfAborted();
    try {
      await relay(session, "/sync/notices", request);
    } catch (error) {
      if (!(error instanceof RelayRefusal)) throw error;
      switch (error.reason) {
        case "routes-missing":
          await noteRoutesMissing(session);
          throw new NoticeNotSentError(
            "Your server does not sync Notices. Update the server, then try again.",
          );
        case "refused":
          throw new NoticeNotSentError("This person cannot open what the Notice points to.");
        case "rate-limited":
          throw new NoticeNotSentError(
            "Too many Notices went to other people. Wait a minute, then try again.",
          );
        case "list-full":
          throw new NoticeNotSentError("This person has too many unread Notices to get this one.");
        case "invalid":
          throw error;
      }
    }
  }

  async function list(): Promise<{ account: string | null; notices: NoticeRow[] }> {
    await refreshRefusals().catch((error) => {
      console.warn("[notices] could not refresh sync refusals", error);
    });
    const account = (await deps.session())?.account ?? null;
    return await locked(async () => {
      const local = await loadLocal();
      if (pruneLocal(local)) await saveLocal(local);
      const rows = local.rows
        .filter((row) => row.dismissedAtMs === null)
        .filter(({ sharedApp }) => !sharedApp || sharedApp.account === account?.key)
        .map((row): NoticeRow => ({
          store: "local",
          noticeId: row.noticeId,
          kind: row.kind,
          workspaceId: row.workspaceId,
          recipientShareId: null,
          senderKind: Object.hasOwn(NOTICE_KINDS, row.kind)
            ? NOTICE_KINDS[row.kind as NoticeKind].senderKind
            : null,
          senderLabel: null,
          title: row.title,
          body: row.body,
          ...(row.detail === undefined ? {} : { detail: row.detail }),
          ...(row.refusalCoordinates === undefined
            ? {}
            : { refusalCoordinates: row.refusalCoordinates }),
          target: row.target,
          sharedApp: row.sharedApp,
          createdAtMs: row.createdAtMs,
          readAtMs: row.readAtMs,
          postedHere: true,
        }));
      if (account) {
        const file = await loadAccount(account);
        if (pruneAccount(file)) await saveAccount(account, file);
        const marks = new Map(file.marks.map((waiting) => [waiting.noticeId, waiting]));
        const shown = (noticeId: string) => marks.get(noticeId)?.mark !== "dismissed";
        const readAt = (noticeId: string, readAtMs: number | null) =>
          readAtMs ?? marks.get(noticeId)?.atMs ?? null;
        const pulled = new Set<string>();
        for (const row of file.rows) {
          pulled.add(row.noticeId);
          if (row.dismissedAtMs !== null || !shown(row.noticeId)) continue;
          rows.push({
            store: "account",
            noticeId: row.noticeId,
            kind: row.kind,
            workspaceId: row.workspaceId,
            recipientShareId: row.recipientShareId,
            senderKind: row.senderKind,
            senderLabel: row.senderLabel,
            title: row.title,
            body: row.body,
            target: row.target,
            createdAtMs: row.createdAtMs,
            readAtMs: readAt(row.noticeId, row.readAtMs),
            ...(row.kind === "automation-wake" && !row.ownerStarted && file.cursor !== null
              ? SKIPPED_AGENT_WAKE
              : {}),
            postedHere:
              row.senderUserId === account.userId && row.originInstallId === deps.installId(),
          });
        }
        for (const { request, createdAtMs } of file.posts) {
          if (pulled.has(request.noticeId) || !shown(request.noticeId)) continue;
          rows.push({
            store: "account",
            noticeId: request.noticeId,
            kind: request.kind,
            workspaceId: request.workspaceId ?? null,
            recipientShareId: request.shareId ?? null,
            senderKind: NOTICE_KINDS[request.kind].senderKind,
            senderLabel: null,
            title: request.title,
            body: request.body,
            target: request.target,
            createdAtMs,
            readAtMs: readAt(request.noticeId, null),
            postedHere: request.originInstallId === deps.installId(),
          });
        }
      }
      return {
        account: account?.key ?? null,
        notices: rows.sort((left, right) => right.createdAtMs - left.createdAtMs),
      };
    });
  }

  // Marks every named notice in one write per list, so marking a whole list
  // read costs one save and one pass.
  async function mark(
    refs: readonly NoticeRef[],
    mark: ComputerNoticeMark,
    account: string | null,
  ): Promise<void> {
    const session = refs.some((ref) => ref.store === "account") ? await deps.session() : null;
    const changed = await locked(async () => {
      const localRefs = new Map(
        refs.filter((ref) => ref.store === "local").map((ref) => [ref.noticeId, ref]),
      );
      let localChanged = false;
      if (localRefs.size > 0) {
        const file = await loadLocal();
        // Once refusal work stops, a batch with a refusal dismissal fails before it changes any row.
        if (
          refusalsStopped &&
          mark === "dismissed" &&
          file.rows.some(
            (row) =>
              localRefs.has(row.noticeId) &&
              row.dismissedAtMs === null &&
              isRefusalNoticeKind(row.kind) &&
              row.workspaceId,
          )
        ) {
          throw new DOMException(
            "dohc is closing. Dismiss this Notice after dohc opens again.",
            "AbortError",
          );
        }
        for (const row of file.rows) {
          const ref = localRefs.get(row.noticeId);
          if (!ref) continue;
          if (row.dismissedAtMs !== null || (mark === "read" && row.readAtMs !== null)) continue;
          if (mark === "dismissed" && isRefusalNoticeKind(row.kind) && row.workspaceId) {
            const shown = ref.refusalCoordinates;
            if (!shown?.length || !deps.dismissRefusal)
              throw new Error("dohc could not dismiss this Notice. Try again.");
            await deps.dismissRefusal(row.workspaceId, row.noticeId, shown);
            row.pendingRefusalDismissals = [
              ...(row.pendingRefusalDismissals ?? []),
              ...withoutCoordinates(shown, row.pendingRefusalDismissals ?? []),
            ];
            row.refusalCoordinates = withoutCoordinates(row.refusalCoordinates ?? [], shown);
            if (row.refusalCoordinates.length === 0) row.dismissedAtMs = nowMs();
            localChanged = true;
            continue;
          }
          if (mark === "read") row.readAtMs = nowMs();
          else row.dismissedAtMs = nowMs();
          localChanged = true;
        }
        if (localChanged) await saveLocal(file);
      }
      // A mark from a list shown for an account that is no longer signed in
      // changes nothing, even where the new account has a notice with the
      // same id.
      let accountChanged = false;
      if (session?.isCurrent() && session.account.key === account) {
        const file = await loadAccount(session.account);
        const rows = new Map(file.rows.map((row) => [row.noticeId, row]));
        const posts = new Map(file.posts.map((post) => [post.request.noticeId, post]));
        const dropped = new Set<(typeof file.posts)[number]>();
        for (const ref of refs) {
          if (ref.store !== "account") continue;
          const row = rows.get(ref.noticeId);
          const post = posts.get(ref.noticeId);
          if (
            (!row && !post) ||
            row?.dismissedAtMs != null ||
            (mark === "read" && row?.readAtMs != null)
          )
            continue;
          if (!queueMark(file, ref.noticeId, mark)) continue;
          accountChanged = true;
          // A dismissed post that has not left never needs to. The mark
          // still goes, in case the post is already on its way.
          if (mark === "dismissed" && post && !post.sent) dropped.add(post);
        }
        if (dropped.size > 0) file.posts = file.posts.filter((waiting) => !dropped.has(waiting));
        if (accountChanged) await saveAccount(session.account, file);
      }
      return { local: localChanged, account: accountChanged };
    });
    if (!changed.local && !changed.account) return;
    deps.onChanged();
    if (changed.account) void sync();
  }

  async function dismissFirst(
    ref: NoticeRef,
    account: string | null,
  ): Promise<"first" | "not-first" | "unanswered"> {
    if (ref.store === "local") {
      // Only this computer holds the notice, so every dismissal of it is
      // this computer's: asking again after a crash answers "first" again.
      const found = await locked(async () => {
        const file = await loadLocal();
        const row = file.rows.find((candidate) => candidate.noticeId === ref.noticeId);
        if (!row) return "missing";
        if (row.dismissedAtMs !== null) return "kept";
        row.dismissedAtMs = nowMs();
        await saveLocal(file);
        return "dismissed";
      });
      if (found === "dismissed") deps.onChanged();
      return found === "missing" ? "not-first" : "first";
    }
    const session = await deps.session();
    if (!session?.isCurrent() || session.account.key !== account) return "unanswered";
    // The notice's own post goes first, or the relay would not hold it yet.
    await sync();
    // The row as it was when the dismissal left. A pull while the answer is on its way may bring a
    // newer row, such as one the phone restored, which the answer must not dismiss again.
    const sentAtSeq = await locked(
      async () =>
        (await loadAccount(session.account)).rows.find(
          (candidate) => candidate.noticeId === ref.noticeId,
        )?.changeSeq ?? null,
    );
    const result = await relayDismissal(session, ref.noticeId);
    if (result === "unanswered") return result;
    await locked(async () => {
      const file = await loadAccount(session.account);
      const row = file.rows.find((candidate) => candidate.noticeId === ref.noticeId);
      if (row && row.changeSeq === sentAtSeq) row.dismissedAtMs ??= nowMs();
      file.marks = file.marks.filter((waiting) => waiting.noticeId !== ref.noticeId);
      await saveAccount(session.account, file);
    });
    deps.onChanged();
    return result;
  }

  async function relayDismissal(session: NoticeSession, noticeId: string, receiptOnly = false) {
    let dismissed: unknown;
    try {
      const response = await relay(session, "/sync/notices/marks", {
        marks: [{ noticeId, mark: "dismissed" }],
        ...(receiptOnly ? { receiptOnly } : {}),
        // The relay names the first to dismiss, and tells this computer
        // "first" again when it asks again.
        installId: deps.installId(),
      });
      dismissed = ((await response.json().catch(() => null)) as { dismissed?: unknown } | null)
        ?.dismissed;
    } catch (error) {
      if (
        noticeId.startsWith(AUTOMATION_WAKE_PREFIX) &&
        error instanceof RelayRefusal &&
        error.reason === "refused"
      ) {
        dismissed = [];
      } else {
        console.warn("[notices] a dismissal for Run now could not be sent", error);
        return "unanswered";
      }
    }
    // An older relay does not say which dismissal was first.
    if (!Array.isArray(dismissed)) return "unanswered";
    return dismissed.includes(noticeId) ? "first" : "not-first";
  }

  // Takes back a notice this computer posted, as a skipped schedule's notice
  // whose skip did not happen after all: an unsent post goes, and a sent
  // one is dismissed. With `mayReturn`, a notice kept on this computer goes
  // without a trace unless the person dismissed it, so it can be posted again.
  async function withdraw(noticeId: string, options?: { mayReturn: boolean }): Promise<void> {
    const session = await deps.session();
    const changed = await locked(async () => {
      let touched = false;
      const local = await loadLocal();
      const row = local.rows.find((candidate) => candidate.noticeId === noticeId);
      if (row && row.dismissedAtMs === null) {
        if (options?.mayReturn) {
          await saveLocal({ ...local, rows: local.rows.filter((other) => other !== row) });
        } else {
          row.dismissedAtMs = nowMs();
          await saveLocal(local);
        }
        touched = true;
      }
      if (session?.isCurrent()) {
        const file = await loadAccount(session.account);
        const post = file.posts.find((waiting) => waiting.request.noticeId === noticeId);
        // An unsent post may already be on its way: it stays, marked, and
        // its dismissal waits for the relay to accept it.
        if (post && !post.sent && !post.withdrawn) {
          post.withdrawn = true;
          touched = true;
        }
        if (
          (post || file.rows.some((candidate) => candidate.noticeId === noticeId)) &&
          queueMark(file, noticeId, "dismissed", true)
        ) {
          touched = true;
        }
        if (touched) await saveAccount(session.account, file);
      }
      return touched;
    });
    if (!changed) return;
    deps.onChanged();
    void sync();
  }

  async function sentFailure(run: {
    workspaceId: string;
    automationId: string;
    claimId: string;
  }): Promise<SentFailure | null> {
    const session = await deps.session();
    if (!session) return null;
    const names = (
      kind: string,
      workspaceId: string | null | undefined,
      target: NoticeTarget | null,
    ) =>
      kind === "automation-failed" &&
      workspaceId === run.workspaceId &&
      target?.automation === run.automationId &&
      target.run === run.claimId;
    return await locked(async () => {
      const file = await loadAccount(session.account);
      // An account that signed out meanwhile names no computer for this one.
      if (!session.isCurrent()) return null;
      const row = file.rows.find(
        (candidate) =>
          candidate.senderUserId === session.account.userId &&
          names(candidate.kind, candidate.workspaceId, candidate.target),
      );
      if (row) return { title: row.title, body: row.body, originInstallId: row.originInstallId };
      // Your own post, not pulled back yet.
      const post = file.posts.find(({ request }) =>
        names(request.kind, request.workspaceId, request.target),
      );
      return post
        ? {
            title: post.request.title,
            body: post.request.body,
            originInstallId: post.request.originInstallId,
          }
        : null;
    });
  }

  async function skipAutomationWake(
    intent: PendingAutomationWake & { claimed: boolean },
  ): Promise<void | "defer"> {
    if (!intent.claimed) {
      // An older desktop may have dropped the origin. The relay still owns
      // the unclaimed notice and can return a verified replacement on sync.
      const session = await deps.session();
      if (!session || session.account.key !== intent.account) return "defer";
      const status = await locked(async () => {
        const file = await loadAccount(session.account);
        if (!session.isCurrent() || file.cursor === null || file.hasMore) return "defer";
        const row = file.rows.find((row) => row.noticeId === intent.noticeId);
        if (!row || row.dismissedAtMs !== null) return "receipt";
        return row.ownerStarted ? "defer" : "shown";
      });
      if (status === "defer") return "defer";
      if (status === "shown") return;
      // The receipt can outlive the notice. Only a lost reply on this
      // computer warrants a local skip. Never take a pending wake here.
      const receipt = await relayDismissal(session, intent.noticeId, true);
      if (receipt === "unanswered" || !session.isCurrent()) return "defer";
      if (receipt === "not-first") return;
    }
    await postNotice({
      ...SKIPPED_AGENT_WAKE,
      workspaceId: intent.workspaceId,
      noticeId: `skipped-${intent.noticeId}`,
      onlyHere: true,
    });
  }

  async function pendingAutomationWakes(): Promise<PendingAutomationWake[]> {
    const session = await deps.session();
    if (!session?.isCurrent()) return [];
    return locked(async () => {
      const file = await loadAccount(session.account);
      if (!session.isCurrent()) return [];
      return file.rows.flatMap((row) => {
        if (
          row.kind !== "automation-wake" ||
          row.ownerStarted !== true ||
          !row.noticeId.startsWith(AUTOMATION_WAKE_PREFIX) ||
          row.originInstallId !== "server" ||
          row.senderKind !== "automation" ||
          row.senderUserId !== session.account.userId ||
          row.workspaceId === null ||
          row.recipientShareId !== null ||
          row.dismissedAtMs !== null ||
          row.removed ||
          !row.wake ||
          file.marks.some((mark) => mark.noticeId === row.noticeId && mark.mark === "dismissed")
        )
          return [];
        const reach = session.reachFor(row.workspaceId);
        return session.isCurrent() && reach?.workspaceId === row.workspaceId
          ? [
              {
                account: session.account.key,
                workspaceId: row.workspaceId,
                noticeId: row.noticeId,
                wake: row.wake,
                ownerStarted: row.ownerStarted,
              },
            ]
          : [];
      });
    });
  }

  return {
    postNotice,
    setShareMoveFailure,
    setAppWaits,
    settleSharedApps,
    list,
    mark,
    sync,
    dismissFirst,
    withdraw,
    refreshRefusals,
    stopWorkspaceRefusals,
    sentFailure,
    pendingAutomationWakes,
    skipAutomationWake,
  };
}

// Folds one page into the stored rows. A page that starts the list over
// replaces every cached row first; the outbox stays. The relay's row is the
// row, its cleared marks included, as when a phone marks it unread or
// restores it; only a row older than the one held, by its change sequence,
// changes nothing. Marks still waiting here show over the row in the list
// until they send. A row the relay removed to make room is dropped. A pulled
// row settles the sent post with its id.
function merge(file: AccountFile, page: z.infer<typeof RelayPage>): boolean {
  let changed = false;
  if (page.replace && file.rows.length > 0) {
    file.rows = [];
    changed = true;
  }
  for (const notice of page.notices) {
    const parsed = RelayRow.safeParse(notice);
    if (!parsed.success) {
      console.warn("[notices] skipped a notice the relay sent in an unknown shape");
      continue;
    }
    const row = parsed.data;
    file.posts = file.posts.filter(
      (post) => !(post.sent && post.request.noticeId === row.noticeId),
    );
    const index = file.rows.findIndex((existing) => existing.noticeId === row.noticeId);
    const existing = file.rows[index];
    if (row.removed) {
      if (existing) file.rows.splice(index, 1);
      changed = true;
      continue;
    }
    if (existing && row.changeSeq < existing.changeSeq) continue;
    if (existing) file.rows[index] = row;
    else file.rows.push(row);
    changed = true;
  }
  return changed;
}

// This computer's own rows keep the relay's retention: dismissed rows go 30
// days after dismissal, read rows 90 days after reading, unread rows 180 days
// after arriving.
function localRowLive(nowMs: number) {
  return (row: LocalRow) =>
    row.dismissedAtMs !== null
      ? row.dismissedAtMs + NOTICE_DISMISSED_RETENTION_MS > nowMs
      : row.readAtMs !== null
        ? row.readAtMs + NOTICE_READ_RETENTION_MS > nowMs
        : row.createdAtMs + NOTICE_UNREAD_RETENTION_MS > nowMs;
}

// The rows `live` keeps, within the row limit. Past the limit, read and
// dismissed rows go first, oldest first, then the oldest unread; a waiting
// automation wake stays. Returns `rows` itself when nothing goes.
function retained<
  Row extends {
    kind?: string;
    createdAtMs: number;
    readAtMs: number | null;
    dismissedAtMs: number | null;
  },
>(rows: Row[], limit: number, isLive: (row: Row) => boolean): Row[] {
  const parked = (row: Row) => row.kind === "automation-wake" && row.dismissedAtMs === null;
  const live = rows.filter(isLive);
  if (live.length === rows.length && rows.length <= limit) return rows;
  if (live.length <= limit) return live;
  const removed = new Set(
    live
      .filter((row) => !parked(row))
      .sort(
        (left, right) =>
          Number(left.readAtMs === null) - Number(right.readAtMs === null) ||
          left.createdAtMs - right.createdAtMs,
      )
      .slice(0, live.length - limit),
  );
  return live.filter((row) => !removed.has(row));
}
