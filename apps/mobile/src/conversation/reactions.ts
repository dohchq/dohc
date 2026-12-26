import { emojiKey, unfinished, type OutboxState } from "../server/outbox";
import type { ChatReaction } from "../server/workspaceReads";
import type { OutboxRecord } from "./conversationWrites";
import { localMark, localState, type OutboxScope } from "./outboxMessages";
import type { Message, Reaction, ReactionMark } from "./types";

// A message's reactions as the phone shows them: the server's, with this phone's own reactions over them in the order
// they were made. Each reaction the phone keeps says the state it should end in, so the latest one for an emoji wins,
// and a repeated tap is never a toggle on the wire. A refused one, or one whose message is gone, changes nothing, so
// the server's state shows again, and it stays listed with what can be done.

/**
 * The server's reactions to a message, one per emoji in the order first given, with the account's own marked and who
 * reacted named once each.
 */
export function confirmedReactions(
  reactions: readonly ChatReaction[],
  accountId: string,
): Reaction[] {
  const byEmoji = new Map<string, { count: number; mine: boolean; authors: Map<string, string> }>();
  for (const reaction of reactions) {
    const emoji = emojiKey(reaction.emoji);
    let entry = byEmoji.get(emoji);
    if (!entry) {
      entry = { count: 0, mine: false, authors: new Map() };
      byEmoji.set(emoji, entry);
    }
    entry.count += 1;
    entry.mine ||= reaction.authorKind === "human" && reaction.authorId === accountId;
    const name = reaction.authorName.trim();
    const actor = `${reaction.authorKind}:${reaction.authorId}`;
    if (name !== "" && !entry.authors.has(actor)) entry.authors.set(actor, name);
  }
  return [...byEmoji].map(([emoji, { count, mine, authors }]) => ({
    emoji,
    count,
    ...(mine ? { mine } : {}),
    ...(authors.size > 0 ? { authors: [...authors.values()] } : {}),
  }));
}

/** The account's reactions in one workspace that the outbox keeps, by message, each oldest first. */
export function reactionRecords(
  state: OutboxState,
  scope: OutboxScope & { readonly workspaceId: string },
): ReadonlyMap<string, readonly OutboxRecord[]> {
  const byMessage = new Map<string, OutboxRecord[]>();
  for (const record of state.records) {
    if (
      record.origin !== scope.origin ||
      record.accountId !== scope.accountId ||
      record.workspaceId !== scope.workspaceId ||
      record.write.operation !== "react"
    )
      continue;
    const { messageId } = record.write.args;
    byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), record]);
  }
  return byMessage;
}

export interface MessageReactions {
  readonly reactions: readonly Reaction[];
  /** Reactions that need the person: withheld, still sending, refused, missing, or saved but unconfirmed. */
  readonly marks: readonly ReactionMark[];
  /**
   * Each emoji whose reaction isn't settled: the record a tap cancels, one no request has carried that leaves the
   * server's state as the tap asks, or null while the emoji takes no tap.
   */
  readonly waiting: Readonly<Record<string, string | null>>;
}

/**
 * The server's reactions with `records`, this phone's reactions to the same message, over them. A reaction the server
 * saved still counts until a read shows it, when the outbox hands it off, so the count never jumps back meanwhile.
 * One in `unconfirmed`, which a read since it was saved shows otherwise, stays pending and needs the person. Other
 * people's reactions always count: only the account's own one changes.
 */
export function withLocalReactions(
  confirmed: readonly Reaction[],
  records: readonly OutboxRecord[],
  messageId: string,
  unconfirmed: readonly string[] = [],
): MessageReactions {
  const latest = new Map<string, { readonly mine: boolean; readonly pending: boolean }>();
  const marks: ReactionMark[] = [];
  const waiting: Record<string, string | null> = {};
  for (const record of records) {
    if (record.write.operation !== "react" || record.write.args.messageId !== messageId) continue;
    const emoji = emojiKey(record.write.args.emoji);
    const state = localState(record);
    const doubted = state.kind === "saved" && unconfirmed.includes(record.operationId);
    if (unfinished(record)) {
      const mine = confirmed.some(
        (reaction) => emojiKey(reaction.emoji) === emoji && reaction.mine,
      );
      const cancels =
        record.stage === "queued" &&
        !record.attempted &&
        !record.withheld &&
        mine !== (record.write.args.state === "added");
      waiting[emoji] = cancels ? record.operationId : null;
    }
    if (
      state.kind === "refused" ||
      state.kind === "missing" ||
      state.kind === "withheld" ||
      state.kind === "held" ||
      state.kind === "stalled" ||
      doubted
    )
      marks.push({ emoji, state: record.write.args.state, mark: localMark(record) });
    if (state.kind === "refused" || state.kind === "missing") continue;
    latest.set(emoji, {
      mine: record.write.args.state === "added",
      pending: state.kind !== "saved" || doubted,
    });
  }
  const reactions: Reaction[] = [];
  const seen = new Set<string>();
  // A removal that isn't settled keeps its chip, at no reactions and pending, so it still shows it's on its way.
  const shown = (
    emoji: string,
    others: number,
    local: { mine: boolean; pending: boolean },
    authors?: readonly string[],
  ) => {
    const count = others + (local.mine ? 1 : 0);
    if (count > 0 || local.pending)
      reactions.push({
        emoji,
        count,
        ...(local.mine ? { mine: true } : {}),
        ...(local.pending ? { pending: true } : {}),
        ...(authors?.length ? { authors } : {}),
      });
  };
  for (const reaction of confirmed) {
    const emoji = emojiKey(reaction.emoji);
    seen.add(emoji);
    const local = latest.get(emoji);
    if (local) shown(emoji, reaction.count - (reaction.mine ? 1 : 0), local, reaction.authors);
    else reactions.push(reaction);
  }
  for (const [emoji, local] of latest) if (!seen.has(emoji)) shown(emoji, 0, local);
  return { reactions, marks, waiting };
}

/** `message` with `confirmed`, the server's reactions to it, and this phone's `records` over them. */
export function withReactions(
  message: Message,
  confirmed: readonly Reaction[],
  records: readonly OutboxRecord[] = [],
  unconfirmed: readonly string[] = [],
): Message {
  const shown = withLocalReactions(confirmed, records, message.id, unconfirmed);
  return {
    ...message,
    reactions: shown.reactions,
    ...(shown.marks.length > 0 ? { reactionMarks: shown.marks } : {}),
    ...(Object.keys(shown.waiting).length > 0 ? { reactionsWaiting: shown.waiting } : {}),
  };
}

/** The record a tap on `emoji` cancels, null while the emoji takes no tap, or undefined when none waits. */
export const reactionWait = (message: Message, emoji: string) =>
  message.reactionsWaiting?.[emojiKey(emoji)];

/** The state a tap on `emoji` asks for: removed when the account's reaction shows, else added. */
export function nextReaction(
  reactions: readonly Reaction[] | undefined,
  emoji: string,
): "added" | "removed" {
  const key = emojiKey(emoji);
  return reactions?.some((reaction) => emojiKey(reaction.emoji) === key && reaction.mine)
    ? "removed"
    : "added";
}
