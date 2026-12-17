import type { PhoneChatWake } from "@dohc/workspace-contracts/chat-wakes";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { workspaceName } from "../chats/workspaceName";
import type { SubmitOutcome } from "../conversation/conversationWrites";
import type { Decision, LocalMark } from "../conversation/types";
import type { LocalActions } from "../conversation/useOutbox";
import type { NoticeRecord } from "../server/notices";
import type { AccountWorkspace } from "../server/api";
import type { WorkspaceList } from "../server/workspaceList";
import type { NoticeAction } from "./noticeWrites";

// A row in the phone's Notices, and how a Notice from the server becomes one.

export type SenderKind = "person" | "agent" | "automation";

export interface PhoneNotice {
  /** Unique in the list. A Notice from the server has `relay:` and its ID; a failure held on this phone, its own. */
  readonly id: string;
  /** The server's ID of a Notice it sent: marks go to the server. Absent for a failure held on this phone. */
  readonly relayId?: string;
  /** Null for a failure held on this phone, which has no sender. */
  readonly senderKind: SenderKind | null;
  readonly senderLabel: string;
  readonly title: string;
  readonly body?: string;
  /** How long ago it arrived; the row shows "2m ago" and VoiceOver hears "2 minutes ago". */
  readonly minutesAgo: number;
  /** When it arrived, when known: its time then counts from here, not from `minutesAgo`. */
  readonly atMs?: number;
  readonly read: boolean;
  /** Another workspace's name, shown beside the time. */
  readonly folder?: string;
  /**
   * The row's worded action, other than Try again: Open, Open note, Reply to the message a mention names, or Answer the
   * agent's question an agent-run Notice names, in the row.
   */
  readonly open?: "open" | "openNote" | "reply" | "answer";
  /** What Open or Reply does, for a Notice from the server whose target the phone shows. */
  readonly onOpen?: () => void;
  /** The read that would offer Reply failed: the row says so, and this is its Try again. */
  readonly retryTarget?: () => void;
  /** What it's about opens only on a computer. */
  readonly elsewhere?: boolean;
  readonly retry?: boolean;
  /** What Try again does, for a failure held on this phone. */
  readonly onRetry?: () => void;
  /** A wake from the server waits for a computer; dismissing it would cancel it. */
  readonly dismissible: boolean;
  readonly failed?: boolean;
  /** The agent's question the Notice names, and this phone's answers to it, in the row (NoticeAnswer.tsx). */
  readonly answer?: NoticeAnswerView;
}

/**
 * What a row shows of the question an agent-run Notice names. It shows while a read shows the question or this phone
 * keeps an answer to it, so an answer queued for a workspace that later hides stays in sight, with Discard.
 */
export interface NoticeAnswerView {
  /**
   * The question as a current read shows it, or as the open answer's visit verified it, through a failed read. Null
   * when neither does.
   */
  readonly question: {
    readonly id: string;
    readonly authorName: string;
    readonly body: string;
  } | null;
  readonly decision: Decision;
  /** This phone's answers that aren't saved, oldest first: Send on a withheld one, Copy, and Discard on each. */
  readonly marks: readonly LocalMark[];
  /** The open visit's number, which keys its field, or null while the row's answer isn't open. */
  readonly editing: number | null;
  /** A current read shows the question. Without one, the open answer keeps its text with Send off. */
  readonly current: boolean;
  /** Whether a new answer may go now: the latest list and read verify the question, open. */
  readonly answerable: boolean;
  /** Whether Send may go on a withheld answer: the latest list and read still show the question. */
  readonly sendable: boolean;
  /** Closes the row's answer. */
  cancel(): void;
  /** Opens the question's thread, as Open does, when the phone shows it. */
  open?(): void;
  /** Answers with `body`, or with a poll's `option`. */
  submit(body: string, option?: string): Promise<SubmitOutcome>;
  /** The open answer's text, kept above the recycled rows, for its field to show again when the row returns. */
  draft(): string;
  /** Keeps the open answer's text as its field reports it. */
  keepDraft(text: string): void;
  /** Send, Copy and Discard on this phone's answers. */
  readonly actions: LocalActions;
  /**
   * Where each agent the chosen answer woke stands, when a read shows the question answered by a reply the phone shows
   * and that reply has wakes. Never a losing reply's.
   */
  readonly wakes?: {
    readonly wakes: readonly PhoneChatWake[];
    /** The latest read of its thread's wakes failed: these are from the read before. */
    readonly failed: boolean;
    /** Try again: reads the wakes again. */
    retry(): void;
  };
}

/** Where a Notice's Open goes on the phone. */
export type PhoneTarget =
  | {
      readonly kind: "thread";
      readonly workspaceId: string;
      readonly threadId: string;
      readonly messageId: string | null;
    }
  | { readonly kind: "page"; readonly workspaceId: string; readonly path: string }
  | { readonly kind: "sketch"; readonly workspaceId: string; readonly path: string }
  | { readonly kind: "file"; readonly workspaceId: string; readonly path: string }
  | { readonly kind: "agents" };

const indexes = new WeakMap<readonly AccountWorkspace[], ReadonlyMap<string, AccountWorkspace>>();

/**
 * The list's entry for a workspace, from an index built once per list, so each Notice looks its workspace up at once.
 * The first entry wins, as `find` would.
 */
export function listedWorkspace(
  workspaces: readonly AccountWorkspace[],
  workspaceId: string,
): AccountWorkspace | undefined {
  let index = indexes.get(workspaces);
  if (!index) {
    const byId = new Map<string, AccountWorkspace>();
    for (const entry of workspaces)
      if (!byId.has(entry.workspaceId)) byId.set(entry.workspaceId, entry);
    indexes.set(workspaces, byId);
    index = byId;
  }
  return index.get(workspaceId);
}

/** Whether the notice's target kind can open on a phone once its workspace list finishes loading. */
export function isWorkspacePendingForTarget(record: NoticeRecord, list: WorkspaceList): boolean {
  const target = record.target;
  if (!target || target.settings === "agents" || record.workspaceId === null) return false;
  const pending =
    list.status === "loading" || (list.status === "ready" && list.pending.has(record.workspaceId));
  if (!pending) return false;
  if (target.thread !== undefined) return true;
  if (target.path === undefined || target.automation !== undefined) return false;
  switch (fileKindForPath(target.path).displayKind) {
    case "markdown":
    case "drawing":
    case "image":
    case "pdf":
    case "csv":
    case "text":
    case "audio":
      return true;
    default:
      return false;
  }
}

/**
 * Where the phone can open a Notice's target, or null when only a computer can. A thread or file opens only in a
 * workspace the account's list, as the server last confirmed it, shows on this phone and can open. The Notice's
 * placement alone proves nothing. An automation's file and a file the phone has no viewer for open only on a computer.
 */
export function phoneTarget(record: NoticeRecord, list: WorkspaceList): PhoneTarget | null {
  const target = record.target;
  if (!target) return null;
  if (target.settings === "agents") return { kind: "agents" };
  const workspaceId = record.workspaceId;
  if (workspaceId === null || list.status !== "ready" || list.pending.has(workspaceId)) return null;
  const entry = listedWorkspace(list.workspaces, workspaceId);
  if (!entry?.showOnPhone || !entry.canOpen) return null;
  if (target.thread !== undefined)
    return {
      kind: "thread",
      workspaceId,
      threadId: target.thread,
      messageId: target.message ?? null,
    };
  if (target.path === undefined || target.automation !== undefined) return null;
  const path = target.path;
  switch (fileKindForPath(path).displayKind) {
    case "markdown":
      return { kind: "page", workspaceId, path };
    case "drawing":
      return { kind: "sketch", workspaceId, path };
    case "image":
    case "pdf":
    case "csv":
    case "text":
    case "audio":
      return { kind: "file", workspaceId, path };
    default:
      return null;
  }
}

export const noticePages = (
  records: readonly NoticeRecord[],
  list: WorkspaceList,
  workspaceId: string,
): string[] =>
  records.flatMap((record) => {
    const target = phoneTarget(record, list);
    return target?.kind === "page" && target.workspaceId === workspaceId ? [target.path] : [];
  });

const openWord = (target: PhoneTarget): NonNullable<PhoneNotice["open"]> =>
  target.kind === "page" ? "openNote" : "open";

/** The row's first action from its target alone: Open where the phone shows it, pending while loading, else computer-only. */
const openAction = (record: NoticeRecord, list: WorkspaceList): NoticeAction => {
  const target = phoneTarget(record, list);
  if (target) return { kind: "open", target, readFailed: false };
  return isWorkspacePendingForTarget(record, list) ? { kind: "pending" } : { kind: "elsewhere" };
};

/**
 * The row for a Notice from the server. It shows the title and body the phone's scope sent, as plain text, and
 * nothing else of the Notice's words. `action` is its first action (`noticeAction`); without one, it opens its target.
 */
export function presentNotice(
  record: NoticeRecord,
  context: {
    readonly list: WorkspaceList;
    readonly currentWorkspaceId: string | null;
    readonly action?: NoticeAction;
    open(record: NoticeRecord, target: PhoneTarget): void;
    /** Reply on a mention whose message a read showed. The handler checks again before it goes. */
    reply?(record: NoticeRecord): void;
    /** Answer on an agent's question a read verified, which opens the row's answer. It checks again too. */
    answer?(record: NoticeRecord): void;
    /** Try again on the read that would offer Reply or Answer. */
    retryTarget?(record: NoticeRecord): void;
  },
): PhoneNotice {
  const { reply, answer, retryTarget } = context;
  const given = context.action ?? openAction(record, context.list);
  const action =
    (given.kind === "reply" && !reply) || (given.kind === "answer" && !answer)
      ? openAction(record, context.list)
      : given;
  const workspace =
    context.list.status === "ready" &&
    record.workspaceId !== null &&
    record.workspaceId !== context.currentWorkspaceId
      ? listedWorkspace(context.list.workspaces, record.workspaceId)
      : undefined;
  return {
    id: `relay:${record.noticeId}`,
    relayId: record.noticeId,
    senderKind: record.senderKind,
    senderLabel: record.senderLabel,
    title: record.title,
    ...(record.body === "" ? {} : { body: record.body }),
    minutesAgo: 0,
    atMs: record.createdAtMs,
    read: record.readAtMs !== null,
    ...(workspace ? { folder: workspaceName(workspace) } : {}),
    ...(action.kind === "reply" && reply
      ? { open: "reply" as const, onOpen: () => reply(record) }
      : action.kind === "answer" && answer
        ? { open: "answer" as const, onOpen: () => answer(record) }
        : action.kind === "open"
          ? {
              open: openWord(action.target),
              onOpen: () => context.open(record, action.target),
              ...(action.readFailed && retryTarget
                ? { retryTarget: () => retryTarget(record) }
                : {}),
            }
          : action.kind === "pending"
            ? {}
            : { elsewhere: true }),
    // A wake waits for a computer: the phone offers it no swipe and no Done, though its scope leaves wakes out.
    dismissible: record.kind !== "automation-wake",
    ...(record.kind === "automation-failed" ? { failed: true } : {}),
  };
}
