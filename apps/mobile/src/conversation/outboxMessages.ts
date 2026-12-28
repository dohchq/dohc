import { emojiKey, type OutboxPause, type OutboxState } from "../server/outbox";
import { groupForStream, type OutboxRecord } from "./conversationWrites";
import type { LocalMark, LocalState, ReactionMark } from "./types";

// The outbox's records as the phone shows them: in the conversation they were written to, until a read shows the
// message, and in Messages on this phone, for every record of the signed-in account. Only the account's own records
// show, by its server and account, and in a conversation only its workspace's and its stream's.

/** Whose records show. */
export interface OutboxScope {
  readonly origin: string;
  readonly accountId: string;
}

/**
 * A post, message or reply only this phone has, where it was written. `reply`: in a thread, or in a stream under the
 * outbox post or send it waits for.
 */
export interface LocalRow {
  /** The message the write makes, as the server will name it. */
  readonly messageId: string;
  readonly lane: "posts" | "chat" | "reply";
  readonly title?: string;
  readonly mark: LocalMark;
  /** A post or send a reply can wait for: neither refused nor missing. */
  readonly replyable: boolean;
  /** The thread a saved write's result names, where a reply to it goes, or null while none is known. */
  readonly threadId: string | null;
  /** A reply that waits for a post or send still here: the message that one makes. */
  readonly waitsFor?: string;
}

const owned = (record: OutboxRecord, scope: OutboxScope) =>
  record.origin === scope.origin && record.accountId === scope.accountId;

/** The message a record makes: the one the server named when it saved it, or the one derived from its operation. */
const messageOf = (record: OutboxRecord) =>
  record.result?.kind === "saved" && record.result.messageId !== null
    ? record.result.messageId
    : record.messageId;

/** Where a record stands, as its row shows it. A settled stage wins over withheld: Discard withholds before it deletes. */
export function localState(record: OutboxRecord): LocalState {
  if (record.result?.kind === "missing") return { kind: "missing" };
  if (record.result?.kind === "refused") return { kind: "refused", reason: record.result.reason };
  if (record.stage === "saved") return { kind: "saved", atMs: record.savedAtMs };
  if (record.withheld) return { kind: "withheld" };
  if (record.held) return { kind: "held" };
  if (record.stage === "stalled") return { kind: "stalled" };
  if (record.stage === "sending") return { kind: "sending" };
  return { kind: "waiting" };
}

const bodyOf = (record: OutboxRecord) =>
  record.write.operation === "react" ? record.write.args.emoji : record.write.args.body;

export const localMark = (record: OutboxRecord): LocalMark => ({
  operationId: record.operationId,
  ...(record.held === "quota" ? { storageFull: true } : {}),
  state: localState(record),
  attempted: record.attempted,
  body: bodyOf(record),
  ...(record.withheld && record.maySendOnReopen ? { maySendOnReopen: true } : {}),
});

/**
 * What a message only this phone has offers under it. A withheld one has Send and Discard; without `sendable`, as for
 * an answer whose Notice's workspace no longer shows on the phone, only Discard. One still sending for a long time,
 * refused, or whose chat is gone has Copy and Discard; none is sent again as another message. With `discardsPending`,
 * as in a Notice's row, one waiting or sending has Discard too, so an answer for a workspace the phone can no longer
 * open can always be taken back.
 */
export function localOffers(
  mark: LocalMark,
  options: { readonly sendable: boolean; readonly discardsPending: boolean },
): { readonly send: boolean; readonly copy: boolean; readonly discard: boolean } {
  const { state } = mark;
  const copy = ["held", "stalled", "refused", "missing"].includes(state.kind);
  const pending = options.discardsPending && (state.kind === "waiting" || state.kind === "sending");
  return {
    send: state.kind === "withheld" && options.sendable,
    copy,
    discard: state.kind === "withheld" || copy || pending,
  };
}

/**
 * The messages the outbox kept between two of its states, by ID. None while it was still reading its records, and not
 * one it keeps withheld, nor one it already held, as when a withheld one is sent again.
 */
export function keptSince(before: OutboxState, now: OutboxState): string[] {
  if (before.status !== "ready" || now.records === before.records) return [];
  const known = new Set(before.records.map((record) => record.operationId));
  return now.records.flatMap(({ operationId, messageId, withheld }) =>
    messageId === null || withheld || known.has(operationId) ? [] : [messageId],
  );
}

/** Unsettled, it may still send after Discard: a request may have reached the server, or may start first. */
export const maySend = (mark: LocalMark) =>
  mark.state.kind === "withheld"
    ? mark.attempted
    : mark.state.kind !== "saved" && mark.state.kind !== "refused" && mark.state.kind !== "missing";

/** The row of a record whose message a read doesn't show yet, or null. */
function row(
  record: OutboxRecord,
  lane: LocalRow["lane"],
  shown: ReadonlySet<string>,
): LocalRow | null {
  const messageId = messageOf(record);
  if (messageId === null || shown.has(messageId)) return null;
  const { write } = record;
  const mark = localMark(record);
  return {
    messageId,
    lane,
    ...(write.operation === "post" && write.args.title ? { title: write.args.title } : {}),
    mark,
    replyable:
      (write.operation === "post" || write.operation === "send") &&
      mark.state.kind !== "refused" &&
      mark.state.kind !== "missing",
    threadId: record.result?.kind === "saved" ? record.result.threadId : null,
  };
}

export const here = (record: OutboxRecord, scope: OutboxScope & { readonly workspaceId: string }) =>
  owned(record, scope) && record.workspaceId === scope.workspaceId;

/** Why the account's messages to a workspace, or to one stream or thread in it, wait, or null while none is held. */
export const heldPause = (
  state: OutboxState | null,
  scope: OutboxScope & { readonly workspaceId: string },
  targets?: readonly string[],
): OutboxPause | null => {
  const held = state?.records.flatMap((record) =>
    record.held && here(record, scope) && (!targets || targets.includes(record.target?.id ?? ""))
      ? [record.held]
      : [],
  );
  if (held?.includes("not-found")) return "not-found";
  return held?.includes("quota") ? "quota" : (held?.[0] ?? null);
};

/**
 * The account's posts and messages to one stream that its reads don't show yet, oldest first, each followed by the
 * replies that wait for it to name its thread. `shown` holds the IDs of the messages the stream's read shows: a record
 * whose message is among them is the server's row now, even before the outbox hands it off, so the message never
 * shows twice. A reply moves to its thread once the outbox gives it one.
 *
 * An answer to one of the stream's `questions` shows too, saved or not, until a read shows its reply and the outbox
 * hands it off. A stream's read holds no replies, so its saved receipt alone never takes the row away.
 */
export function streamRows(
  state: OutboxState,
  scope: OutboxScope & { readonly workspaceId: string },
  streamId: string,
  shown: ReadonlySet<string>,
  questions: ReadonlySet<string> = new Set(),
): LocalRow[] {
  const parents = new Map<string, string | null>();
  return state.records.flatMap((record): LocalRow[] => {
    if (!here(record, scope)) return [];
    const { write } = record;
    if (
      (write.operation === "send" && write.args.streamId === streamId) ||
      (write.operation === "post" && write.args.groupId === streamId)
    ) {
      parents.set(record.operationId, messageOf(record));
      const local = row(record, write.operation === "send" ? "chat" : "posts", shown);
      return local ? [local] : [];
    }
    // Records are in sequence order, so a reply comes after the post or send it waits for.
    if (
      write.operation === "reply" &&
      write.args.threadId === null &&
      record.dependsOn !== null &&
      parents.has(record.dependsOn)
    ) {
      const local = row(record, "reply", shown);
      const waitsFor = parents.get(record.dependsOn);
      return local ? [waitsFor ? { ...local, waitsFor } : local] : [];
    }
    if (
      write.operation === "reply" &&
      write.args.resolves !== undefined &&
      questions.has(write.args.resolves.messageId)
    ) {
      const local = row(record, "reply", shown);
      return local ? [local] : [];
    }
    return [];
  });
}

export function laneRows(
  rows: readonly LocalRow[],
  lane: "posts" | "chat",
  read: ReadonlyMap<string, "posts" | "chat">,
): LocalRow[] {
  const lanes = new Map<string, LocalRow["lane"]>([
    ...read,
    ...rows.map((row) => [row.messageId, row.lane] as const),
  ]);
  return rows.filter(
    (row) => (row.waitsFor === undefined ? row.lane : lanes.get(row.waitsFor)) !== otherLane(lane),
  );
}

const otherLane = (lane: "posts" | "chat") => (lane === "posts" ? "chat" : "posts");

/** The account's replies in one thread that its read doesn't show yet, oldest first. */
export function threadRows(
  state: OutboxState,
  scope: OutboxScope & { readonly workspaceId: string },
  threadId: string,
  shown: ReadonlySet<string>,
): LocalRow[] {
  return state.records.flatMap((record): LocalRow[] => {
    if (
      !here(record, scope) ||
      record.write.operation !== "reply" ||
      record.write.args.threadId !== threadId
    )
      return [];
    const local = row(record, "reply", shown);
    return local ? [local] : [];
  });
}

export function fileCommentRows(
  state: OutboxState,
  scope: OutboxScope & { readonly workspaceId: string },
  path: string,
  expectedObjectId: string | null,
  shownThreadIds: ReadonlySet<string>,
): LocalRow[] {
  return state.records.flatMap((record): LocalRow[] => {
    if (!here(record, scope) || record.write.operation !== "comment") return [];
    if (
      expectedObjectId !== null
        ? record.write.args.expectedObjectId !== expectedObjectId
        : record.write.args.path !== path
    )
      return [];
    const savedThread = record.result?.kind === "saved" ? record.result.threadId : null;
    if (savedThread !== null && shownThreadIds.has(savedThread)) return [];
    const local = row(record, "posts", new Set());
    return local ? [local] : [];
  });
}

/**
 * A record in Messages on this phone, with the stream it was written to when it names one, or for a reply or a
 * reaction, the thread it waits in once that's known.
 */
export interface RecoveryRow {
  readonly workspaceId: string;
  readonly streamId: string | null;
  readonly threadId: string | null;
  readonly filePath?: string | null;
  readonly mark: LocalMark;
  /** A saved reaction that a read since shows otherwise, shown with what it asks for and Discard. */
  readonly reaction?: ReactionMark;
}

/**
 * Every record of the account that isn't saved, and every saved reaction a read since shows otherwise, in any
 * workspace, with the handles of records that can't be read, whose account, workspace and text can't be known. Any
 * other saved record waits only for a read to show it, so it isn't listed.
 */
export function recoveryRows(
  state: OutboxState,
  scope: OutboxScope,
): { readonly rows: readonly RecoveryRow[]; readonly unreadable: readonly string[] } {
  const rows = state.records.flatMap((record): RecoveryRow[] => {
    if (!owned(record, scope)) return [];
    const { write } = record;
    const doubted =
      write.operation === "react" &&
      record.stage === "saved" &&
      state.unconfirmed.includes(record.operationId);
    if (record.stage === "saved" && !doubted) return [];
    const streamId =
      write.operation === "send"
        ? write.args.streamId
        : write.operation === "post"
          ? write.args.groupId
          : null;
    const threadId =
      streamId === null && record.target?.kind === "thread" ? record.target.id : null;
    const filePath = write.operation === "comment" ? write.args.path : null;
    const mark = localMark(record);
    return [
      {
        workspaceId: record.workspaceId,
        streamId,
        threadId,
        ...(filePath ? { filePath } : {}),
        mark,
        ...(doubted && write.operation === "react"
          ? { reaction: { emoji: emojiKey(write.args.emoji), state: write.args.state, mark } }
          : {}),
      },
    ];
  });
  return { rows, unreadable: state.unreadable };
}

/** The Chats rows holding a message, post or reply of the account's that won't send unless the person acts. */
export function unsentChats(
  state: OutboxState | null,
  scope: OutboxScope & { readonly workspaceId: string },
  groups: readonly {
    readonly id: string;
    readonly channelWireId?: string;
    readonly threadIds: readonly string[];
  }[],
): ReadonlySet<string> {
  const chats = new Set<string>();
  if (!state) return chats;
  const byOperation = new Map<string, OutboxRecord>();
  for (const record of state.records)
    if (here(record, scope)) byOperation.set(record.operationId, record);
  const chatOf = (record: OutboxRecord | undefined): string | null => {
    const write = record?.write;
    if (!write) return null;
    if (write.operation === "send") return groupForStream(groups, write.args.streamId)?.id ?? null;
    if (write.operation === "post") return groupForStream(groups, write.args.groupId)?.id ?? null;
    if (write.operation !== "reply") return null;
    const { threadId } = write.args;
    const found = threadId && groups.find((group) => group.threadIds.includes(threadId));
    return found ? found.id : chatOf(byOperation.get(record?.dependsOn ?? ""));
  };
  for (const record of byOperation.values()) {
    const state = localState(record);
    const needed =
      (state.kind === "withheld" && !record.attempted) ||
      state.kind === "missing" ||
      (state.kind === "refused" && state.reason !== "already answered");
    const chat = needed ? chatOf(record) : null;
    if (chat !== null) chats.add(chat);
  }
  return chats;
}
