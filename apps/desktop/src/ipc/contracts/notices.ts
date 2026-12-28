import {
  isNoticeTarget,
  NOTICE_BODY_MAX_CHARS,
  NOTICE_ID_MAX_CHARS,
  NOTICE_SENDER_LABEL_MAX_CHARS,
  NOTICE_TARGET_FIELD_MAX_CHARS,
  NOTICE_TITLE_MAX_CHARS,
} from "@dohc/workspace-contracts/relay";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import { LiveDraftRecoveryRecord } from "./drafts";
import { OPAQUE_ID, RelayWorkspaceId, Sha256Hex, WORKSPACE_ID, WorkspaceIdPayload } from "./fields";

// Notices sent to a person. "account" rows come from the signed-in account's
// notice list on the relay and reach all of that person's computers. "local"
// rows stay on this computer: nobody is signed in, the workspace does not sync
// through the signed-in server, or the server has no notice list. Dismissed
// rows are not listed. Lengths count code points, as the relay does.
export const NoticeStoreName = z.enum(["local", "account"]);
const codePoints = (min: number, max: number) =>
  z.string().refine((value) => {
    const length = [...value].length;
    return length >= min && length <= max;
  });
const NOTICE_TARGET_FIELD = codePoints(1, NOTICE_TARGET_FIELD_MAX_CHARS).optional();
export const NoticeTargetShape = z
  .object({
    path: NOTICE_TARGET_FIELD,
    record: NOTICE_TARGET_FIELD,
    thread: NOTICE_TARGET_FIELD,
    message: NOTICE_TARGET_FIELD,
    share: NOTICE_TARGET_FIELD,
    automation: NOTICE_TARGET_FIELD,
    run: NOTICE_TARGET_FIELD,
    recovery: z.literal("automation-controls").optional(),
    settings: z.literal("agents").optional(),
    agent: NOTICE_TARGET_FIELD,
  })
  .refine(isNoticeTarget);
export const AutomationControlsTargetShape = z
  .object({
    recovery: z.literal("automation-controls"),
    automation: codePoints(1, NOTICE_TARGET_FIELD_MAX_CHARS),
    path: codePoints(1, NOTICE_TARGET_FIELD_MAX_CHARS),
    run: NOTICE_TARGET_FIELD,
  })
  .refine(isNoticeTarget);
export const RefusalCoordinate = z.union([
  z.object({
    originId: z.string(),
    originSeq: z.number().int(),
    reasonSha256: Sha256Hex,
  }),
  z.object({
    obligationOrder: z.number().int().positive(),
    checkpointSha256: z.string(),
    headSha256: z.string().nullable(),
  }),
]);
export type RefusalCoordinate = z.infer<typeof RefusalCoordinate>;
// An app that waits for Publish app, or with a canvas for Manage apps. `live` is what people had when the agent asked.
export const SharedAppWait = z.object({
  // The only account that sees it.
  account: z.string().min(1).max(8_192),
  grantId: z.string().max(128).nullable(),
  live: z.string().max(128).nullable(),
  reference: z.string().max(128).optional(),
  canvas: z.string().max(128).optional(),
});
export type SharedAppWait = z.infer<typeof SharedAppWait>;
export const NoticeRow = z.object({
  store: NoticeStoreName,
  refusalCoordinates: z.array(RefusalCoordinate).optional(),
  noticeId: codePoints(1, NOTICE_ID_MAX_CHARS),
  kind: z.string().min(1).max(64),
  // A local row names this computer's workspace. An account row names the
  // workspace, or the share the person reads it through when it is not theirs.
  workspaceId: z.string().min(1).max(1_024).nullable(),
  recipientShareId: z.string().min(1).max(128).nullable(),
  senderKind: z.enum(["person", "agent", "automation"]).nullable(),
  senderLabel: codePoints(1, NOTICE_SENDER_LABEL_MAX_CHARS).nullable(),
  title: codePoints(1, NOTICE_TITLE_MAX_CHARS),
  body: codePoints(0, NOTICE_BODY_MAX_CHARS),
  detail: z.string().max(262_144).optional(),
  // Null once the person can no longer open what the notice pointed at.
  target: NoticeTargetShape.nullable(),
  sharedApp: SharedAppWait.optional(),
  createdAtMs: z.number().int().nonnegative(),
  readAtMs: z.number().int().nonnegative().nullable(),
  // This person posted it from this computer. Try again on a failed run
  // works only here, where the run's claim is.
  postedHere: z.boolean(),
});
export type NoticeRow = z.infer<typeof NoticeRow>;
export const NoticeRef = z.object({
  store: NoticeStoreName,
  refusalCoordinates: NoticeRow.shape.refusalCoordinates,
  noticeId: codePoints(1, NOTICE_ID_MAX_CHARS),
});
export type NoticeRef = z.infer<typeof NoticeRef>;
// The signed-in account a list shows, the same key cloudSessionChanged
// carries, or null when nobody is signed in.
const NoticeAccountKey = z.string().min(1).max(8_192).nullable();
export const ListNoticesResult = z.object({
  account: NoticeAccountKey,
  notices: z.array(NoticeRow),
});
export const NOTICE_MARK_BATCH_MAX = 500;
// One notice as it opens or is dismissed, or every unread one for "Mark all
// read", in batches. Account rows are marked only while the account the
// list showed is still signed in.
export const MarkNoticesPayload = z.object({
  account: NoticeAccountKey,
  mark: z.enum(["read", "dismissed"]),
  notices: z.array(NoticeRef).min(1).max(NOTICE_MARK_BATCH_MAX),
});
export type MarkNoticesPayload = z.infer<typeof MarkNoticesPayload>;
export const NoticesChangedEvent = z.undefined();
// Run now on a skipped schedule's notice, from the list for `account`.
export const RunSkippedScheduleNowPayload = z.object({
  account: NoticeAccountKey,
  notice: NoticeRef,
});
// `note` is null once the run started on this computer, or says why not.
export const RunSkippedScheduleNowResult = z.object({ note: z.string().max(500).nullable() });
// Try again on a failed run's notice, from the list for `account`.
// `startOver` confirms running a changed automation from the beginning.
export const RetryAutomationNoticePayload = z.object({
  account: NoticeAccountKey,
  notice: NoticeRef,
  startOver: z.boolean(),
});
export const RetryAutomationNoticeResult = z.union([
  z.object({ status: z.literal("queued"), press: z.boolean() }),
  z.object({
    status: z.literal("definition-changed"),
    repeatsMessages: z.boolean(),
    repeatsWebhooks: z.boolean().optional(),
  }),
  z.object({ status: z.literal("switched-off"), target: AutomationControlsTargetShape }),
  z.object({ status: z.literal("refused"), reason: z.string().min(1).max(2_000) }),
]);
export const ChatDispatchNotice = z.object({
  id: z.string().min(1),
  // The wake reasons are about a message from your phone this computer won or
  // saved and can't finish: the saved file is unreadable, the server no longer
  // lists its claim, its workspace stopped syncing here, or the server no
  // longer knows its queued request.
  // wake-runners-refused: the server can't take this computer's agents as they are, so none of them is declared.
  // wake-runners-unreadable: the file naming where they are declared can't be read, so nothing is declared or
  // withdrawn until it can.
  reason: z.enum([
    "no-runner",
    "budget-paused",
    "wake-unreadable",
    "wake-dropped",
    "wake-parked",
    "wake-unconfirmed",
    "wake-runners-refused",
    "wake-runners-unreadable",
    // A message waits because dohc could not give it to an agent's own thread. dohc tries again by itself.
    "forward-stuck",
  ]),
  // Absent only for wake-unreadable, which is about a file rather than a thread.
  threadId: z.string().min(1).optional(),
  wakeId: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  // The saved file wake-unreadable or wake-runners-unreadable names.
  file: z.string().min(1).optional(),
  // The agent wake-runners-refused names, when it names one.
  agentId: z.string().min(1).optional(),
  // The paused thread's group, so Open lands on the thread itself.
  channelId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  logPath: z.string().min(1).optional(),
  message: z.string().min(1),
});
export type ChatDispatchNotice = z.infer<typeof ChatDispatchNotice>;
// One notice for each of the other reasons, and one for each paused chat.
export const CHAT_DISPATCH_NOTICES_MAX = 64;
export const ChatDispatchNoticesEvent = z.object({
  workspaceId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  notices: z.array(ChatDispatchNotice).max(CHAT_DISPATCH_NOTICES_MAX),
});
export type ChatDispatchNoticesEvent = z.infer<typeof ChatDispatchNoticesEvent>;
export const chatDispatchNoticeOperations = {
  registerChatDispatchNotices: {
    capabilityId: "chat.dispatch.notices.read",
    scope: "workspace",
    channel: "desktop:register-chat-dispatch-notices",
    payload: WorkspaceIdPayload,
    result: ChatDispatchNoticesEvent,
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to read its notices about agent replies.",
  },
  dismissChatDispatchNotice: {
    capabilityId: "chat.dispatch.notice.dismiss",
    scope: "workspace",
    channel: "desktop:dismiss-chat-dispatch-notice",
    payload: WorkspaceIdPayload.extend({ id: z.string().min(1) }),
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to dismiss its notice about agent replies.",
  },
  retryChatWakes: {
    capabilityId: "chat.wakes.retry",
    scope: "workspace",
    channel: "desktop:retry-chat-wakes",
    payload: WorkspaceIdPayload,
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to try its agent requests again.",
  },
} as const satisfies OperationTable;

export const phoneAppOperations = {
  retryPhoneApp: {
    capabilityId: "app.phone.retry",
    scope: "workspace",
    channel: "desktop:retry-phone-app",
    payload: WorkspaceIdPayload.extend({ appRoot: z.string().min(1).nullable() }),
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to send its apps to your phones again.",
  },
} as const satisfies OperationTable;

// Whether agent dispatch is paused on this computer, in every workspace. Requests
// wait while it is paused. The pause lasts until it is resumed or dohc quits.
export const ChatDispatchPausedEvent = z.strictObject({ paused: z.boolean() });
export type ChatDispatchPausedEvent = z.infer<typeof ChatDispatchPausedEvent>;
export const chatDispatchPauseOperations = {
  readChatDispatchPaused: {
    capabilityId: "chat.dispatch.pause.read",
    scope: "device",
    channel: "desktop:read-chat-dispatch-paused",
    payload: z.strictObject({}),
    result: ChatDispatchPausedEvent,
    guard: "trusted-sender",
  },
  setChatDispatchPaused: {
    capabilityId: "chat.dispatch.pause.switch",
    scope: "device",
    channel: "desktop:set-chat-dispatch-paused",
    payload: ChatDispatchPausedEvent,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

// A folder the command line or the OS asked dohc to open did not open. Main
// keeps the error itself in its log; `cause` is its one-line form for Copy.
// `workspaceId` is the workspace the window showed when the request came,
// or null for none: the renderer drops a failure meant for another one.
// `attemptId` lets that window ask once for the same folder again.
//
// Past WORKSPACE_PATH_OPEN_FAILURES_MAX waiting for one window, main
// combines the rest into one failure: `count` folders, the first
// WORKSPACE_PATH_OPEN_MORE_PATHS_MAX of them listed for Copy. Main's log
// names every one.
export const WORKSPACE_PATH_OPEN_FAILURES_MAX = 32;
export const WORKSPACE_PATH_OPEN_MORE_PATHS_MAX = 256;
export const WorkspacePathOpenFailure = z.union([
  z.object({
    attemptId: OPAQUE_ID,
    path: z.string().min(1),
    cause: z.string(),
    workspaceId: z.string().min(1).nullable(),
  }),
  z.object({
    attemptId: OPAQUE_ID,
    paths: z.array(z.string().min(1)).min(1).max(WORKSPACE_PATH_OPEN_MORE_PATHS_MAX),
    count: z.number().int().positive(),
    workspaceId: z.string().min(1).nullable(),
  }),
  // The move to Applications the person asked for at launch failed. Its
  // Try again runs the move again.
  z.object({
    attemptId: OPAQUE_ID,
    moveToApplications: z.literal(true),
    cause: z.string(),
    workspaceId: z.string().min(1).nullable(),
  }),
]);
export type WorkspacePathOpenFailure = z.infer<typeof WorkspacePathOpenFailure>;
// Main holds each failure for its window until the renderer takes it. This
// push only says there is one to take, so a push the renderer misses while
// it loads loses nothing.
export const WorkspacePathOpenFailedEvent = z.undefined();

// Typing kept for a workspace no longer in the list, such as one whose join
// failed. It stays until the person dismisses it.
export const KeptTyping = z
  .object({
    workspaceId: WORKSPACE_ID,
    recordId: LiveDraftRecoveryRecord.shape.recordId,
    path: LiveDraftRecoveryRecord.shape.path,
    text: z.string(),
  })
  .strict();
export type KeptTyping = z.infer<typeof KeptTyping>;

export const noticeOperations = {
  listKeptTyping: {
    capabilityId: "document.typing.kept.list",
    scope: "device",
    channel: "desktop:list-kept-typing",
    payload: z.object({}),
    result: z.array(KeptTyping),
    guard: "trusted-sender",
  },
  dismissKeptTyping: {
    capabilityId: "document.typing.kept.dismiss",
    channel: "desktop:dismiss-kept-typing",
    payload: KeptTyping.pick({ workspaceId: true, recordId: true }).strict(),
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "findWorkspace === null + removeKeptTyping",
      reason:
        "Main deletes kept typing only for a workspace no longer in the list, and only the record that names that workspace.",
    },
  },
  listNotices: {
    capabilityId: "notice.list",
    scope: "device",
    channel: "desktop:list-notices",
    payload: z.object({}),
    result: ListNoticesResult,
    guard: "trusted-sender",
  },
  markNotices: {
    capabilityId: "notice.mark",
    scope: "device",
    channel: "desktop:mark-notices",
    payload: MarkNoticesPayload,
    guard: "trusted-sender",
  },
  runSkippedScheduleNow: {
    capabilityId: "automation.schedule.run",
    scope: "device",
    channel: "desktop:run-skipped-schedule-now",
    payload: RunSkippedScheduleNowPayload,
    result: RunSkippedScheduleNowResult,
    guard: "trusted-sender",
  },
  retryAutomationNotice: {
    capabilityId: "automation.notice.retry",
    scope: "device",
    channel: "desktop:retry-automation-notice",
    payload: RetryAutomationNoticePayload,
    result: RetryAutomationNoticeResult,
    guard: "trusted-sender",
  },
  retryShareMove: {
    capabilityId: "share.move.retry",
    scope: "workspace",
    handlerCheck: {
      check: "main.retryShareMove",
      reason:
        "The handler only replays this workspace's own pending link moves. A received share view records none.",
    },
    channel: "desktop:retry-share-move",
    payload: z.object({ workspaceId: RelayWorkspaceId }),
    guard: "trusted-sender",
  },
  // The failures main holds for the sending window. Each is given once.
  // Main bounds the list as it holds it; a bound here could refuse a reply
  // whose failures were already given, and lose them.
  takeWorkspacePathOpenFailures: {
    capabilityId: "workspace.open.failures.take",
    scope: "device",
    channel: "desktop:take-workspace-path-open-failures",
    payload: z.object({}),
    result: z.array(WorkspacePathOpenFailure),
    guard: "trusted-sender",
  },
  // Opens the folder a launch failure names again. The renderer names the
  // attempt, never a path, and main honors it once, for the window it holds
  // it for. A failure comes back as a new one to take.
  retryWorkspacePathOpen: {
    capabilityId: "workspace.open.retry",
    scope: "device",
    channel: "desktop:retry-workspace-path-open",
    payload: z.object({ attemptId: OPAQUE_ID }),
    guard: "trusted-sender",
  },
} satisfies OperationTable;
