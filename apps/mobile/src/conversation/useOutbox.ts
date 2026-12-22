import { chatWords } from "@dohc/interface-words/notices";
import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";
import { confirm } from "../confirm";
import { haptics } from "../haptics";
import { copyText } from "../copy";
import type { DiscardTarget, OutboxState } from "../server/outbox";
import {
  createConversationWrites,
  type ConversationWrites,
  type WriteOutbox,
} from "./conversationWrites";
import type { AnswerPlace } from "@dohc/workspace-contracts/conversation";
import { answerWrite } from "./decisionAnswers";
import { maySend, type OutboxScope } from "./outboxMessages";
import { nextReaction, reactionWait } from "./reactions";
import type { LocalMark, Message } from "./types";

const never = () => () => undefined;
const warning = (mark: LocalMark) =>
  maySend(mark) && (mark.attempted ? chatWords.maySend : chatWords.mayStillSend);
const nothing = () => null;

/** The outbox's state, following each change, or null without an outbox. */
export function useOutboxState(outbox: WriteOutbox | null): OutboxState | null {
  return useSyncExternalStore<OutboxState | null>(
    outbox?.subscribe ?? never,
    outbox?.state ?? nothing,
  );
}

/** Long enough for a row to mount, short enough that one scrolled to later doesn't count as just sent. */
const JUST_SENT_MS = 600;

/** The messages this phone sent a moment ago, by ID. A row takes its own out as it mounts, so it rises once. */
export type JustSent = Pick<Set<string>, "has" | "delete">;

/**
 * The messages the outbox keeps while the screen is open, each for a moment after it's kept. One already there when
 * the outbox or the screen opens isn't among them, nor is one kept withheld.
 */
export function useJustSent(outbox: WriteOutbox | null): JustSent {
  const [sent] = useState(() => new Set<string>());
  useLayoutEffect(() => {
    if (!outbox) return;
    let before = outbox.state();
    return outbox.subscribe(() => {
      const now = outbox.state();
      if (before.status === "ready" && now.records !== before.records) {
        const known = new Set(before.records.map((record) => record.operationId));
        for (const { operationId, messageId, withheld } of now.records) {
          if (messageId === null || withheld || known.has(operationId)) continue;
          sent.add(messageId);
          setTimeout(() => sent.delete(messageId), JUST_SENT_MS);
        }
      }
      before = now;
    });
  }, [outbox, sent]);
  return sent;
}

/**
 * A conversation's write controller, made again when its outbox or scope changes. `isCurrent` must say whether
 * the screen still shows the account and workspace it was made for.
 */
export function useConversationWrites(
  outbox: WriteOutbox | null,
  isCurrent: () => boolean,
  paused?: () => boolean,
): ConversationWrites {
  return useMemo(
    () => createConversationWrites({ outbox, isCurrent, paused }),
    [outbox, isCurrent, paused],
  );
}

/** What a message only this phone has offers: Send on a withheld one, Copy, and Discard. */
export interface LocalActions {
  /** Every action waits, as while a Sign out's delete is owed. */
  readonly blocked: boolean;
  /** A failed Send or Discard, by operation, shown under its message. */
  readonly problems: ReadonlyMap<string, string>;
  send(mark: LocalMark): void;
  discard(mark: LocalMark): void;
  /** Discards a reaction this phone keeps, asking first as for a message. */
  discardReaction(mark: LocalMark): void;
  /** Discards a record that can't be read, by its handle from the outbox's state. */
  discardUnreadable(handle: string): void;
  copy(mark: LocalMark): void;
}

/** Failures shown in place, by key, with a setter that clears one with null. */
function useProblems() {
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(new Map());
  const setProblem = useCallback((key: string, text: string | null) => {
    setProblems((previous) => {
      if (text === null && !previous.has(key)) return previous;
      const next = new Map(previous);
      if (text === null) next.delete(key);
      else next.set(key, text);
      return next;
    });
  }, []);
  return [problems, setProblem] as const;
}

export function useLocalActions(writes: ConversationWrites, blocked: boolean): LocalActions {
  const [problems, setProblem] = useProblems();

  const send = useCallback(
    (mark: LocalMark) => {
      setProblem(mark.operationId, null);
      void writes.retry(mark.operationId).then((outcome) => {
        if (outcome.kind !== "not-kept") return;
        haptics.refused();
        setProblem(mark.operationId, chatWords.notKept);
        AccessibilityInfo.announceForAccessibility(chatWords.notKept);
      });
    },
    [writes, setProblem],
  );

  // Discard asks first. It warns that a message may still send when a request may have reached the server unsettled,
  // and for a record that can't be read, whose state can't be known.
  const confirmDiscard = useCallback(
    (
      key: string,
      target: DiscardTarget,
      warn: string | false,
      title: string = chatWords.discardTitle,
    ) => {
      void (async () => {
        const chosen = await confirm({
          title,
          ...(warn ? { message: warn } : {}),
          confirm: chatWords.discard,
          destructive: true,
        });
        if (!chosen) return;
        setProblem(key, null);
        const outcome = await writes.discard(target);
        const text =
          outcome.kind === "failed"
            ? chatWords.discardFailed
            : outcome.kind === "may-send"
              ? chatWords.discardNotKept
              : outcome.kind === "has-replies" && chatWords.discardRepliesFirst;
        if (!text) return;
        setProblem(key, text);
        AccessibilityInfo.announceForAccessibility(text);
      })();
    },
    [writes, setProblem],
  );

  return useMemo(
    () => ({
      blocked,
      problems,
      send,
      discard: (mark: LocalMark) =>
        confirmDiscard(
          mark.operationId,
          { kind: "record", operationId: mark.operationId },
          warning(mark),
        ),
      discardReaction: (mark: LocalMark) =>
        confirmDiscard(
          mark.operationId,
          { kind: "record", operationId: mark.operationId },
          warning(mark),
          chatWords.discardReactionTitle,
        ),
      discardUnreadable: (handle: string) =>
        confirmDiscard(handle, { kind: "unreadable", handle }, chatWords.maySend),
      copy: (mark: LocalMark) => copyText(mark.body),
    }),
    [blocked, problems, send, confirmDiscard],
  );
}

/** Reactions to a conversation's messages, and a failure to keep one, shown under its message. */
export interface ReactActions {
  /**
   * Taps `emoji` on a message the server has: it asks for the state the tap should end in, from what shows, or
   * cancels the emoji's reaction no request has carried. An emoji whose reaction is on its way takes none. Resolves
   * true once the phone keeps a reaction it adds, and false for one it removes, cancels or can't keep.
   */
  react(message: Message, emoji: string): Promise<boolean>;
  /** By message. */
  readonly problems: ReadonlyMap<string, string>;
}

/** `scope`: the account and workspace the reactions are in, or null while no workspace is open. */
export function useReact(
  writes: ConversationWrites,
  scope: (OutboxScope & { readonly workspaceId: string }) | null,
): ReactActions {
  const [problems, setProblem] = useProblems();
  const react = useCallback(
    async (message: Message, emoji: string) => {
      const { threadId } = message;
      if (scope === null || !threadId || message.local) return false;
      setProblem(message.id, null);
      const next = nextReaction(message.reactions, emoji);
      const cancels = reactionWait(message, emoji) ?? null;
      const target = { messageId: message.id, threadId };
      const outcome = await writes.react(scope, target, emoji, next, cancels);
      if (outcome.kind === "kept") haptics.tick();
      if (outcome.kind === "not-kept") {
        haptics.refused();
        setProblem(message.id, chatWords.reactionNotKept);
        AccessibilityInfo.announceForAccessibility(chatWords.reactionNotKept);
      }
      return outcome.kind === "kept" && next === "added" && cancels === null;
    },
    [writes, scope, setProblem],
  );
  return useMemo(() => ({ react, problems }), [react, problems]);
}

/** A question's or poll's answers, as a message's card offers them. */
export interface AnswerActions {
  /** Every answer waits, as while a Sign out's delete is owed. */
  readonly blocked: boolean;
  /** A choice the outbox couldn't keep, by question, shown under its card. */
  readonly problems: ReadonlyMap<string, string>;
  /** Sends a poll's choice as its answer; resolves false when nothing was kept. */
  choose(message: Message, option: string): Promise<boolean> | void;
  /** Sends a free-form answer to a poll without picking a preset choice; resolves false when nothing was kept. */
  answerFreeForm?(message: Message, body: string): Promise<boolean> | void;
  /** Declines an open poll; resolves false when nothing was kept. */
  decline?(message: Message): Promise<boolean> | void;
  /** Starts a reply that answers a question without choices, in the composer. */
  answer(message: Message): void;
}

/** Sends a poll's answer through the conversation's writes, in `workspaceId`, or nothing while no workspace is open. */
export function useChoose(writes: ConversationWrites, workspaceId: string | null) {
  const [problems, setProblem] = useProblems();
  const send = useCallback(
    async (place: AnswerPlace, questionId: string, body: string, option?: string) => {
      const write = answerWrite(place, questionId, body, option);
      if (workspaceId === null || write === null) return false;
      setProblem(questionId, null);
      const outcome = await writes.submit(workspaceId, write);
      if (outcome.kind === "kept") haptics.landed();
      if (outcome.kind === "not-kept") {
        haptics.refused();
        setProblem(questionId, chatWords.notKept);
        AccessibilityInfo.announceForAccessibility(chatWords.notKept);
      }
      return outcome.kind === "kept" || outcome.kind === "withheld";
    },
    [writes, workspaceId, setProblem],
  );
  const choose = useCallback(
    (place: AnswerPlace, questionId: string, option: string) =>
      send(place, questionId, option, option),
    [send],
  );
  const answerFreeForm = useCallback(
    (place: AnswerPlace, questionId: string, body: string) => send(place, questionId, body),
    [send],
  );
  const decline = useCallback(
    (place: AnswerPlace, questionId: string) => send(place, questionId, chatWords.declineBody),
    [send],
  );
  return useMemo(
    () => ({ choose, answerFreeForm, decline, problems }),
    [choose, answerFreeForm, decline, problems],
  );
}
