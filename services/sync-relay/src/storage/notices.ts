import { visibleSharePath } from "@dohc/security-contract/share-selector";
import { shareAccessLabel, shareSubjectFallback } from "@dohc/security-contract/share-labels";
import {
  automationFailureBodyForPermission,
  isSwitchedOffBody,
} from "@dohc/automation-executor/automation-failed-notice";
import { createHash } from "node:crypto";
import {
  AUTOMATION_WAKE_PREFIX,
  SKIPPED_AGENT_WAKE,
  agentRunResult,
  isAutomationWake,
  type AgentRunResult,
  type AutomationWake,
  NOTICE_DISMISSED_RETENTION_MS,
  NOTICE_FROM_PREFIX,
  NOTICE_ID_MAX_CHARS,
  NOTICE_KINDS,
  NOTICE_LIST_ROW_LIMIT,
  NOTICE_READ_RETENTION_MS,
  NOTICE_BODY_MAX_CHARS,
  NOTICE_TITLE_MAX_CHARS,
  NOTICE_SENDER_LABEL_MAX_CHARS,
  NOTICE_UNREAD_RETENTION_MS,
  type NoticeKind,
  type PostableNoticeKind,
  type NoticeMark,
  type NoticeReach,
  type NoticeScope,
  type NoticeTarget,
  type RelayNotice,
  type RelayNoticePage,
} from "@dohc/workspace-contracts/relay";
import { cutText } from "@dohc/workspace-contracts/names";
import { validateUserWritePath } from "@dohc/workspace-core";
import { hiddenFile } from "../accountFeed";
import { badRequest, relayError, RelayError } from "../errors";
import { notifyNoticeChange } from "../relayWriteChanges";
import { authorizeShareGrantAction } from "../shareAuthorization";
import { showsGranterEmail } from "../shareSummaries";
import {
  fileSideOf,
  parseStoredAnyShareSelectorJson,
  type ShareSelector,
  pathLevel,
} from "../shareFilter";
import { threadShownOnPhone } from "./accountFeed";
import {
  chatNoticeReached,
  type ChatMessageAccess,
  type PushMessage,
} from "../chatMessageInterest";
import { accountName } from "./accountNames";
import { recordNoticePushDeliveries } from "./pushDeliveries";
import type { StorageContext } from "./context";
import { notRefusedSql } from "./currentFiles";
import { currentShareGrantSql, readCurrentShareGrant } from "./currentShareGrant";
import type { SyncRelayShareRow } from "./types";
import {
  NOTICE_REMOVED_RETENTION_MS,
  NOTICE_REMOVED_ROW_LIMIT,
  NOTICE_ROWS_PER_SENDER,
  NOTICE_SWEEP_BATCH,
} from "./limits";

export interface PostNoticeInput {
  // As the sender posted it. A notice for someone else is stored under
  // `noticeIdFrom(senderUserId, noticeId)`.
  noticeId: string;
  recipientUserId: string;
  reach: NoticeReach;
  kind: PostableNoticeKind;
  title: string;
  body: string;
  target: NoticeTarget;
  runResult?: AgentRunResult;
  originInstallId: string;
  // Derived from the authenticated caller, never from the request body.
  senderUserId: string;
  senderLabel: string;
  nowMs: number;
  /**
   * The canvas share whose list operations read all of this notice, or null.
   * Only the server's own automations set it, in process; no request carries
   * it. Asked inside the transaction, for a recipient who reads no target path.
   */
  listShare?(): string | null;
}

// Where a pull stands: every change up to `seq` served. While a pull takes
// the whole list, `snapshotHead` is the list's head when it began.
export interface NoticeCursor {
  seq: number;
  snapshotHead: number | null;
}

export interface ReadNoticeChangesInput {
  recipientUserId: string;
  // Null asks for the whole list.
  cursor: NoticeCursor | null;
  limit: number;
  nowMs: number;
  // Absent reads the whole list.
  scope?: NoticeScope;
}

// "<seq>" or, while taking the whole list, "<seq>.<snapshotHead>". Anything
// else is not a cursor this relay issued.
export function parseNoticeCursor(value: string): NoticeCursor | null {
  const match = /^(0|[1-9][0-9]{0,15})(?:\.(0|[1-9][0-9]{0,15}))?$/u.exec(value);
  if (!match) return null;
  const seq = Number(match[1]);
  const snapshotHead = match[2] === undefined ? null : Number(match[2]);
  if (!Number.isSafeInteger(seq) || (snapshotHead !== null && !Number.isSafeInteger(snapshotHead)))
    return null;
  return { seq, snapshotHead };
}

function formatNoticeCursor(cursor: NoticeCursor): string {
  return cursor.snapshotHead === null ? String(cursor.seq) : `${cursor.seq}.${cursor.snapshotHead}`;
}

export interface MarkNoticesInput {
  recipientUserId: string;
  // A mark with a key this recipient's notice row already took changes nothing.
  marks: readonly { noticeId: string; mark: NoticeMark; withdraw?: true; key?: string }[];
  // The computer that dismisses. A first dismissal names it, and it hears
  // "first" again when it asks again.
  installId?: string;
  receiptOnly?: boolean;
  nowMs: number;
}

// Where a notice sits in its recipient's list: the workspace they may see,
// or the share they read it through.
type Placement =
  | { workspaceId: string; recipientShareId: null }
  | { workspaceId: null; recipientShareId: string };
// `list` is a person who reads the notice through a canvas share's list
// operations and not by path, so it names no path or record to them.
type SharedPlacement = Placement & { list?: true };

const NOTICE_COLUMNS = `notice_id, change_seq, workspace_id, recipient_share_id, kind,
  sender_kind, sender_user_id, sender_label, title, body, target_json,
  origin_install_id, created_at_ms, read_at_ms, dismissed_at_ms, expires_at_ms, removed_at_ms`;
const MARKED = "(read_at_ms IS NOT NULL OR dismissed_at_ms IS NOT NULL)";
const UNREAD = "read_at_ms IS NULL AND dismissed_at_ms IS NULL";

// The sender is percent-encoded, so it holds no colon and the id after the
// second colon is exactly what the sender posted.
export function noticeIdFrom(senderUserId: string, noticeId: string): string {
  return `${NOTICE_FROM_PREFIX}${encodeURIComponent(senderUserId)}:${noticeId}`;
}

/**
 * Adds a notice to its recipient's list. A notice for someone else needs a
 * "readers" kind, a sender who owns the workspace or holds a named grant, and
 * a target path both people can read, or list operations that read all of a
 * server automation's notice; anything else is `notice_refused`, whatever the
 * reason. A notice id the list already holds, even as a
 * tombstone, changes nothing. When the list is full and only other senders'
 * unread rows could make room, the post gets `notice_list_full` and removes
 * nothing.
 */
export function postNotice(storage: StorageContext, input: PostNoticeInput): void {
  if (input.noticeId.startsWith(AUTOMATION_WAKE_PREFIX))
    throw badRequest("noticeId is reserved for agent wakes");
  const self = input.recipientUserId === input.senderUserId;
  const noticeId = self ? input.noticeId : noticeIdFrom(input.senderUserId, input.noticeId);
  if ([...noticeId].length > NOTICE_ID_MAX_CHARS)
    throw badRequest("noticeId is too long for this sender");
  storage.tx(() => {
    if (input.kind === "schedule-skipped") {
      const skipped = skippedScheduleNotice(noticeId, input.nowMs);
      if (skipped === null) throw badRequest("noticeId is not a skipped schedule's notice");
      if (reclaimedFor(storage, input.recipientUserId, skipped) !== null)
        throw relayError("notice_refused");
    }
    const { list, ...placement }: SharedPlacement = self
      ? ownPlacement(storage, input)
      : sharedPlacement(storage, input);
    const existing = storage.db
      .prepare("SELECT 1 FROM sync_relay_notices WHERE recipient_user_id = ? AND notice_id = ?")
      .get(input.recipientUserId, noticeId);
    if (existing) return;

    sweepExpiredNotices(storage, input.recipientUserId, input.nowMs);
    makeRoom(storage, input.recipientUserId, self ? null : input.senderUserId, input.nowMs);
    let body = input.body;
    if (input.kind === "automation-failed" && isSwitchedOffBody(body)) {
      const workspaceId =
        placement.workspaceId ?? storage.getShare(placement.recipientShareId)?.workspaceId;
      const isOwner =
        workspaceId !== undefined &&
        storage.workspaces.isOwnedBy(workspaceId, input.recipientUserId);
      const canEdit =
        workspaceId !== undefined &&
        (isOwner ||
          (input.target.path !== undefined &&
            shareReach(storage, input.recipientUserId, true).admitting(
              workspaceId,
              input.target.path,
            ) !== null));
      body = automationFailureBodyForPermission(body, canEdit, isOwner);
    }
    const { path: _path, record: _record, ...unplaced } = input.target;
    const target = list ? unplaced : input.target;
    insertNotice(storage, { ...input, target, body, noticeId, placement });
    if (self && input.kind === "agent-run" && input.runResult)
      storage.db
        .prepare(
          "INSERT INTO sync_relay_notice_run_results (recipient_user_id, notice_id, outcome, asked_by) VALUES (?, ?, ?, ?)",
        )
        .run(
          input.recipientUserId,
          noticeId,
          input.runResult.outcome,
          input.runResult.askedBy ?? null,
        );
    const { thread, message } = input.target;
    if (
      self &&
      input.kind === "agent-run" &&
      placement.workspaceId !== null &&
      thread !== undefined &&
      message !== undefined
    )
      recordNoticePushDeliveries(storage, {
        userId: input.recipientUserId,
        workspaceId: placement.workspaceId,
        threadId: thread,
        messageId: message,
        noticeId,
        nowMs: input.nowMs,
      });
  });
}

export interface PostAutomationWakeInput {
  workspaceId: string;
  ownerUserId: string;
  effectId: string;
  claimId: string;
  keySeed: string;
  startedAtMs: number;
  wake: AutomationWake;
  senderLabel: string;
  nowMs: number;
}

// A saved server run can send its wake for 30 days after it began.
export const AUTOMATION_WAKE_RETRY_MS = 30 * 24 * 60 * 60 * 1000;
export interface PostedAutomationWake {
  noticeId: string;
  superseded: Array<{ noticeId: string; claimId: string; keySeed: string }>;
  supersededBy: string | null;
}

/** Called in process by the server executor after its personal-step reach check. */
export function postAutomationWake(
  storage: StorageContext,
  input: PostAutomationWakeInput,
): PostedAutomationWake {
  if (!isAutomationWake(input.wake)) throw badRequest("invalid automation wake");
  const noticeId =
    AUTOMATION_WAKE_PREFIX +
    createHash("sha256")
      .update(JSON.stringify([input.workspaceId, input.effectId]))
      .digest("hex");
  return storage.tx(() => {
    if (!storage.workspaces.isOwnedBy(input.workspaceId, input.ownerUserId))
      throw relayError("notice_refused");
    if (
      !Number.isSafeInteger(input.startedAtMs) ||
      input.startedAtMs > input.nowMs ||
      input.nowMs - input.startedAtMs > AUTOMATION_WAKE_RETRY_MS
    ) {
      throw badRequest("This server run is too old to send an agent wake. Start a new run.");
    }
    const result = (): PostedAutomationWake => ({
      noticeId,
      supersededBy:
        (storage.db
          .prepare(
            "SELECT superseded_by FROM sync_relay_automation_wake_receipts WHERE recipient_user_id = ? AND notice_id = ?",
          )
          .get(input.ownerUserId, noticeId)?.superseded_by as string | null | undefined) ?? null,
      superseded: storage.db
        .prepare(
          "SELECT notice_id, claim_id, key_seed FROM sync_relay_automation_wake_receipts WHERE recipient_user_id = ? AND superseded_by = ?",
        )
        .all(input.ownerUserId, noticeId)
        .map((row) => ({
          noticeId: String(row.notice_id),
          claimId: String(row.claim_id),
          keySeed: String(row.key_seed),
        })),
    });
    if (
      storage.db
        .prepare(
          "SELECT 1 FROM sync_relay_automation_wake_receipts WHERE recipient_user_id = ? AND notice_id = ?",
        )
        .get(input.ownerUserId, noticeId)
    )
      return result();
    if (
      storage.db
        .prepare("SELECT 1 FROM sync_relay_notices WHERE recipient_user_id = ? AND notice_id = ?")
        .get(input.ownerUserId, noticeId)
    )
      return result();
    const nextSeq = changeSequence(storage, input.ownerUserId);
    const older = storage.db
      .prepare(
        `SELECT n.notice_id, w.claim_id, w.key_seed FROM sync_relay_notices n JOIN sync_relay_automation_wakes w
       USING (recipient_user_id, notice_id) WHERE n.recipient_user_id = ? AND n.workspace_id = ?
       AND n.dismissed_at_ms IS NULL AND n.removed_at_ms IS NULL AND json_extract(w.payload_json, '$.automationId') = ?
       AND json_extract(w.payload_json, '$.origin') = 'owner'
       AND json_extract(w.payload_json, '$.body') = ?`,
      )
      .all(input.ownerUserId, input.workspaceId, input.wake.automationId, input.wake.body);
    const supersede = storage.db.prepare(
      `INSERT INTO sync_relay_automation_wake_receipts
       (recipient_user_id, notice_id, workspace_id, claim_id, key_seed, superseded_by, dismissed_at_ms, winner_install_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    const remove = storage.db.prepare(
      `UPDATE sync_relay_notices SET removed_at_ms = ?, body = '', target_json = NULL, expires_at_ms = ?, change_seq = ?
       WHERE recipient_user_id = ? AND notice_id = ?`,
    );
    const removeWake = storage.db.prepare(
      "DELETE FROM sync_relay_automation_wakes WHERE recipient_user_id = ? AND notice_id = ?",
    );
    for (const row of older) {
      supersede.run(
        input.ownerUserId,
        row.notice_id,
        input.workspaceId,
        row.claim_id,
        row.key_seed,
        noticeId,
        input.nowMs,
      );
      remove.run(
        input.nowMs,
        input.nowMs + NOTICE_REMOVED_RETENTION_MS,
        nextSeq(),
        input.ownerUserId,
        row.notice_id,
      );
      removeWake.run(input.ownerUserId, row.notice_id);
    }
    sweepExpiredNotices(storage, input.ownerUserId, input.nowMs);
    makeRoom(storage, input.ownerUserId, null, input.nowMs);
    insertNotice(storage, {
      recipientUserId: input.ownerUserId,
      noticeId,
      placement: { workspaceId: input.workspaceId, recipientShareId: null },
      kind: "automation-wake",
      senderUserId: input.ownerUserId,
      senderLabel: input.senderLabel,
      title: "Your agent has work waiting",
      body: "Open dohc on a computer with your agent set up to run this step.",
      target: { automation: input.wake.automationId },
      originInstallId: "server",
      nowMs: input.nowMs,
    });
    const payload = JSON.stringify({ ...input.wake, origin: "owner" });
    storage.db
      .prepare(
        "INSERT INTO sync_relay_automation_wakes (recipient_user_id, notice_id, payload_json, claim_id, key_seed) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.ownerUserId, noticeId, payload, input.claimId, input.keySeed);
    return result();
  });
}

export interface NoticeShareReceivedInput {
  grantId: string;
  // The granter's name, derived by the relay.
  senderLabel: string;
  senderEmail: string | null;
  nowMs: number;
}

// What a waiting share notice needs now: the notice, if the grant is a
// current named grant the recipient reads and its title can name what was
// shared; nothing yet, if the grant is still addressed to an email or names
// a channel the owner's log does not hold yet; or settling, if the grant
// ended.
type ShareNoticeState =
  | {
      state: "deliver";
      share: SyncRelayShareRow;
      recipientUserId: string;
      access: string;
      title: (senderLabel: string) => string;
    }
  | { state: "wait" }
  | { state: "ended" };

function shareNoticeState(storage: StorageContext, grantId: string): ShareNoticeState {
  const current = readCurrentShareGrant(storage, { grantId });
  if (!current || current.grant.parentGrantId !== null) return { state: "ended" };
  if (current.grant.principalKind !== "user") return { state: "wait" };
  const { share, grant } = current;
  const recipientUserId = grant.principalUserId!;
  const readable = authorizeShareGrantAction({
    storage,
    grantId,
    action: "read",
    principal: { kind: "user", userId: recipientUserId },
  }).ok;
  const title = readable ? shareReceivedTitle(storage, share) : null;
  return title === null
    ? { state: "wait" }
    : { state: "deliver", share, recipientUserId, access: grant.access, title };
}

/**
 * The share notices `recipientUserId` can receive now, with each granter
 * and whether the recipient sees the granter's email. Only these need the
 * granter's name. Waiting rows whose grant ended are settled here; the rest
 * stay for a later pull. A grant writes its waiting row in the transaction
 * that makes it, and revoking it removes the row.
 */
export function pendingShareNotices(
  storage: StorageContext,
  recipientUserId: string,
): { grantId: string; granterUserId: string; showsGranterEmail: boolean }[] {
  const waiting = () =>
    storage.db
      .prepare(
        `SELECT d.grant_id FROM sync_relay_share_notice_deliveries AS d
     JOIN sync_relay_share_grants AS g ON g.grant_id = d.grant_id
     WHERE g.principal_kind = 'user' AND g.principal_user_id = ?
     ORDER BY d.created_at_ms, d.grant_id`,
      )
      .all(recipientUserId)
      .map((row) => String(row.grant_id));
  const states = () =>
    waiting().map((grantId) => ({ grantId, ...shareNoticeState(storage, grantId) }));
  const now = storage.readTx(states);
  const ended = now.some((row) => row.state === "ended");
  return (
    ended
      ? storage.tx(() => {
          const again = states();
          const settle = storage.db.prepare(
            "DELETE FROM sync_relay_share_notice_deliveries WHERE grant_id = ?",
          );
          for (const row of again) if (row.state === "ended") settle.run(row.grantId);
          return again;
        })
      : now
  ).flatMap((row) =>
    row.state === "deliver"
      ? [
          {
            grantId: row.grantId,
            granterUserId: row.share.granterUserId,
            showsGranterEmail: showsGranterEmail(row.share.selectorJson),
          },
        ]
      : [],
  );
}

/**
 * Delivers one waiting share notice: one notice per grant, from the granter,
 * placed through the share. Each attempt rechecks the grant. A grant that
 * ended, or a list with no room, settles the delivery without a notice. A
 * grant still addressed to an email, or a channel the owner's log does not
 * name yet, leaves it waiting for a later attempt.
 */
export function noticeShareReceived(
  storage: StorageContext,
  input: NoticeShareReceivedInput,
): void {
  const settle = () =>
    storage.db
      .prepare("DELETE FROM sync_relay_share_notice_deliveries WHERE grant_id = ?")
      .run(input.grantId);
  try {
    storage.tx(() => {
      const waiting = storage.db
        .prepare("SELECT 1 FROM sync_relay_share_notice_deliveries WHERE grant_id = ?")
        .get(input.grantId);
      if (!waiting) return;
      const found = shareNoticeState(storage, input.grantId);
      if (found.state === "ended") return void settle();
      if (found.state === "wait") return;
      const { share, recipientUserId } = found;
      const senderLabel = shareNoticeSender(input.senderLabel, input.senderEmail);
      const title = found.title(senderLabel);
      const noticeId = noticeIdFrom(share.granterUserId, `share-received:${input.grantId}`);
      const existing = storage.db
        .prepare("SELECT 1 FROM sync_relay_notices WHERE recipient_user_id = ? AND notice_id = ?")
        .get(recipientUserId, noticeId);
      settle();
      if (existing) return;
      sweepExpiredNotices(storage, recipientUserId, input.nowMs);
      makeRoom(storage, recipientUserId, share.granterUserId, input.nowMs);
      insertNotice(storage, {
        recipientUserId,
        noticeId,
        placement: { workspaceId: null, recipientShareId: share.shareId },
        kind: "share-received",
        senderUserId: share.granterUserId,
        senderLabel,
        title,
        body: `${shareAccessLabel(found.access)} access · From ${input.senderLabel}`,
        target: { share: share.shareId },
        originInstallId: "relay",
        nowMs: input.nowMs,
      });
    });
  } catch (error) {
    if (!(error instanceof RelayError) || error.code !== "notice_list_full") throw error;
    storage.tx(settle);
  }
}

export interface NoticePersonalAgentSignedInInput {
  ownerUserId: string;
  /** A workspace the account owns, where the notice sits. */
  workspaceId: string;
  connectionId: string;
  /** The agent that signed in, whose page Open shows. */
  agentId: string;
  agentName: string;
  nowMs: number;
}

const SIGNED_IN_TITLE_SUFFIX = " signed in as your agent";

/**
 * Tells the owner that an agent signed in as theirs. The redemption that
 * makes the connection writes it in its own transaction, once per
 * connection, so each sign-in again writes a new notice. A list with no room
 * leaves the notice out, and the sign-in still completes.
 */
export function noticePersonalAgentSignedIn(
  storage: StorageContext,
  input: NoticePersonalAgentSignedInInput,
): void {
  const noticeId = `personal-agent-signed-in:${input.connectionId}`;
  if (
    storage.db
      .prepare("SELECT 1 FROM sync_relay_notices WHERE recipient_user_id = ? AND notice_id = ?")
      .get(input.ownerUserId, noticeId)
  )
    return;
  sweepExpiredNotices(storage, input.ownerUserId, input.nowMs);
  try {
    makeRoom(storage, input.ownerUserId, null, input.nowMs);
  } catch (error) {
    if (error instanceof RelayError && error.code === "notice_list_full") return;
    throw error;
  }
  const room = NOTICE_TITLE_MAX_CHARS - [...SIGNED_IN_TITLE_SUFFIX].length;
  insertNotice(storage, {
    recipientUserId: input.ownerUserId,
    noticeId,
    placement: { workspaceId: input.workspaceId, recipientShareId: null },
    kind: "personal-agent-signed-in",
    senderUserId: input.ownerUserId,
    senderLabel: cutText(input.agentName, NOTICE_SENDER_LABEL_MAX_CHARS),
    title: `${cutText(input.agentName, room)}${SIGNED_IN_TITLE_SUFFIX}`,
    body: "",
    target: { settings: "agents", agent: input.agentId },
    originInstallId: "relay",
    nowMs: input.nowMs,
  });
}

export interface NoticeChatMessageInput {
  message: PushMessage;
  recipientUserId: string;
  reason: "mention" | "reply";
  access: ChatMessageAccess;
  nowMs: number;
}

// Characters a notice body cannot hold.
const CHAT_NOTICE_BODY_REMOVALS = /[\u0000-\u0008\u000b-\u001f\u007f]/gu;

/**
 * Tells a person someone mentioned them or replied in a thread they wrote
 * in: "Sam mentioned you in #events". Only a person's message writes one;
 * the author is named by their account's display name. The owner's row
 * sits in the workspace; anyone else's sits on the share they read the
 * message through. Runs inside the message append transaction, so a full
 * list skips the row without touching the append.
 */
export function noticeChatMessage(storage: StorageContext, input: NoticeChatMessageInput): void {
  const { message, recipientUserId, access, nowMs } = input;
  const authorUserId = message.authorUserId;
  if (message.authorKind !== "human" || authorUserId === null) return;
  const noticeId = noticeIdFrom(authorUserId, `chat-message:${message.relaySeq}`);
  if (
    storage.db
      .prepare("SELECT 1 FROM sync_relay_notices WHERE recipient_user_id = ? AND notice_id = ?")
      .get(recipientUserId, noticeId)
  )
    return;
  const senderLabel = cutText(
    accountName(storage, authorUserId) ?? "Someone",
    NOTICE_SENDER_LABEL_MAX_CHARS,
  );
  const lead = `${senderLabel} ${input.reason === "mention" ? "mentioned you in" : "replied in"} `;
  const place = access.channel ? `#${access.place}` : access.place;
  // A recipient reading through a share sees the body that share serves.
  const text = access.body ?? message.body;
  const body = text.isWellFormed() ? text.replace(CHAT_NOTICE_BODY_REMOVALS, " ").trim() : "";
  storage.db.exec("SAVEPOINT chat_message_notice");
  try {
    sweepExpiredNotices(storage, recipientUserId, nowMs);
    makeRoom(storage, recipientUserId, authorUserId, nowMs);
    insertNotice(storage, {
      recipientUserId,
      noticeId,
      placement:
        access.shareId === null
          ? { workspaceId: message.workspaceId, recipientShareId: null }
          : { workspaceId: null, recipientShareId: access.shareId },
      kind: "chat-message",
      senderUserId: authorUserId,
      senderLabel,
      title: `${lead}${cutText(place, NOTICE_TITLE_MAX_CHARS - [...lead].length)}`,
      body: cutText(body, NOTICE_BODY_MAX_CHARS),
      target:
        access.shareId === null
          ? { thread: message.threadId, message: message.messageId }
          : { share: access.shareId, thread: message.threadId, message: message.messageId },
      originInstallId: "relay",
      nowMs,
    });
    storage.db.exec("RELEASE chat_message_notice");
  } catch (error) {
    storage.db.exec("ROLLBACK TO chat_message_notice");
    storage.db.exec("RELEASE chat_message_notice");
    if (!(error instanceof RelayError) || error.code !== "notice_list_full") throw error;
  }
}

function shareNoticeSender(full: string, email: string | null): string {
  const name =
    email && full.endsWith(` (${email})`)
      ? full.slice(0, -email.length - 3)
      : full === email
        ? ""
        : full;
  if (email && [...email].length <= NOTICE_SENDER_LABEL_MAX_CHARS) {
    const room = NOTICE_SENDER_LABEL_MAX_CHARS - [...email].length - 3;
    return name && room > 1 ? `${cutText(name, room)} (${email})` : email;
  }
  return cutText(
    name && name !== "the owner" ? name : (email ?? "Someone"),
    NOTICE_SENDER_LABEL_MAX_CHARS,
  );
}

// "Ana shared Trip with you", naming what the share holds and shortening the
// name to fit. A direct message arrives as a message request. Null while
// the share names a channel the owner's log does not hold yet.
function shareReceivedTitle(
  storage: StorageContext,
  share: SyncRelayShareRow,
): ((senderLabel: string) => string) | null {
  const selector = parseStoredAnyShareSelectorJson(share.selectorJson);
  if (!selector) return null;
  // A workspace share reaches no one since membership was removed.
  if ("kind" in selector && selector.kind === "workspace") return null;
  if (!("paths" in selector)) {
    const kind = storage.findChannelCreateKind(share.workspaceId, selector.channelWireId);
    if (kind === "dm") return (senderLabel) => `${senderLabel} sent you a message request`;
    if (kind !== "channel") return null;
  }
  const what =
    storage.getShareLabels(share.shareId, "member").subjectName ?? shareSubjectFallback(selector);
  return (senderLabel) => {
    const room = NOTICE_TITLE_MAX_CHARS - [...`${senderLabel} shared  with you`].length;
    return `${senderLabel} shared ${cutText(what, room)} with you`;
  };
}

interface NoticeRowInput {
  recipientUserId: string;
  noticeId: string;
  placement: Placement;
  kind: NoticeKind;
  senderUserId: string;
  senderLabel: string;
  title: string;
  body: string;
  target: NoticeTarget;
  originInstallId: string;
  nowMs: number;
}

// Adds a row to a list that has room for it.
function insertNotice(storage: StorageContext, row: NoticeRowInput): void {
  storage.db
    .prepare(
      `INSERT INTO sync_relay_notices (
       recipient_user_id, notice_id, change_seq, workspace_id, recipient_share_id,
       kind, sender_kind, sender_user_id, sender_label, title, body, target_json,
       origin_install_id, created_at_ms, read_at_ms, dismissed_at_ms, expires_at_ms, removed_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL)`,
    )
    .run(
      row.recipientUserId,
      row.noticeId,
      nextChangeSeq(storage, row.recipientUserId),
      row.placement.workspaceId,
      row.placement.recipientShareId,
      row.kind,
      NOTICE_KINDS[row.kind].senderKind,
      row.senderUserId,
      row.senderLabel,
      row.title,
      row.body,
      JSON.stringify(row.target),
      row.originInstallId,
      row.nowMs,
      row.kind === "automation-wake"
        ? Number.MAX_SAFE_INTEGER
        : row.nowMs + NOTICE_UNREAD_RETENTION_MS,
    );
  // A row placed through a share was checked against the grants of this
  // moment, which a stored digest may not describe, so the next pull checks
  // access again.
  if (row.placement.recipientShareId !== null) {
    storage.db
      .prepare("UPDATE sync_relay_notice_lists SET reach_token = NULL WHERE recipient_user_id = ?")
      .run(row.recipientUserId);
  }
}

/**
 * The recipient's rows that changed after the cursor, oldest change first.
 * First, if anything that decides the recipient's access changed since the
 * last check, a row whose recipient lost access to its target moves to
 * another share that still admits it, or loses its target; either is a new
 * change. A row removed to make room arrives as a tombstone.
 *
 * A cursor below a deleted row's last change missed that change, and a
 * cursor past the head comes from another relay history. Each gets the
 * whole list with `replace` set, paged under a cursor that remembers the
 * head the pull began at. That pull starts over only if a row changed after
 * it began is deleted.
 *
 * The phone's scope also starts the list over when a row read through a
 * share loses its target after the cursor, or after a whole pull began. The
 * phone may hold that row's words, and its scope can't send the row as
 * removed: a posted row's ID is the sender's text and can name a file the
 * phone never saw. The whole list leaves the row out, so the phone stops
 * showing it. The restarted pull begins at the head and ends with a cursor at
 * the head, so a row starts the list over again only after another change,
 * such as a mark.
 */
export function readNoticeChanges(
  storage: StorageContext,
  input: ReadNoticeChangesInput,
): RelayNoticePage {
  settleLostWakeOwnership(storage, input.recipientUserId, input.nowMs);
  settleLostReach(storage, input.recipientUserId, input.nowMs);
  return storage.readTx(() => {
    const list = storage.db
      .prepare(
        "SELECT change_seq, floor_seq FROM sync_relay_notice_lists WHERE recipient_user_id = ?",
      )
      .get(input.recipientUserId);
    const head = Number(list?.change_seq ?? 0);
    const floor = Number(list?.floor_seq ?? 0);
    const cursor = input.cursor;
    // Rows past retention that no post has swept yet count as deleted.
    const deleted = Math.max(
      floor,
      Number(
        storage.db
          .prepare(
            `SELECT COALESCE(MAX(change_seq), 0) AS seq FROM sync_relay_notices
       WHERE recipient_user_id = ? AND expires_at_ms <= ?`,
          )
          .get(input.recipientUserId, input.nowMs)?.seq ?? 0,
      ),
    );
    // Only settlement leaves a live row read through a share without a target.
    const lostAfter = (seq: number) =>
      input.scope === "phone" &&
      Number(
        storage.db
          .prepare(
            `SELECT EXISTS (SELECT 1 FROM sync_relay_notices
           WHERE recipient_user_id = ? AND change_seq > ? AND recipient_share_id IS NOT NULL
             AND target_json IS NULL AND removed_at_ms IS NULL AND expires_at_ms > ?) AS lost`,
          )
          .get(input.recipientUserId, seq, input.nowMs)?.lost,
      ) === 1;
    let replace: boolean;
    if (cursor === null) {
      replace = true;
    } else if (cursor.snapshotHead !== null) {
      replace =
        cursor.snapshotHead > head ||
        cursor.seq > head ||
        deleted > cursor.snapshotHead ||
        lostAfter(cursor.snapshotHead);
    } else {
      replace = cursor.seq > head || cursor.seq < deleted || lostAfter(cursor.seq);
    }
    const since = replace ? 0 : cursor!.seq;
    const snapshotHead = replace ? head : cursor!.snapshotHead;
    // A pull taking the whole list skips tombstones from before it began:
    // the computer already dropped every row.
    const rows = storage.db
      .prepare(
        `SELECT ${NOTICE_COLUMNS} FROM sync_relay_notices
       WHERE recipient_user_id = ? AND change_seq > ? AND expires_at_ms > ?
         AND (removed_at_ms IS NULL OR change_seq > ?)
       ORDER BY change_seq LIMIT ?`,
      )
      .all(input.recipientUserId, since, input.nowMs, snapshotHead ?? 0, input.limit + 1);
    const hasMore = rows.length > input.limit;
    const scanned = withRunResults(
      storage,
      input.recipientUserId,
      rows.slice(0, input.limit).map(rowToNotice),
    );
    const notices =
      input.scope === "phone"
        ? phoneNotices(storage, input.recipientUserId, scanned)
        : withWakes(storage, input.recipientUserId, scanned);
    // Every change after the last row read is expired or replaced by a later
    // change, so a finished pull can move its cursor to the head. The phone's
    // scope moves past the rows it left out.
    const nextCursor = hasMore
      ? formatNoticeCursor({ seq: scanned.at(-1)!.changeSeq, snapshotHead })
      : formatNoticeCursor({ seq: head, snapshotHead: null });
    return {
      notices,
      nextCursor,
      hasMore,
      replace,
      personalAgentsRevision: storage.personalRosterRevision(input.recipientUserId),
    };
  });
}

// A row that lost its target, or was removed, says nothing more of its run.
function withRunResults(
  storage: StorageContext,
  recipientUserId: string,
  notices: RelayNotice[],
): RelayNotice[] {
  const read = storage.db.prepare(
    "SELECT outcome, asked_by FROM sync_relay_notice_run_results WHERE recipient_user_id = ? AND notice_id = ?",
  );
  for (const notice of notices) {
    if (notice.kind !== "agent-run" || notice.removed || notice.target === null) continue;
    const row = read.get(recipientUserId, notice.noticeId);
    const result =
      row && agentRunResult({ outcome: row.outcome, askedBy: row.asked_by ?? undefined });
    if (result) notice.runResult = result;
  }
  return notices;
}

/**
 * Whether the account's list holds the notice that ends this run, dismissed and removed ones included. The ID is the one
 * the run's computer posts, whichever of the account's computers that is.
 */
export function agentRunEnded(
  storage: StorageContext,
  input: { accountId: string; workspaceId: string; runId: string },
): boolean {
  return (
    storage.db
      .prepare("SELECT 1 FROM sync_relay_notices WHERE recipient_user_id = ? AND notice_id = ?")
      .get(input.accountId, `agent-run:${input.workspaceId}:${input.runId}`) !== undefined
  );
}

// The whole list gives the owner's computers each automation wake's payload.
function withWakes(
  storage: StorageContext,
  recipientUserId: string,
  notices: RelayNotice[],
): RelayNotice[] {
  const readWake = storage.db.prepare(
    "SELECT payload_json FROM sync_relay_automation_wakes WHERE recipient_user_id = ? AND notice_id = ?",
  );
  for (const notice of notices) {
    if (
      notice.kind === "automation-wake" &&
      !notice.removed &&
      notice.workspaceId !== null &&
      storage.workspaces.isOwnedBy(notice.workspaceId, recipientUserId)
    ) {
      const payload = readWake.get(recipientUserId, notice.noticeId);
      if (payload) {
        const { origin, ...wake } = JSON.parse(String(payload.payload_json)) as AutomationWake & {
          origin?: string;
        };
        if (origin === "owner" && isAutomationWake(wake)) {
          notice.wake = wake;
          notice.ownerStarted = true;
        } else Object.assign(notice, SKIPPED_AGENT_WAKE);
      }
    }
  }
  return notices;
}

/**
 * What the phone's scope may show of each kind, by what its title and body can
 * carry. A kind's words may name an automation, a file, or a chat on a hidden
 * file, so the row shows only once the place they come from is confirmed:
 * - "shown": the relay writes the words from facts no hidden file decides;
 * - "path": the words name an automation or what it wrote, so the target must
 *   name its Collection's path, a record in it, or its automations.yaml, and
 *   that path must pass;
 * - "located": the words come from a chat or a file, so the target must name a
 *   thread or a path, and each one it names must pass;
 * - "never": the words can't be confirmed.
 * Every kind needs a decision here. A kind stored by a newer relay, or one
 * missing from this list, shows as "never".
 */
const PHONE_NOTICE_KINDS = {
  // Who mentioned you, and where.
  mention: "located",
  "chat-message": "located",
  // The agent's name, the thread's place, and its reply's opening words.
  "agent-run": "located",
  // The automation's name.
  "schedule-skipped": "path",
  // The automation's or button's name, and the step's error.
  "automation-failed": "path",
  // The automation's name, and the message it wrote from its records.
  "automation-notify": "path",
  // The automation's name.
  "automation-switched-off": "path",
  // Its row names no Collection the relay can map to a path.
  "automation-wake": "never",
  // The granter and what they shared, which a share can only name as a tracked path or a channel.
  "share-received": "shown",
  // The agent's name, chosen by the owner.
  "personal-agent-signed-in": "shown",
} as const satisfies Record<NoticeKind, "shown" | "path" | "located" | "never">;

/**
 * The phone's scope of rows already read for the recipient. It never carries
 * a wake payload, and it serves a row only when it can confirm the row is safe
 * to show. It leaves out:
 * - a row in a workspace the recipient owns with "Show on phone" off;
 * - a row whose target reach settlement removed, which took the evidence;
 * - a path, thread, or message target it may not look up: in a workspace the
 *   recipient doesn't own, or through a share that doesn't admit the path.
 *   This depends only on the recipient's own access, never on what another
 *   account's workspace holds;
 * - a path that doesn't normalize or is secret or ignored. In a workspace the
 *   recipient owns, also a path whose file the relay last placed at such a
 *   path in any version. Through a share, a path whose file the main version
 *   no longer has at a path the share admits, which reads the same whether
 *   it moved out, moved to a secret path, or was deleted;
 * - a thread whose create the log doesn't hold, names a hidden path or hint,
 *   or links a file the relay can't place or last placed at a hidden path;
 * - a message target without its thread: the relay finds a message's thread
 *   only by scanning its log;
 * - a row whose kind `PHONE_NOTICE_KINDS` doesn't let it show, or whose
 *   target doesn't name the place that kind needs to confirm its words.
 * A removed row stays, without its title, body, sender name, or target, so a
 * phone drops what it holds. Other rows the scope leaves out send nothing:
 * their IDs could name what the phone never saw. A row whose target reach
 * settlement took instead starts the list over in `readNoticeChanges`.
 */
function phoneNotices(
  storage: StorageContext,
  recipientUserId: string,
  notices: RelayNotice[],
): RelayNotice[] {
  const gone = (notice: RelayNotice): RelayNotice => ({
    ...notice,
    title: "",
    body: "",
    senderLabel: "",
    target: null,
    removed: true,
  });
  const ownership = new Map<string, boolean>();
  const owned = (workspaceId: string) => {
    let known = ownership.get(workspaceId);
    if (known === undefined) {
      known = storage.workspaces.isOwnedBy(workspaceId, recipientUserId);
      ownership.set(workspaceId, known);
    }
    return known;
  };
  const reach = shareReach(storage, recipientUserId);
  const threads = new Map<string, boolean>();
  const safeThread = (workspaceId: string, threadId: string) => {
    const key = JSON.stringify([workspaceId, threadId]);
    let known = threads.get(key);
    if (known === undefined) {
      known = threadShownOnPhone(storage, workspaceId, threadId);
      threads.set(key, known);
    }
    return known;
  };
  // The object the main version last placed at a path, even one it has since moved away.
  const lastAtPath = storage.db.prepare(
    `SELECT object_id FROM sync_relay_object_moments AS m
     WHERE workspace_id = ? AND version_id = 'main' AND path = ? AND ${notRefusedSql("m")}
     ORDER BY relay_seq DESC LIMIT 1`,
  );
  // Where the main version has the object now; null once main deleted it. A share admits main only, so
  // no other version, nor a change main refused, may decide what a share's Notice shows.
  const mainPathOf = storage.db.prepare(
    `SELECT path FROM sync_relay_object_moments AS m
     WHERE workspace_id = ? AND object_id = ? AND version_id = 'main' AND ${notRefusedSql("m")}
     ORDER BY relay_seq DESC LIMIT 1`,
  );
  // Through a share, `admitted` keeps a file's later place private: one that has left the share reads the
  // same whether it moved to a secret path, moved elsewhere, or was deleted.
  const safePath = (workspaceId: string, path: string, admitted?: (path: string) => boolean) => {
    const validated = validateUserWritePath(path);
    if (!validated.ok || hiddenFile(path) || hiddenFile(validated.normalized)) return false;
    const objectId = lastAtPath.get(workspaceId, validated.normalized)?.object_id;
    if (typeof objectId !== "string") return true;
    if (admitted !== undefined) {
      const now = mainPathOf.get(workspaceId, objectId)?.path;
      return typeof now === "string" && admitted(now) && !hiddenFile(now);
    }
    return !hiddenFile(storage.objectLastKnownPath(workspaceId, objectId));
  };
  const safeTarget = (notice: RelayNotice) => {
    const target = notice.target;
    if (target === null) return false;
    if (target.path === undefined && target.thread === undefined && target.message === undefined)
      return true;
    if (target.thread === undefined && target.message !== undefined) return false;
    let workspaceId: string;
    let admitted: ((path: string) => boolean) | undefined;
    if (notice.workspaceId !== null) {
      if (!owned(notice.workspaceId)) return false;
      workspaceId = notice.workspaceId;
    } else {
      // Through a share, only a path it admits. A thread is never looked up there: an admitted path can't
      // prove the thread is readable, and what the owner's thread holds must not decide what the phone shows.
      const share =
        notice.recipientShareId === null ? null : storage.getShare(notice.recipientShareId);
      if (
        share === null ||
        target.path === undefined ||
        target.thread !== undefined ||
        !admits(reach.sidesOn(share.shareId), target.path)
      )
        return false;
      workspaceId = share.workspaceId;
      const sides = reach.sidesOn(share.shareId);
      admitted = (path) => admits(sides, path);
    }
    return (
      (target.path === undefined || safePath(workspaceId, target.path, admitted)) &&
      (target.thread === undefined || safeThread(workspaceId, target.thread))
    );
  };
  return notices.flatMap((notice) => {
    if (notice.removed) return [gone(notice)];
    if (
      notice.workspaceId !== null &&
      owned(notice.workspaceId) &&
      !storage.showsOnPhone(recipientUserId, notice.workspaceId)
    )
      return [];
    const rule = Object.hasOwn(PHONE_NOTICE_KINDS, notice.kind)
      ? PHONE_NOTICE_KINDS[notice.kind]
      : "never";
    const named =
      rule === "shown" ||
      (rule === "path" && notice.target?.path !== undefined) ||
      (rule === "located" &&
        (notice.target?.path !== undefined || notice.target?.thread !== undefined));
    return named && safeTarget(notice) ? [notice] : [];
  });
}

export function noticeIsListed(
  storage: StorageContext,
  recipientUserId: string,
  noticeId: string,
  nowMs: number,
): boolean {
  return Boolean(
    storage.db
      .prepare(`SELECT 1 FROM sync_relay_notices WHERE recipient_user_id = ? AND notice_id = ?
        AND dismissed_at_ms IS NULL AND removed_at_ms IS NULL AND expires_at_ms > ?`)
      .get(recipientUserId, noticeId, nowMs),
  );
}

/** The recipient's change head; zero for a list that never changed. */
export function noticeHead(storage: StorageContext, recipientUserId: string): number {
  return Number(
    storage.db
      .prepare("SELECT change_seq FROM sync_relay_notice_lists WHERE recipient_user_id = ?")
      .get(recipientUserId)?.change_seq ?? 0,
  );
}

/**
 * Moves the recipient's head with no row, inside the caller's transaction, for
 * a change a read must answer before its row exists: its personal agents'
 * revision, or a named share whose Notice the next read delivers. A waiting
 * read then answers the new cursor.
 */
export function advanceNoticeHead(storage: StorageContext, recipientUserId: string): void {
  nextChangeSeq(storage, recipientUserId);
}

/**
 * Sets read or dismissed once, or clears one with unread or restore. A mark
 * that would change nothing, or a row removed, expired, or gone, is left as
 * it is. Each change starts the row's retention again, by the state it leaves:
 * dismissed, else read, else unread. Returns, as `dismissed`, the notices this
 * call dismissed for the first time ever: a receipt outlives the row, and a
 * restore keeps it, so a notice is never dismissed first twice.
 *
 * A mark with a key the row already took is skipped and its key returned in
 * `repeated`, so the phone sending a mark again never undoes a change made
 * after the relay first took it.
 *
 * An automation wake's row stands for its waiting payload. Only a computer
 * consuming the wake dismisses it, and no unread or restore brings back a
 * payload a dismissal consumed, so such a mark skips the row and the rest of
 * the batch goes on.
 */
export function markNotices(
  storage: StorageContext,
  input: MarkNoticesInput,
): { dismissed: string[]; repeated: string[] } {
  for (const mark of input.marks) {
    if (input.receiptOnly || !mark.withdraw || mark.mark !== "dismissed") continue;
    // A sender can withdraw only copies they posted under this exact id.
    const copies = storage.db
      .prepare(`SELECT recipient_user_id,notice_id FROM sync_relay_notices
      WHERE sender_user_id=? AND notice_id=? AND recipient_user_id<>? AND dismissed_at_ms IS NULL`)
      .all(
        input.recipientUserId,
        noticeIdFrom(input.recipientUserId, mark.noticeId),
        input.recipientUserId,
      );
    for (const copy of copies)
      markNotices(storage, {
        recipientUserId: String(copy.recipient_user_id),
        marks: [{ noticeId: String(copy.notice_id), mark: "dismissed" }],
        nowMs: input.nowMs,
      });
  }
  return storage.tx(() => {
    const nextSeq = changeSequence(storage, input.recipientUserId);
    const dismissed: string[] = [];
    let receipts = 0;
    const receipt = storage.db.prepare(
      `INSERT OR IGNORE INTO sync_relay_notice_dismissals (recipient_user_id, notice_id, dismissed_at_ms, winner_install_id)
       VALUES (?, ?, ?, ?)`,
    );
    const winner = storage.db.prepare(
      `SELECT winner_install_id FROM sync_relay_notice_dismissals WHERE recipient_user_id = ? AND notice_id = ?`,
    );
    // Wake receipts cover the retry window independently of ordinary notices.
    const wakeReceipt = storage.db.prepare(
      `INSERT OR IGNORE INTO sync_relay_automation_wake_receipts
       (recipient_user_id, notice_id, workspace_id, dismissed_at_ms, winner_install_id) VALUES (?, ?, ?, ?, ?)`,
    );
    const wakeWinner = storage.db.prepare(
      "SELECT winner_install_id, workspace_id FROM sync_relay_automation_wake_receipts WHERE recipient_user_id = ? AND notice_id = ?",
    );
    // A skipped-schedule notice at or below its schedule's floor may be one
    // whose earlier receipt went: its dismissal is never first.
    const floored = (noticeId: string) => {
      const skipped = skippedScheduleNotice(noticeId, Number.MAX_SAFE_INTEGER);
      return skipped !== null && reclaimedFor(storage, input.recipientUserId, skipped) !== null;
    };
    const read = storage.db.prepare(
      `SELECT read_at_ms, dismissed_at_ms, kind, workspace_id FROM sync_relay_notices
       WHERE recipient_user_id = ? AND notice_id = ? AND expires_at_ms > ? AND removed_at_ms IS NULL`,
    );
    const markRow = (column: string) =>
      storage.db.prepare(
        `UPDATE sync_relay_notices SET ${column} = ?, expires_at_ms = ?, change_seq = ?
       WHERE recipient_user_id = ? AND notice_id = ?`,
      );
    const markRead = markRow("read_at_ms");
    const markDismissed = markRow("dismissed_at_ms");
    const clearRow = (column: string) =>
      storage.db.prepare(
        `UPDATE sync_relay_notices SET expires_at_ms = ?, change_seq = ?, ${column} = NULL
       WHERE recipient_user_id = ? AND notice_id = ?`,
      );
    const clearRead = clearRow("read_at_ms");
    const clearDismissed = clearRow("dismissed_at_ms");
    const removeWake = storage.db.prepare(
      "DELETE FROM sync_relay_automation_wakes WHERE recipient_user_id = ? AND notice_id = ?",
    );
    const keepKey = storage.db.prepare(
      `INSERT OR IGNORE INTO sync_relay_notice_mark_keys (recipient_user_id, notice_id, mark_key, applied_at_ms)
       VALUES (?, ?, ?, ?)`,
    );
    const keyApplied = storage.db.prepare(
      "SELECT 1 FROM sync_relay_notice_mark_keys WHERE recipient_user_id = ? AND notice_id = ? AND mark_key = ?",
    );
    let keys = 0;
    const repeated: string[] = [];
    for (const { noticeId, mark, key } of input.marks) {
      if (key !== undefined) {
        if (keyApplied.get(input.recipientUserId, noticeId, key)) {
          repeated.push(key);
          continue;
        }
        keys += Number(keepKey.run(input.recipientUserId, noticeId, key, input.nowMs).changes ?? 0);
      }
      const wake = noticeId.startsWith(AUTOMATION_WAKE_PREFIX);
      if (wake && (mark === "unread" || mark === "restore")) continue;
      if (wake && mark === "dismissed") {
        // A cached legacy payload cannot win delivery. Its notice can still be dismissed by hand.
        const pending = storage.db
          .prepare(
            "SELECT json_extract(payload_json, '$.origin') AS origin FROM sync_relay_automation_wakes WHERE recipient_user_id = ? AND notice_id = ?",
          )
          .get(input.recipientUserId, noticeId);
        if (pending && (pending.origin === "owner") !== (input.installId !== undefined)) continue;
      }
      if (mark === "unread" || mark === "restore") {
        const row = read.get(input.recipientUserId, noticeId, input.nowMs);
        if (!row || row.kind === "automation-wake") continue;
        const readAt = mark === "unread" ? null : row.read_at_ms;
        const dismissedAt = mark === "restore" ? null : row.dismissed_at_ms;
        if (readAt === row.read_at_ms && dismissedAt === row.dismissed_at_ms) continue;
        const retentionMs =
          dismissedAt !== null
            ? NOTICE_DISMISSED_RETENTION_MS
            : readAt !== null
              ? NOTICE_READ_RETENTION_MS
              : NOTICE_UNREAD_RETENTION_MS;
        (mark === "unread" ? clearRead : clearDismissed).run(
          input.nowMs + retentionMs,
          nextSeq(),
          input.recipientUserId,
          noticeId,
        );
        continue;
      }
      if (wake && input.installId === "server") continue;
      if (mark === "dismissed" && input.installId !== undefined && !dismissed.includes(noticeId)) {
        const held = (wake ? wakeWinner : winner).get(input.recipientUserId, noticeId);
        if (
          wake &&
          held &&
          !storage.workspaces.isOwnedBy(String(held.workspace_id), input.recipientUserId)
        )
          throw relayError("notice_refused");
        const authorized = !wake || !!held;
        if (held?.winner_install_id === input.installId && authorized && !floored(noticeId))
          dismissed.push(noticeId);
      }
      if (input.receiptOnly) continue;
      const row = read.get(input.recipientUserId, noticeId, input.nowMs);
      if (!row || row.dismissed_at_ms !== null || (mark === "read" && row.read_at_ms !== null))
        continue;
      if (
        row.kind === "automation-wake" &&
        !storage.workspaces.isOwnedBy(String(row.workspace_id), input.recipientUserId)
      ) {
        if (mark === "read") continue;
        throw relayError("notice_refused");
      }
      const retentionMs =
        mark === "read" ? NOTICE_READ_RETENTION_MS : NOTICE_DISMISSED_RETENTION_MS;
      (mark === "read" ? markRead : markDismissed).run(
        input.nowMs,
        wake && mark === "read" ? Number.MAX_SAFE_INTEGER : input.nowMs + retentionMs,
        nextSeq(),
        input.recipientUserId,
        noticeId,
      );
      const inserted =
        mark === "dismissed" &&
        Number(
          (wake
            ? wakeReceipt.run(
                input.recipientUserId,
                noticeId,
                row.workspace_id,
                input.nowMs,
                input.installId ?? null,
              )
            : receipt.run(input.recipientUserId, noticeId, input.nowMs, input.installId ?? null)
          ).changes ?? 0,
        ) === 1;
      if (mark === "dismissed" && row.kind === "automation-wake") {
        removeWake.run(input.recipientUserId, noticeId);
      }
      if (inserted) {
        if (!wake) receipts += 1;
        if (!floored(noticeId) && !dismissed.includes(noticeId)) dismissed.push(noticeId);
      }
    }
    if (receipts > 0) reclaimOldReceipts(storage, input.recipientUserId);
    if (keys > 0) reclaimOldMarkKeys(storage, input.recipientUserId);
    return { dismissed, repeated };
  });
}

/** A person keeps at most this many mark keys, the newest. */
export const NOTICE_MARK_KEYS_KEPT = 10_000;

function reclaimOldMarkKeys(storage: StorageContext, recipientUserId: string): void {
  const { count } = storage.db
    .prepare(
      "SELECT count(*) AS count FROM sync_relay_notice_mark_keys WHERE recipient_user_id = ?",
    )
    .get(recipientUserId) as { count: number };
  const excess = Number(count) - NOTICE_MARK_KEYS_KEPT;
  if (excess <= 0) return;
  storage.db
    .prepare(
      `DELETE FROM sync_relay_notice_mark_keys WHERE rowid IN (
       SELECT rowid FROM sync_relay_notice_mark_keys WHERE recipient_user_id = ?
       ORDER BY applied_at_ms, rowid LIMIT ?)`,
    )
    .run(recipientUserId, excess);
}

/** A person keeps at most this many first-dismissal receipts. */
export const NOTICE_DISMISSAL_RECEIPTS = 10_000;

// Past the quota, the oldest receipts go. A reclaimed skipped-schedule
// notice raises its own schedule's floor to when it was dismissed, which is
// after its first skipped time.
function reclaimOldReceipts(storage: StorageContext, recipientUserId: string): void {
  const { count } = storage.db
    .prepare(
      "SELECT count(*) AS count FROM sync_relay_notice_dismissals WHERE recipient_user_id = ?",
    )
    .get(recipientUserId) as { count: number };
  const excess = Number(count) - NOTICE_DISMISSAL_RECEIPTS;
  if (excess <= 0) return;
  const oldest = storage.db
    .prepare(
      `SELECT notice_id, dismissed_at_ms FROM sync_relay_notice_dismissals
     WHERE recipient_user_id = ? ORDER BY dismissed_at_ms, notice_id LIMIT ?`,
    )
    .all(recipientUserId, excess) as Array<{ notice_id: string; dismissed_at_ms: number }>;
  const remove = storage.db.prepare(
    "DELETE FROM sync_relay_notice_dismissals WHERE recipient_user_id = ? AND notice_id = ?",
  );
  const floor = storage.db.prepare(
    `INSERT INTO sync_relay_notice_dismissal_floors (recipient_user_id, schedule_key, reclaimed_through_ms)
     VALUES (?, ?, ?)
     ON CONFLICT(recipient_user_id, schedule_key) DO UPDATE SET
       reclaimed_through_ms = max(reclaimed_through_ms, excluded.reclaimed_through_ms)`,
  );
  for (const row of oldest) {
    remove.run(recipientUserId, row.notice_id);
    const skipped = skippedScheduleNotice(row.notice_id, Number.MAX_SAFE_INTEGER);
    // A first skipped time a little ahead of the relay's clock can be later
    // than the dismissal: the floor covers both.
    if (skipped)
      floor.run(recipientUserId, skipped.schedule, Math.max(row.dismissed_at_ms, skipped.firstMs));
  }
}

/** How far ahead of the relay's clock a skipped time may be. */
const SKIPPED_TIME_CLOCK_ALLOWANCE_MS = 24 * 60 * 60 * 1000;

// schedule-skipped:<workspace>:<automation>:<first skipped ms>, as the owner's
// computer posts it: the schedule it names and when it first skipped, a safe
// integer no later than the relay's clock allows. Null for any other shape.
function skippedScheduleNotice(
  noticeId: string,
  nowMs: number,
): { schedule: string; firstMs: number } | null {
  const match = /^schedule-skipped:([^:]+:.+):(0|[1-9]\d{0,15})$/u.exec(noticeId);
  const firstMs = match ? Number(match[2]) : Number.NaN;
  if (!match || !Number.isSafeInteger(firstMs) || firstMs > nowMs + SKIPPED_TIME_CLOCK_ALLOWANCE_MS)
    return null;
  return { schedule: match[1]!, firstMs };
}

// A notice for a schedule first skipped at or before that schedule's floor
// may be one whose receipt went, and a repost of it could be dismissed first
// again. Answers the floor that refuses it, or null.
function reclaimedFor(
  storage: StorageContext,
  recipientUserId: string,
  skipped: { schedule: string; firstMs: number },
): number | null {
  const floor = storage.db
    .prepare(
      `SELECT reclaimed_through_ms FROM sync_relay_notice_dismissal_floors
       WHERE recipient_user_id = ? AND schedule_key = ?`,
    )
    .get(recipientUserId, skipped.schedule) as { reclaimed_through_ms: number } | undefined;
  return floor !== undefined && skipped.firstMs <= floor.reclaimed_through_ms
    ? floor.reclaimed_through_ms
    : null;
}

// A post to yourself is placed where you said. A share must be one you
// hold a current grant on, or the next pull's access check would tell you
// how someone else's share relates to yours. The target is judged at pull.
function ownPlacement(storage: StorageContext, input: PostNoticeInput): Placement {
  const reach = input.reach;
  if (reach.workspaceId !== undefined)
    return { workspaceId: reach.workspaceId, recipientShareId: null };
  if (fileSidesOn(storage, input.senderUserId, reach.shareId) === null)
    throw relayError("notice_refused");
  return { workspaceId: null, recipientShareId: reach.shareId };
}

function sharedPlacement(storage: StorageContext, input: PostNoticeInput): SharedPlacement {
  const refused = () => relayError("notice_refused");
  const path = input.target.path;
  const validated = path === undefined ? null : validateUserWritePath(path);
  if (
    NOTICE_KINDS[input.kind].recipients !== "readers" ||
    path === undefined ||
    !validated?.ok ||
    validated.normalized !== path
  ) {
    throw refused();
  }
  let workspaceId: string;
  if (input.reach.workspaceId !== undefined) {
    workspaceId = input.reach.workspaceId;
    if (!storage.workspaces.isOwnedBy(workspaceId, input.senderUserId)) throw refused();
  } else {
    if (!admits(fileSidesOn(storage, input.senderUserId, input.reach.shareId, "named"), path))
      throw refused();
    workspaceId = storage.getShare(input.reach.shareId)!.workspaceId;
  }
  if (storage.workspaces.isOwnedBy(workspaceId, input.recipientUserId)) {
    return { workspaceId, recipientShareId: null };
  }
  const shareId = shareReach(storage, input.recipientUserId).admitting(workspaceId, path);
  if (shareId !== null) return { workspaceId: null, recipientShareId: shareId };
  const listShareId = input.listShare?.() ?? null;
  if (listShareId === null) throw refused();
  return { workspaceId: null, recipientShareId: listShareId, list: true };
}

// The main-version file sides `userId` reads through `shareId` now, or null
// when no current grant on the share is theirs. "named" leaves out grants
// opened from a public link.
function fileSidesOn(
  storage: StorageContext,
  userId: string,
  shareId: string,
  grants: "named" | "any" = "any",
  editable = false,
): ShareSelector[] | null {
  let held = false;
  const sides: ShareSelector[] = [];
  for (const grant of storage.listActiveShareGrantsForRecipient(shareId, userId)) {
    if (grants === "named" && grant.parentGrantId !== null) continue;
    const authorized = authorizeShareGrantAction({
      storage,
      grantId: grant.grantId,
      action: "read",
      principal: { kind: "user", userId },
    });
    if (!authorized.ok) continue;
    held = true;
    const files = fileSideOf(authorized.effectiveSelector);
    if (files?.versionId === null)
      sides.push(
        !editable
          ? files
          : {
              ...files,
              levelAt: (path) => {
                const level = pathLevel(files, path);
                return level === "edit" ? level : null;
              },
            },
      );
  }
  return held ? sides : null;
}

// Whether the user named by the next parameter holds a current named or
// link-opened grant on the share in `shareColumn`: one statement, the same
// rule as readCurrentShareGrant.
function holdsShareSql(shareColumn: string): string {
  return `EXISTS (SELECT 1 FROM sync_relay_share_grants AS held_grant
    JOIN sync_relay_shares AS held_share ON held_share.share_id = held_grant.share_id
    WHERE held_grant.share_id = ${shareColumn} AND held_grant.principal_kind = 'user'
      AND held_grant.principal_user_id = ? AND ${currentShareGrantSql("held_grant", "held_share")})`;
}

function holdsShare(storage: StorageContext, userId: string, shareId: string): boolean {
  return (
    Number(
      storage.db.prepare(`SELECT ${holdsShareSql("?")} AS held`).get(shareId, userId)?.held,
    ) === 1
  );
}

function admits(sides: ShareSelector[] | null, path: string): boolean {
  return sides?.some((files) => visibleSharePath(files, path) === path) ?? false;
}

// What `userId` reads through shares during one check. Each share's grants
// and the list of shares received are read once, however many notices ask.
function shareReach(storage: StorageContext, userId: string, editable = false) {
  const sides = new Map<string, ShareSelector[] | null>();
  let received: ReturnType<StorageContext["listSharesReceivedBy"]> | null = null;
  const sidesOn = (shareId: string): ShareSelector[] | null => {
    if (!sides.has(shareId))
      sides.set(shareId, fileSidesOn(storage, userId, shareId, "any", editable));
    return sides.get(shareId)!;
  };
  return {
    sidesOn,
    // A share in `workspaceId` through which `userId` reads `path`, if any.
    admitting(workspaceId: string, path: string): string | null {
      received ??= storage.listSharesReceivedBy(userId);
      const shareIds = new Set(
        received
          .filter(({ share }) => share.workspaceId === workspaceId)
          .map(({ share }) => share.shareId),
      );
      for (const shareId of shareIds) {
        if (admits(sidesOn(shareId), path)) return shareId;
      }
      return null;
    },
  };
}

export interface NoticeReachRead {
  method: string;
  args: unknown[];
  result: unknown;
}

// Every storage read that decides what `userId` reads through shares: the
// grants they hold, then each read the access check makes for each grant.
// The digest is built from the check's own reads, so it covers whatever the
// check reads.
export function noticeReachReads(storage: StorageContext, userId: string): NoticeReachRead[] {
  const reads: NoticeReachRead[] = [];
  // A domain module such as `workspaces` or `members` is an object on the storage; its reads count too.
  const record = <T extends object>(target: T, prefix = ""): T =>
    new Proxy(target, {
      get(inner, property, receiver) {
        const value: unknown = Reflect.get(inner, property, receiver);
        if ((property === "workspaces" || property === "members") && !prefix)
          return record(value as object, `${property}.`);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const result: unknown = value.apply(inner, args);
          reads.push({ method: prefix + String(property), args, result });
          return result;
        };
      },
    });
  const recording = record(storage);
  for (const { grant } of recording.listSharesReceivedBy(userId)) {
    authorizeShareGrantAction({
      storage: recording,
      grantId: grant.grantId,
      action: "read",
      principal: { kind: "user", userId },
    });
  }
  return reads;
}

function reachToken(storage: StorageContext, userId: string): string {
  return createHash("sha256")
    .update(JSON.stringify(noticeReachReads(storage, userId)))
    .digest("hex");
}

function settleLostWakeOwnership(
  storage: StorageContext,
  recipientUserId: string,
  nowMs: number,
): void {
  const readLost = storage.db.prepare(
    `SELECT notice_id FROM sync_relay_notices n
     WHERE recipient_user_id = ? AND kind = 'automation-wake'
       AND dismissed_at_ms IS NULL AND removed_at_ms IS NULL
       AND NOT EXISTS (SELECT 1 FROM sync_relay_workspaces w
         WHERE w.workspace_id = n.workspace_id AND w.owner_user_id = n.recipient_user_id)`,
  );
  if (storage.readTx(() => readLost.all(recipientUserId)).length === 0) return;
  storage.tx(() => {
    const lost = readLost.all(recipientUserId);
    const remove = storage.db.prepare(
      `UPDATE sync_relay_notices SET removed_at_ms = ?, body = '', target_json = NULL, expires_at_ms = ?, change_seq = ?
       WHERE recipient_user_id = ? AND notice_id = ?`,
    );
    const removeWake = storage.db.prepare(
      "DELETE FROM sync_relay_automation_wakes WHERE recipient_user_id = ? AND notice_id = ?",
    );
    const nextSeq = changeSequence(storage, recipientUserId);
    for (const row of lost) {
      remove.run(
        nowMs,
        nowMs + NOTICE_REMOVED_RETENTION_MS,
        nextSeq(),
        recipientUserId,
        row.notice_id,
      );
      removeWake.run(recipientUserId, row.notice_id);
    }
  });
}

// Rechecks rows read through a share, in one pass inside the write
// transaction, and only when the reads behind the recipient's access
// changed since the last check, or a thread a row names is no longer served.
// Each row whose recipient no longer reads its target there moves to another
// share that admits its path, or loses its target.
function settleLostReach(storage: StorageContext, recipientUserId: string, nowMs: number): void {
  const live = `recipient_user_id = ? AND recipient_share_id IS NOT NULL AND target_json IS NOT NULL
    AND removed_at_ms IS NULL AND expires_at_ms > ?`;
  const plan = storage.readTx((): "none" | "digest" | "shares" => {
    // A chat Notice's target names a thread and no path. Its Group can be
    // hidden and its file moved or hidden without any read the digest
    // covers, so each share and thread pair is checked where it is now.
    const threadLost = storage.db
      .prepare(
        `SELECT recipient_share_id, thread, (SELECT workspace_id FROM sync_relay_shares s
           WHERE s.share_id = recipient_share_id) AS workspace_id
         FROM (SELECT DISTINCT recipient_share_id, json_extract(target_json, '$.thread') AS thread
           FROM sync_relay_notices WHERE ${live} AND json_extract(target_json, '$.thread') IS NOT NULL)`,
      )
      .all(recipientUserId, nowMs)
      .some(
        (row) =>
          row.workspace_id === null ||
          !chatNoticeReached(
            storage,
            recipientUserId,
            String(row.recipient_share_id),
            String(row.workspace_id),
            String(row.thread),
          ),
      );
    // A row whose target names a path needs the digest of everything that
    // decides what the recipient reads.
    const withPath = storage.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM sync_relay_notices
         WHERE ${live} AND json_extract(target_json, '$.path') IS NOT NULL) AS present`,
      )
      .get(recipientUserId, nowMs);
    if (Number(withPath?.present) === 1) {
      const list = storage.db
        .prepare("SELECT reach_token FROM sync_relay_notice_lists WHERE recipient_user_id = ?")
        .get(recipientUserId);
      if (list !== undefined && list.reach_token !== reachToken(storage, recipientUserId))
        return "digest";
      return threadLost ? "shares" : "none";
    }
    if (threadLost) return "shares";
    // A row that points only at a share needs only a current grant on it.
    const lost = storage.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM sync_relay_notices
         WHERE ${live} AND NOT ${holdsShareSql("sync_relay_notices.recipient_share_id")}) AS lost`,
      )
      .get(recipientUserId, nowMs, recipientUserId);
    return Number(lost?.lost) === 1 ? "shares" : "none";
  });
  if (plan === "none") return;
  storage.tx(() => {
    const rows = storage.db
      .prepare(`SELECT notice_id, recipient_share_id, target_json FROM sync_relay_notices
       WHERE ${live} ORDER BY change_seq`)
      .all(recipientUserId, nowMs);
    const reach = shareReach(storage, recipientUserId);
    const move = storage.db.prepare(
      `UPDATE sync_relay_notices
       SET recipient_share_id = COALESCE(?, recipient_share_id),
           target_json = CASE WHEN ? IS NULL THEN NULL ELSE target_json END,
           title = CASE WHEN ? IS NULL AND EXISTS (SELECT 1 FROM sync_relay_shares s
             WHERE s.share_id = recipient_share_id AND json_extract(s.selector_json, '$.kind') = 'workspace') THEN ? ELSE title END,
           body = CASE WHEN ? IS NULL AND EXISTS (SELECT 1 FROM sync_relay_shares s
             WHERE s.share_id = recipient_share_id AND json_extract(s.selector_json, '$.kind') = 'workspace') THEN '' ELSE body END,
           change_seq = ?
       WHERE recipient_user_id = ? AND notice_id = ?`,
    );
    for (const row of rows) {
      const shareId = String(row.recipient_share_id);
      const { path, thread } = JSON.parse(String(row.target_json)) as NoticeTarget;
      const workspaceId = storage.getShare(shareId)?.workspaceId;
      const threadReached =
        thread === undefined ||
        (workspaceId !== undefined &&
          chatNoticeReached(storage, recipientUserId, shareId, workspaceId, thread));
      if (
        threadReached &&
        (path === undefined
          ? holdsShare(storage, recipientUserId, shareId)
          : admits(reach.sidesOn(shareId), path))
      )
        continue;
      // Only a path moves to another share. A thread the share no longer
      // serves loses the target.
      const movedTo =
        path === undefined || workspaceId === undefined || !threadReached
          ? null
          : reach.admitting(workspaceId, path);
      // A row that named a thread says so, as Notices words a chat that is gone.
      const goneTitle =
        thread === undefined ? "No longer available" : "dohc could not find this chat.";
      move.run(
        movedTo,
        movedTo,
        movedTo,
        goneTitle,
        movedTo,
        nextChangeSeq(storage, recipientUserId),
        recipientUserId,
        String(row.notice_id),
      );
    }
    if (plan === "digest") {
      storage.db
        .prepare("UPDATE sync_relay_notice_lists SET reach_token = ? WHERE recipient_user_id = ?")
        .run(reachToken(storage, recipientUserId), recipientUserId);
    }
  });
}

// Makes room for one more row. A sender first gives up its own oldest rows
// past its share of another person's list. A full list then gives up read
// and dismissed rows from any sender, oldest first, and after those only
// unread rows the poster may remove: any for a post to yourself, its own for
// a post to someone else. Tombstones do not count against either limit.
function makeRoom(
  storage: StorageContext,
  recipientUserId: string,
  senderUserId: string | null,
  nowMs: number,
): void {
  const live = (sender: string | null) =>
    Number(
      storage.db
        .prepare(
          `SELECT COUNT(*) AS count FROM sync_relay_notices
     WHERE recipient_user_id = ? AND removed_at_ms IS NULL ${sender === null ? "" : "AND sender_user_id = ?"}`,
        )
        .get(recipientUserId, ...(sender === null ? [] : [sender]))?.count ?? 0,
    );
  let removed = 0;
  if (senderUserId !== null) {
    removed += removeRows(
      storage,
      recipientUserId,
      senderUserId,
      senderUserId,
      live(senderUserId) - NOTICE_ROWS_PER_SENDER + 1,
      nowMs,
    );
  }
  const excess = live(null) - NOTICE_LIST_ROW_LIMIT + 1;
  const freed = removeRows(storage, recipientUserId, null, senderUserId, excess, nowMs);
  if (freed < excess) throw relayError("notice_list_full");
  if (removed + freed === 0) return;
  raiseFloors(
    storage,
    storage.db
      .prepare(
        `DELETE FROM sync_relay_notices WHERE rowid IN (
       SELECT rowid FROM sync_relay_notices WHERE recipient_user_id = ? AND removed_at_ms IS NOT NULL
       ORDER BY change_seq DESC LIMIT -1 OFFSET ?)
     RETURNING recipient_user_id, change_seq`,
      )
      .all(recipientUserId, NOTICE_REMOVED_ROW_LIMIT),
  );
}

const NOTICE_TOMBSTONE_SQL = `UPDATE sync_relay_notices
     SET removed_at_ms = ?, body = '', target_json = NULL, expires_at_ms = ?, change_seq = ?
     WHERE recipient_user_id = ? AND notice_id = ?`;

/**
 * Removes every recipient's Notice of one deleted chat message, read or not,
 * so no stored Notice body keeps its text. Each row becomes a tombstone with a
 * new change, so each computer drops it through an ordinary pull.
 */
export function removeChatMessageNotices(
  storage: StorageContext,
  input: { senderUserId: string; relaySeq: number; nowMs: number },
): void {
  const noticeId = noticeIdFrom(input.senderUserId, `chat-message:${input.relaySeq}`);
  const recipients = storage.db
    .prepare(
      `SELECT recipient_user_id FROM sync_relay_notices INDEXED BY idx_sync_relay_notices_post
     WHERE sender_user_id = ? AND notice_id = ? AND removed_at_ms IS NULL`,
    )
    .all(input.senderUserId, noticeId)
    .map((row) => String(row.recipient_user_id));
  const tombstone = storage.db.prepare(NOTICE_TOMBSTONE_SQL);
  for (const recipientUserId of recipients) {
    tombstone.run(
      input.nowMs,
      input.nowMs + NOTICE_REMOVED_RETENTION_MS,
      nextChangeSeq(storage, recipientUserId),
      recipientUserId,
      noticeId,
    );
  }
}

// Turns up to `needed` rows into tombstones: read or dismissed rows from
// `markedSender` (anyone's when null), then unread rows from `unreadSender`
// (anyone's when null), oldest first. Each tombstone drops its body and
// target and takes a new change.
function removeRows(
  storage: StorageContext,
  recipientUserId: string,
  markedSender: string | null,
  unreadSender: string | null,
  needed: number,
  nowMs: number,
): number {
  if (needed <= 0) return 0;
  const pick = (sender: string | null, state: string, limit: number) =>
    storage.db
      .prepare(
        `SELECT notice_id FROM sync_relay_notices
     WHERE recipient_user_id = ? AND removed_at_ms IS NULL AND ${state}
       AND NOT (kind = 'automation-wake' AND dismissed_at_ms IS NULL)
       ${sender === null ? "" : "AND sender_user_id = ?"}
     ORDER BY created_at_ms, notice_id LIMIT ?`,
      )
      .all(recipientUserId, ...(sender === null ? [] : [sender]), limit)
      .map((row) => String(row.notice_id));
  const noticeIds = pick(markedSender, MARKED, needed);
  if (noticeIds.length < needed)
    noticeIds.push(...pick(unreadSender, UNREAD, needed - noticeIds.length));
  const tombstone = storage.db.prepare(NOTICE_TOMBSTONE_SQL);
  const removeWake = storage.db.prepare(
    "DELETE FROM sync_relay_automation_wakes WHERE recipient_user_id = ? AND notice_id = ?",
  );
  const nextSeq = changeSequence(storage, recipientUserId);
  for (const noticeId of noticeIds) {
    tombstone.run(nowMs, nowMs + NOTICE_REMOVED_RETENTION_MS, nextSeq(), recipientUserId, noticeId);
    if (noticeId.startsWith(AUTOMATION_WAKE_PREFIX)) {
      removeWake.run(recipientUserId, noticeId);
    }
  }
  return noticeIds.length;
}

// Retention runs with each post, as the relay's other expiring rows do: this
// recipient's expired rows go first so they never count against the list's
// limit, then a bounded batch from every list.
function sweepExpiredNotices(
  storage: StorageContext,
  recipientUserId: string,
  nowMs: number,
): void {
  storage.db
    .prepare("DELETE FROM sync_relay_automation_wake_receipts WHERE dismissed_at_ms < ?")
    .run(nowMs - AUTOMATION_WAKE_RETRY_MS);
  raiseFloors(
    storage,
    storage.db
      .prepare(
        `DELETE FROM sync_relay_notices WHERE recipient_user_id = ? AND expires_at_ms <= ?
     RETURNING recipient_user_id, change_seq`,
      )
      .all(recipientUserId, nowMs),
  );
  raiseFloors(
    storage,
    storage.db
      .prepare(
        `DELETE FROM sync_relay_notices WHERE rowid IN (
       SELECT rowid FROM sync_relay_notices WHERE expires_at_ms <= ?
       ORDER BY expires_at_ms LIMIT ?)
     RETURNING recipient_user_id, change_seq`,
      )
      .all(nowMs, NOTICE_SWEEP_BATCH),
  );
}

function raiseFloors(storage: StorageContext, deleted: readonly Record<string, unknown>[]): void {
  const floors = new Map<string, number>();
  for (const row of deleted) {
    const recipient = String(row.recipient_user_id);
    floors.set(recipient, Math.max(floors.get(recipient) ?? 0, Number(row.change_seq)));
  }
  const raise = storage.db.prepare(
    "UPDATE sync_relay_notice_lists SET floor_seq = max(floor_seq, ?) WHERE recipient_user_id = ?",
  );
  for (const [recipient, floor] of floors) {
    raise.run(floor, recipient);
    notifyNoticeChange(storage, recipient);
  }
}

function nextChangeSeq(storage: StorageContext, recipientUserId: string): number {
  return changeSequence(storage, recipientUserId)();
}

function changeSequence(storage: StorageContext, recipientUserId: string): () => number {
  const increment = storage.db.prepare(
    `INSERT INTO sync_relay_notice_lists (recipient_user_id, change_seq, floor_seq, reach_token)
     VALUES (?, 1, 0, NULL)
     ON CONFLICT (recipient_user_id) DO UPDATE SET change_seq = change_seq + 1
     RETURNING change_seq`,
  );
  // Every change to a list takes its sequence here, so this is where waiting reads hear of it.
  return () => {
    const seq = Number(increment.get(recipientUserId)!.change_seq);
    notifyNoticeChange(storage, recipientUserId);
    return seq;
  };
}

function rowToNotice(row: Record<string, unknown>): RelayNotice {
  const nullable = (value: unknown) => (value === null ? null : String(value));
  return {
    noticeId: String(row.notice_id),
    changeSeq: Number(row.change_seq),
    workspaceId: nullable(row.workspace_id),
    recipientShareId: nullable(row.recipient_share_id),
    kind: String(row.kind) as NoticeKind,
    senderKind: String(row.sender_kind) as RelayNotice["senderKind"],
    senderUserId: String(row.sender_user_id),
    senderLabel: String(row.sender_label),
    title: String(row.title),
    body: String(row.body),
    target: row.target_json === null ? null : (JSON.parse(String(row.target_json)) as NoticeTarget),
    originInstallId: String(row.origin_install_id),
    createdAtMs: Number(row.created_at_ms),
    readAtMs: row.read_at_ms === null ? null : Number(row.read_at_ms),
    dismissedAtMs: row.dismissed_at_ms === null ? null : Number(row.dismissed_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    removed: row.removed_at_ms !== null,
  };
}
