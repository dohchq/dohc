// The questions people and agents left for this person in one home, answered one after another. The sources only
// name them: a chat message that asked for a decision, or a question box a T3 Code thread waits on. Each card reads
// its own question.
//
// While the list is open, its card changes only when the person answers, skips or asks for the next one. A question
// answered elsewhere stays in place and says so, so a click never lands on a question that just took its place.

import type { WaitingAgentQuestion } from "../../../ipc/bridgeContract";

/** A chat message waiting for the person's decision. */
export type ChatQuestion = {
  readonly kind: "chat";
  readonly id: string;
  readonly threadId: string;
  readonly messageId: string;
  /** The chat the thread is in. Null for a chat on a file. */
  readonly channelId: string | null;
  /** The thread is a post, so an answer goes at its top level. */
  readonly post: boolean;
  readonly askedAtMs: number;
};

/** A T3 Code thread waiting on the person: a canvas's thread widget, or an agent in a Room. */
export type ThreadQuestion = {
  readonly kind: "thread";
  readonly id: string;
  readonly source: WaitingAgentQuestion["source"];
  readonly title: string;
  /** Null for one only T3 Code can answer, such as an approval. */
  readonly requestId: string | null;
  readonly askedAtMs: number;
};

export type WaitingQuestion = ChatQuestion | ThreadQuestion;

/** What one source answered. What a part list leaves out may still be waiting. */
export type SourceRead<Question extends WaitingQuestion> = {
  readonly questions: readonly Question[];
  readonly whole: boolean;
};

export const chatQuestionId = (threadId: string, messageId: string) =>
  JSON.stringify(["chat", threadId, messageId]);

export const threadQuestionId = (waitingId: string) => JSON.stringify(["thread", waitingId]);

export type StackView = {
  /** The question on top, or null when none is left to show. */
  readonly card: WaitingQuestion | null;
  /** The card's question no longer waits: someone answered it elsewhere, or its thread moved on. */
  readonly ended: boolean;
  /** Every question that waits for the person, with the skipped ones. */
  readonly waiting: number;
  readonly pending: readonly WaitingQuestion[];
  readonly skipped: number;
  /** How many would come after this card. */
  readonly after: number;
  /** Questions that ended with the person's words unsent. They stay until the person has seen them. */
  readonly unsent: number;
  /** When to read T3 Code's list again, as its card found an ended question the list may be right about. */
  readonly recheckAt: number | null;
  /** A card found its question ended, and no list has borne that out yet. */
  readonly unsure: boolean;
  /** The answer just sent, for as long as the list stays on what came next. */
  readonly sent: { question: WaitingQuestion | null; words: string } | null;
};

export interface NeedsYouStack {
  view(): StackView;
  /** The question is on the list, waiting or ended. */
  holds(id: string): boolean;
  subscribe(listener: () => void): () => void;
  readChats(read: SourceRead<ChatQuestion>, recover?: readonly ChatQuestion[]): void;
  readThreads(read: SourceRead<ThreadQuestion>): void;
  open(inCanvas?: (question: WaitingQuestion) => boolean): void;
  /** The home changed which Rooms belong to its canvases. */
  canvasesChanged(): void;
  close(): void;
  /** The question took this person's answer. The next one takes its place. `sent` says what went where. */
  answered(id: string, sent: string, outcome?: "sent-only"): void;
  /**
   * The card found that its question ended, before its list says so. It stays on show until the person moves on.
   * Unless `surely`, a list that goes on naming it is believed after a while: an approval beside a question reads the
   * same as its end.
   */
  ended(id: string, surely: boolean): void;
  /** Keeps the question, and any answer begun, for later. */
  skip(id: string): void;
  /** Leaves a question that ended. */
  leave(id: string): void;
  unskip(): void;
}

/** Longer than main takes to look at every thread again, even after a look that failed. */
export const RECHECK_MS = 50_000;

export function createNeedsYouStack(options: {
  /** Whether the person has written part of an answer. */
  begun(id: string): boolean;
  /** The question surely no longer waits and isn't on show, so nothing needs its draft. */
  dropped?(id: string): void;
}): NeedsYouStack {
  const listeners = new Set<() => void>();
  /** Every question to show, in order: those that wait, and the ended ones someone still has to see. */
  let cards = new Map<string, WaitingQuestion>();
  /** The cards whose question ended. */
  const over = new Set<string>();
  /**
   * Answered or found ended here. A list may go on naming them for a while, but not past `until`. `reread` is set once
   * its source has answered since then.
   */
  const settled = new Map<
    string,
    { kind: WaitingQuestion["kind"]; until: number; reread?: boolean }
  >();
  const skipped = new Set<string>();
  let top: WaitingQuestion | null = null;
  let shown = false;
  let scope: ((question: WaitingQuestion) => boolean) | undefined;
  const included = (id: string) => !scope || scope(cards.get(id)!);
  const unskipHere = () => {
    for (const id of skipped) if (included(id)) skipped.delete(id);
  };
  /** Whether the person has opened the list. Until then nothing holds its place. */
  let met = false;
  let sent: StackView["sent"] = null;
  let view: StackView = {
    card: null,
    ended: false,
    waiting: 0,
    pending: [],
    skipped: 0,
    after: 0,
    unsent: 0,
    recheckAt: null,
    unsure: false,
    sent: null,
  };

  const publish = () => {
    const card = top;
    const unsure = [...settled.values()].filter(({ until }) => Number.isFinite(until));
    // A time that has come stays until its source answers, whatever else changes meanwhile.
    const recheckAt = Math.min(...unsure.filter((each) => !each.reread).map(({ until }) => until));
    view = {
      card,
      ended: card !== null && over.has(card.id),
      waiting: cards.size - over.size,
      pending: [...cards.values()].filter((each) => !over.has(each.id)),
      skipped: [...skipped].filter(included).length,
      after: [...cards.keys()].filter((id) => id !== card?.id && !skipped.has(id) && included(id))
        .length,
      unsent: [...over].filter(options.begun).length,
      recheckAt: Number.isFinite(recheckAt) ? recheckAt : null,
      unsure: unsure.length > 0,
      sent,
    };
    for (const listener of listeners) listener();
  };

  const drop = (id: string) => {
    // An approval hides a T3 Code question, which then reads as closed. Only an answer surely ends one, so its draft
    // stays in case it comes back.
    const surely = cards.get(id)?.kind === "chat" || settled.get(id)?.until === Infinity;
    cards.delete(id);
    over.delete(id);
    skipped.delete(id);
    if (surely) options.dropped?.(id);
  };
  const end = (id: string) => {
    over.add(id);
    // Skipped for later, but there's no answering it later.
    skipped.delete(id);
  };

  /** Goes on to the next question after the card, then from the start. */
  const next = () => {
    const left = top;
    const order = [...cards.keys()];
    const from = left ? order.indexOf(left.id) : -1;
    const id = [...order.slice(from + 1), ...order.slice(0, from + 1)].find(
      (each) => each !== left?.id && !skipped.has(each) && included(each),
    );
    top = id === undefined ? null : cards.get(id)!;
    // Skip keeps an ended question's words for later too.
    if (left && over.has(left.id) && !skipped.has(left.id)) drop(left.id);
  };

  function read(kind: WaitingQuestion["kind"], source: SourceRead<WaitingQuestion>) {
    const named = new Map(source.questions.map((each) => [each.id, each]));
    for (const [id, each] of settled) {
      const due = Date.now() >= each.until;
      // Once a list has let it go, naming it again means it waits again, as when an unlink is undone.
      if (named.has(id) && !due) named.delete(id);
      else if (each.kind !== kind) continue;
      else if (named.has(id) || source.whole) settled.delete(id);
      else if (due) each.reread = true;
    }
    for (const [id, question] of [...cards]) {
      const now = named.get(id);
      if (now) {
        cards.set(id, now);
        over.delete(id);
        named.delete(id);
      } else if (question.kind === kind && source.whole) {
        if (over.has(id)) continue;
        if (id === top?.id || options.begun(id)) end(id);
        else drop(id);
      }
    }
    // New ones wait behind those the person has already met, the oldest first.
    const oldest = (a: WaitingQuestion, b: WaitingQuestion) => a.askedAtMs - b.askedAtMs;
    for (const question of [...named.values()].sort(oldest)) cards.set(question.id, question);
    if (!met) {
      cards = new Map([...cards.values()].sort(oldest).map((each) => [each.id, each]));
      if (top && !over.has(top.id)) top = null;
    }
    if (top) top = cards.get(top.id)!;
    // A card nobody looks at gives way once it ended, unless it holds the person's words.
    if (!top || (!shown && over.has(top.id) && !options.begun(top.id))) next();
    publish();
  }

  return {
    view: () => view,
    holds: (id) => cards.has(id),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    readChats(source, recover = []) {
      // Treat saved drafts as if their questions were here before this read.
      // The complete list ends them without ever offering another send.
      if (source.whole) {
        for (const question of recover)
          if (!cards.has(question.id)) cards.set(question.id, question);
      }
      read("chat", source);
    },
    readThreads: (source) => read("thread", source),
    open(inCanvas) {
      shown = true;
      met = true;
      sent = null;
      scope = inCanvas;
      if (top && !included(top.id)) {
        if (over.has(top.id) && !options.begun(top.id)) drop(top.id);
        top = null;
      }
      if (!top) next();
      // With only skipped questions left, coming back means coming back to them.
      if (top === null) {
        unskipHere();
        next();
      }
      publish();
    },
    canvasesChanged() {
      if (!scope) return;
      if (!top) next();
      publish();
    },
    close() {
      shown = false;
      scope = undefined;
      sent = null;
      if (top && over.has(top.id) && !options.begun(top.id)) next();
      publish();
    },
    answered(id, words, outcome) {
      const question = cards.get(id);
      if (question) {
        // An answer that lands after the person moved on is no news about what they see now.
        // A saved reply can arrive second or lack confirmation of which reply won.
        if (shown && top?.id === id)
          sent = { question: outcome === "sent-only" ? null : question, words };
        settled.set(id, { kind: question.kind, until: Infinity });
        end(id);
        if (top?.id === id) next();
        else drop(id);
      }
      publish();
    },
    ended(id, surely) {
      const question = cards.get(id);
      if (!question || over.has(id)) return;
      settled.set(id, { kind: question.kind, until: surely ? Infinity : Date.now() + RECHECK_MS });
      end(id);
      publish();
    },
    skip(id) {
      if (top?.id !== id) return;
      if (!over.has(id) || options.begun(id)) skipped.add(id);
      sent = null;
      next();
      publish();
    },
    leave(id) {
      if (!over.has(id)) return;
      if (top?.id === id) {
        sent = null;
        next();
      } else drop(id);
      publish();
    },
    unskip() {
      unskipHere();
      sent = null;
      if (top === null) next();
      publish();
    },
  };
}
