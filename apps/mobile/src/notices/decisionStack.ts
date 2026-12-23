import type { OpenQuestion } from "@dohc/workspace-contracts/phone-reads";
import type { OutboxRecord } from "../conversation/conversationWrites";
import type { PollDraftStore } from "../conversation/pollDrafts";
import type { OpenQuestionStore } from "../server/openQuestions";
import { rereadSaved, type NoticeEditor } from "./noticeAnswers";
import {
  shownQuestion,
  targetKey,
  verifiedQuestion,
  type MessageTarget,
  type NoticeTargets,
  type ShownQuestion,
  type TargetRead,
  type VerifiedQuestion,
} from "./noticeWrites";

// The open questions the account's own agents asked, answered one after another. The server's list only names them:
// the one on top and the one after it have their threads read, and the top one shows only once its read shows that exact
// message. One already answered elsewhere is passed over. An answer leaves the stack once the outbox keeps it, and comes
// back if it isn't sent. Skipping keeps the question, and its draft, for later. Nothing here marks a Notice or a thread
// read by opening.
//
// It's all clear only when a list read since the last answer was sent names nothing else, and no question is skipped,
// on its way, unsent or unread.

/** How long an answered question stays in sight before the next takes its place. */
export const LANDS_MS = 380;

/** A question's name in the stack, its editor and its draft. */
export const questionId = (question: {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly messageId: string;
}) => JSON.stringify([question.workspaceId, question.threadId, question.messageId]);

/**
 * Where a question stands, by this phone's answers to it and the latest read of its thread:
 * - `sending`: an answer is on its way;
 * - `unsent`: one needs the person, to send or discard it;
 * - `done`: an answer is saved, another won, or a current read no longer shows it open;
 * - `open`, `reading`, `unread`: it takes an answer, its read is under way, or its read failed.
 */
export type Standing = "sending" | "unsent" | "done" | "open" | "reading" | "unread";

export function standingOf(
  target: MessageTarget,
  read: TargetRead | undefined,
  answers: readonly OutboxRecord[],
): Standing {
  const settled = (record: OutboxRecord) =>
    record.stage === "saved" ||
    (record.result?.kind === "refused" && record.result.reason === "already answered");
  if (answers.some(settled)) return "done";
  if (answers.some((record) => record.stage === "refused" || record.withheld || record.held))
    return "unsent";
  if (answers.length > 0) return "sending";
  if (read === undefined || read.kind === "reading") return "reading";
  if (read.kind === "failed") return "unread";
  return verifiedQuestion(target, read) ? "open" : "done";
}

export type StackQuestion = MessageTarget & {
  readonly id: string;
  readonly askedAtMs: number;
};

export type StackView =
  | {
      readonly kind: "question";
      readonly question: StackQuestion;
      readonly standing: Standing;
      /** The question as a current read shows it, in any state. */
      readonly shown: ShownQuestion | null;
      readonly verified: VerifiedQuestion | null;
      readonly answers: readonly OutboxRecord[];
      /** Another waits under it. */
      readonly more: boolean;
    }
  | {
      /** No question is left to show, for the reasons these give. */
      readonly kind: "rest";
      readonly skipped: number;
      readonly sending: number;
      /** `checking`: the list is being read again. `cut`: the server has, or may have, more than it lists. */
      readonly list: "checking" | "failed" | "cut" | "whole";
    };

/** The person has nothing left to answer, as far as the server and this phone know. */
export const allClear = (view: StackView) =>
  view.kind === "rest" && view.skipped === 0 && view.sending === 0 && view.list === "whole";

export interface DecisionStack {
  /** A new object at each change. */
  state(): StackView;
  subscribe(listener: () => void): () => void;
  /** Puts the top question aside, with its draft. */
  skip(): void;
  /** Brings every skipped question back. */
  unskip(): void;
  /** Reads what failed again: the top question's thread, or the list. */
  retry(): void;
  /** Judges every question again, as when a workspace shows or hides. */
  refresh(): void;
  /** The question `id` names, as the latest list and read verify it now, or null. */
  verify(id: string): VerifiedQuestion | null;
  /** Follows its sources until the returned function is called. */
  start(): () => void;
}

export function createDecisionStack(options: {
  readonly list: OpenQuestionStore;
  readonly targets: NoticeTargets;
  readonly outbox: { subscribe(listener: () => void): () => void };
  /** This phone's answers to the question, from the outbox now. */
  answers(target: MessageTarget): readonly OutboxRecord[];
  /** Whether the phone shows and can open the workspace now. */
  shows(workspaceId: string): boolean;
  readonly editor: () => Pick<NoticeEditor, "open" | "close" | "state">;
  readonly drafts: Pick<PollDraftStore, "get">;
  /** An answer to the question was saved, by this phone or before it. */
  onDone?(target: MessageTarget): void;
  readonly landsMs?: number;
}): DecisionStack {
  const { list, targets, outbox, answers, shows, drafts } = options;
  const landsMs = options.landsMs ?? LANDS_MS;
  const listeners = new Set<() => void>();
  /** Every question met since it started, in the order it shows them. */
  const met = new Map<string, StackQuestion>();
  const skipped = new Set<string>();
  /** The list each done question was last on. A later list that still names it has it judged again. */
  const done = new Map<string, number>();
  /** The list that last dropped the question the person is answering, whose thread was read again for it. */
  let dropped = 0;
  const reread = new Set<string>();
  const counted = new Set<string>();
  let top: string | null = null;
  let landing: { readonly id: string; readonly timer: ReturnType<typeof setTimeout> } | null = null;
  /** The list read that holds every answer saved here. */
  let needs = 1;
  let view: StackView = { kind: "rest", skipped: 0, sending: 0, list: "checking" };
  let running = false;
  let settling = false;
  let again = false;

  const judge = (question: StackQuestion) =>
    standingOf(question, targets.state().get(targetKey(question)), answers(question));
  const drafted = (id: string) => {
    const draft = drafts.get(id);
    return draft !== undefined && (draft.otherText.trim() !== "" || draft.selection !== null);
  };

  /** Reads the list and the outbox into `met` and `done`. */
  function follow() {
    const now = list.state();
    const listed = new Set<string>();
    if (now.asOf > 0)
      for (const question of now.questions) {
        if (!shows(question.workspaceId)) continue;
        const id = questionId(question);
        listed.add(id);
        if (!met.has(id)) met.set(id, toStack(question, id));
      }
    for (const [id, question] of met) {
      const standing = judge(question);
      for (const record of answers(question))
        if (record.stage === "saved" && !counted.has(record.operationId)) {
          counted.add(record.operationId);
          options.onDone?.(question);
          needs = list.reread();
        }
      if (standing === "sending" || standing === "unsent") {
        done.delete(id);
        continue;
      }
      // One the person has begun to answer stays when another answer wins, so they see why theirs can't go.
      const begun = id === top && !skipped.has(id) && answers(question).length === 0 && drafted(id);
      if (standing === "done") {
        if (begun) done.delete(id);
        else done.set(id, now.asOf);
      } else if (now.asOf === 0) {
        // No list yet, as on return from a chat opened over the stack: it says nothing of what it lacks.
      } else if (listed.has(id)) {
        if ((done.get(id) ?? Infinity) < now.asOf) done.delete(id);
      } else if (!begun) done.set(id, now.asOf);
      else if (dropped !== now.asOf) {
        dropped = now.asOf;
        targets.retry(question);
      }
    }
  }

  /** Keeps the answered question in sight a moment, when its answer has just gone. */
  function land() {
    if (landing || landsMs === 0 || view.kind !== "question" || view.question.id !== top) return;
    const now = judge(view.question);
    const went = now === "sending" || (now === "done" && answers(view.question).length > 0);
    if (!went || view.standing === "sending" || view.standing === "done") return;
    const timer = setTimeout(() => {
      landing = null;
      update();
    }, landsMs);
    landing = { id: view.question.id, timer };
  }

  function settle() {
    follow();
    land();
    const waiting = [...met.values()].filter(
      ({ id, workspaceId }) =>
        !done.has(id) &&
        !skipped.has(id) &&
        shows(workspaceId) &&
        judge(met.get(id)!) !== "sending",
    );
    const held = landing ? met.get(landing.id) : undefined;
    if (!held && !waiting.some(({ id }) => id === top)) {
      const order = [...met.keys()];
      const from = top === null ? -1 : order.indexOf(top);
      top = (waiting.find(({ id }) => order.indexOf(id) > from) ?? waiting[0])?.id ?? null;
    }
    const question = held ?? (top === null ? undefined : met.get(top));
    const next = waiting[waiting.findIndex(({ id }) => id === question?.id) + 1] ?? waiting[0];
    const under = next && next.id !== question?.id ? next : undefined;
    // A saved answer's thread is read once more, so the outbox can hand it off.
    const saved = [...met.values()].filter((each) =>
      answers(each).some((record) => record.stage === "saved"),
    );
    targets.want([question, under, ...saved].filter((each) => each !== undefined));
    rereadSaved(saved, answers, targets.retry, reread);

    if (question) {
      const read = targets.state().get(targetKey(question));
      const standing = judge(question);
      const editor = options.editor();
      if (standing === "open" && !held && editor.state()?.noticeId !== question.id)
        editor.open(question.id);
      view = {
        kind: "question",
        question,
        standing,
        shown: shownQuestion(question, read),
        verified: verifiedQuestion(question, read),
        answers: answers(question),
        more: under !== undefined,
      };
    } else {
      options.editor().close();
      const now = list.state();
      const left = [...met.values()];
      view = {
        kind: "rest",
        skipped: left.filter(({ id }) => skipped.has(id) && !done.has(id)).length,
        sending: left.filter((each) => judge(each) === "sending").length,
        list:
          now.problem !== null || now.unsupported
            ? "failed"
            : !now.confirmed || now.asOf < needs
              ? "checking"
              : now.truncated
                ? "cut"
                : "whole",
      };
    }
    for (const listener of listeners) listener();
  }

  /** Settles until nothing it started changed what it reads: a read or an editor can answer at once. */
  function update() {
    if (!running) return;
    again = true;
    if (settling) return;
    settling = true;
    try {
      for (let turns = 0; again && turns < 20; turns += 1) {
        again = false;
        settle();
      }
    } finally {
      settling = false;
    }
  }

  const stopLanding = () => {
    if (landing) clearTimeout(landing.timer);
    landing = null;
  };

  return {
    state: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    skip() {
      if (view.kind !== "question") return;
      stopLanding();
      skipped.add(view.question.id);
      update();
    },
    unskip() {
      skipped.clear();
      top = null;
      update();
    },
    retry() {
      if (view.kind === "question") targets.retry(view.question);
      else needs = list.reread();
      update();
    },
    refresh: update,
    verify(id) {
      const question = met.get(id);
      return question && shows(question.workspaceId)
        ? verifiedQuestion(question, targets.state().get(targetKey(question)))
        : null;
    },
    start() {
      running = true;
      const release = list.want();
      const stops = [list.subscribe(update), targets.subscribe(update), outbox.subscribe(update)];
      update();
      return () => {
        running = false;
        stopLanding();
        for (const stop of stops) stop();
        release();
        targets.stop();
      };
    },
  };
}

const toStack = (question: OpenQuestion, id: string): StackQuestion => ({
  id,
  workspaceId: question.workspaceId,
  threadId: question.threadId,
  messageId: question.messageId,
  askedAtMs: question.askedAtMs,
  answer: true,
});
