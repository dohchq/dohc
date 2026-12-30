import {
  createConversationWrites,
  type ConversationWrites,
  type OutboxRecord,
  type SubmitOutcome,
  type WriteOutbox,
} from "../conversation/conversationWrites";
import type { AnswerDrafts } from "./answerDrafts";
import { questionId, questionRoute } from "./decisionStack";
import { answerPlace } from "@dohc/workspace-contracts/conversation";
import {
  answerRecords,
  answerWrite,
  decisionOf,
  type Asked,
} from "../conversation/decisionAnswers";
import { localMark, type OutboxScope } from "../conversation/outboxMessages";
import type { Decision, LocalMark } from "../conversation/types";
import type { LocalActions } from "../conversation/useOutbox";
import type { SignIn } from "../server/account";
import type { NoticeRecord } from "../server/notices";
import type { OutboxState } from "../server/outbox";
import {
  takesAnswer,
  type MessageTarget,
  type ShownQuestion,
  type VerifiedQuestion,
} from "./noticeWrites";
import type { NoticeAnswerView } from "./phoneNotice";

// An agent's question answered in its Notice's row. The editor is held above the recycled rows, one per sign-in, and
// shows at most one row's answer at a time. Each Answer press is a new visit with its own identity, so a
// controller from an earlier visit, a recycled row, or another sign-in asks the outbox nothing. Every write checks the
// sign-in, the visit, and that the latest list and read still verify the same question, and goes to the Notice's own
// workspace, never the open one. What the row shows of its answers comes from the outbox's records, whatever the list
// says now, so an answer queued for a workspace that later hides stays in sight, with Discard. The open answer's text
// follows its question across recycled rows, Notices and the thread.

const NO_RECORDS: readonly OutboxRecord[] = [];

/** This phone's answers in the account's outbox, by workspace and question. Unchanged questions share one empty list. */
export function answerLookup(state: OutboxState | null, scope: OutboxScope) {
  const byWorkspace = new Map<string, ReadonlyMap<string, readonly OutboxRecord[]>>();
  return (workspaceId: string, questionId: string): readonly OutboxRecord[] => {
    if (state === null) return NO_RECORDS;
    let answers = byWorkspace.get(workspaceId);
    if (!answers) {
      answers = answerRecords(state, { ...scope, workspaceId });
      byWorkspace.set(workspaceId, answers);
    }
    return answers.get(questionId) ?? NO_RECORDS;
  };
}

/**
 * The questions the account's answers name while the outbox holds them unsettled, in any workspace: on their way, or
 * waiting for the person, one that lost to another answer among them. Without its records, the outbox can't say.
 */
export function outstandingQuestions(
  state: OutboxState | null,
  scope: OutboxScope,
): readonly MessageTarget[] | "loading" | "failed" {
  if (state === null || state.status === "loading") return "loading";
  if (state.status !== "ready") return "failed";
  return state.records.flatMap(({ origin, accountId, workspaceId, write, stage }) => {
    if (origin !== scope.origin || accountId !== scope.accountId || stage === "saved") return [];
    if (write.operation !== "reply" || !write.args.resolves || write.args.threadId === null)
      return [];
    const { messageId } = write.args.resolves;
    return [{ workspaceId, threadId: write.args.threadId, messageId, answer: true as const }];
  });
}

/** The workspace and question an agent-run Notice names, whether or not the phone shows its workspace now. */
export function namedQuestion(
  record: NoticeRecord,
): { readonly workspaceId: string; readonly threadId: string; readonly messageId: string } | null {
  const { workspaceId, target } = record;
  if (record.kind !== "agent-run" || workspaceId === null) return null;
  if (target?.thread === undefined || target.message === undefined) return null;
  return { workspaceId, threadId: target.thread, messageId: target.message };
}

/** A question no current read shows, so only this phone's answers say where it stands. */
const unshown = (id: string, threadId: string): Asked => ({
  id,
  threadId,
  parentMessageId: null,
  decisionState: "open",
  options: [],
  optionDetails: [],
  chosenOption: null,
  resolvedByMessageId: null,
});

/**
 * Reads each question's thread again once this phone's answer to it is saved, so the reply shows and the outbox hands
 * the record off. An answer counts as read again only once a read of it started: one whose row no read wants now, as
 * after leaving Notices, is tried again at the outbox's next change, or read with its row when it shows again.
 */
export function rereadSaved(
  questions: readonly MessageTarget[],
  answers: (target: MessageTarget) => readonly OutboxRecord[],
  retry: (target: MessageTarget) => boolean,
  done: Set<string>,
): void {
  for (const target of questions)
    for (const saved of answers(target))
      if (saved.stage === "saved" && !done.has(saved.operationId) && retry(target))
        done.add(saved.operationId);
}

/**
 * Where the Notice's question stands, and this phone's answers that need the person, or null when the row has neither
 * a read that shows the question nor an answer of this phone's. `shown` is the read's question, null in a workspace
 * the phone no longer shows; the outbox's records alone then say Answering, Answered or that another answer won.
 */
export function answerSurface(
  shown: ShownQuestion | null,
  named: { readonly threadId: string; readonly messageId: string },
  answers: readonly OutboxRecord[],
): { readonly decision: Decision; readonly marks: readonly LocalMark[] } | null {
  if (!shown && answers.length === 0) return null;
  const asked = shown?.question ?? unshown(named.messageId, named.threadId);
  const decision = decisionOf(asked, answers, (id) => shown?.byId.get(id));
  if (!decision) return null;
  const marks = answers.filter((record) => record.stage !== "saved").map(localMark);
  return { decision, marks };
}

/**
 * The reply a read shows as the question's chosen answer, by its message ID, or null. Its wakes are the row's. A reply
 * of this phone's that lost is never the chosen one, and a reply the read doesn't show has no wakes to show.
 */
export function answerReply(shown: ShownQuestion | null): string | null {
  const question = shown?.question;
  const id = question?.decisionState === "resolved" ? question.resolvedByMessageId : null;
  return id !== null && id !== undefined && shown?.byId.has(id) === true ? id : null;
}

/**
 * What a Notice's row shows of its question and this phone's answers, with what its controls do, or null when it shows
 * neither. `shown` and `verified` come from the latest list, sign-in and read; `answers` from the outbox, whatever the
 * list says now. A new answer goes only while `verified` holds and the question takes one; Send on a withheld answer
 * only while `verified` holds; Discard always. An open answer keeps its question, as its visit verified it, and its text
 * through a failed read, with Send off until a read shows the question again, but only while `showing`.
 */
export function answerView(input: {
  readonly noticeId: string;
  readonly shown: ShownQuestion | null;
  readonly verified: VerifiedQuestion | null;
  /** The phone shows the Notice's workspace now, for the current sign-in. */
  readonly showing: boolean;
  readonly named: { readonly threadId: string; readonly messageId: string };
  readonly answers: readonly OutboxRecord[];
  readonly editor: NoticeEditor;
  /** The open visit, or null. */
  readonly visit: AnswerVisit | null;
  readonly actions: LocalActions;
  readonly open?: () => void;
}): NoticeAnswerView | null {
  const { noticeId, shown, verified, answers, editor, actions, open } = input;
  const visit = input.visit?.noticeId === noticeId ? input.visit : null;
  const held = shown ?? (visit && input.showing ? visit.question : null);
  const surface = answerSurface(held, input.named, answers);
  if (!surface) return null;
  const question = held?.question;
  return {
    question: question
      ? { id: question.id, authorName: question.authorName, body: question.body }
      : null,
    decision: surface.decision,
    marks: surface.marks,
    editing: visit?.number ?? null,
    current: shown !== null,
    answerable: verified !== null && takesAnswer(verified.question, answers),
    sendable: verified !== null,
    cancel: (cancelledText) => {
      if (visit) editor.cancel(visit, cancelledText);
    },
    ...(open ? { open } : {}),
    submit: (body, option) =>
      visit
        ? editor.submit(visit, body, option)
        : Promise.resolve<SubmitOutcome>({ kind: "stale" }),
    draft: () => (visit ? editor.draft(visit) : ""),
    keepDraft: (text) => {
      if (visit) editor.keepDraft(visit, text);
    },
    actions,
  };
}

/** One showing of a Notice's in-row answer. Each Answer press is another. */
export interface AnswerVisit {
  readonly noticeId: string;
  readonly target: MessageTarget;
  /** The question as the latest list and read verified it when the visit opened. */
  readonly question: ShownQuestion;
  /** Counts visits, so a late edit can never act on a new field. */
  readonly number: number;
}

export interface NoticeEditor {
  /** The open visit, or null. A new object at each change. */
  state(): AnswerVisit | null;
  subscribe(listener: () => void): () => void;
  /** Opens the row's answer, closing any other, when its question is verified and takes an answer now. */
  open(noticeId: string): boolean;
  /** Continue an open answer in its thread only while this visit still verifies it. */
  route(visit: AnswerVisit): ReturnType<typeof questionRoute> | null;
  /** Closes the row's answer, or whichever is open. */
  close(noticeId?: string): void;
  /** Close this visit. Only Cancel reply names text to discard. */
  cancel(visit: AnswerVisit, cancelledText?: string): void;
  /**
   * Answers the visit's question with `body`, or with a poll's `option`. One at a time per question, across visits, until
   * the outbox answers. A poll's visit closes once the outbox keeps the choice, or may keep it withheld, whose row then
   * offers Send. A free answer's stays open until its field cleared the text sent, so text typed meanwhile stays.
   */
  submit(visit: AnswerVisit, body: string, option?: string): Promise<SubmitOutcome>;
  /** Null while the open visit can't safely show a text field. Other visits get no text. */
  draft(visit: AnswerVisit): string | null;
  /** Keeps the open visit's text above the recycled rows. It draws nothing. */
  keepDraft(visit: AnswerVisit, text: string): void;
  /** Send and Discard on this phone's answers, whatever row they show in, for this sign-in only. */
  readonly recovery: ConversationWrites;
  /** Closes the visit and asks nothing more. */
  stop(): void;
}

const sameTarget = (a: MessageTarget, b: MessageTarget) =>
  a.workspaceId === b.workspaceId && a.threadId === b.threadId && a.messageId === b.messageId;

export function createNoticeEditor(options: {
  readonly signIn: Pick<SignIn, "isCurrent">;
  /** Free answers in ordinary Notices. Needs you manages its own fields, including poll choices. */
  readonly drafts?: AnswerDrafts | null;
  /** Where answers go. */
  readonly outbox: WriteOutbox;
  /** The question the Notice names, as the latest list, sign-in and read verify it now, or null. */
  verify(noticeId: string): VerifiedQuestion | null;
  /** This phone's answers to the question, from the outbox now. */
  answers(target: MessageTarget): readonly OutboxRecord[];
}): NoticeEditor {
  const { signIn, outbox, verify, answers, drafts } = options;
  const listeners = new Set<() => void>();
  let shown: {
    readonly visit: AnswerVisit;
    readonly writes: ConversationWrites;
    draft: string;
    textKey: string | null;
    readonly release: (() => void) | undefined;
  } | null = null;
  let visits = 0;
  let stopped = false;
  // The questions whose answer the outbox is keeping now. A visit closed and opened again meanwhile, or another Notice
  // naming the same question, sends no second answer: the first isn't in the outbox's records until it answers.
  const submitting = new Set<string>();

  const notify = () => {
    for (const listener of listeners) listener();
  };
  const close = (noticeId?: string) => {
    if (!shown || (noticeId !== undefined && shown.visit.noticeId !== noticeId)) return;
    shown.release?.();
    shown = null;
    notify();
  };
  // The list, read and sign-in still verify the question this visit opened for.
  const stillVerified = (visit: AnswerVisit) => {
    const now = verify(visit.noticeId);
    return now !== null && sameTarget(now.target, visit.target) ? now : null;
  };

  const editor: NoticeEditor = {
    state: () => shown?.visit ?? null,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    open(noticeId) {
      if (stopped || !signIn.isCurrent()) return false;
      const question = verify(noticeId);
      if (!question || !takesAnswer(question.question, answers(question.target))) return false;
      const textKey =
        drafts && !question.question.options.length ? questionId(question.target) : null;
      // A verified question keeps its visit through a slow or failed draft read.
      // Returning false would send Answer to the ordinary thread instead.
      close();
      visits += 1;
      const visit: AnswerVisit = { noticeId, target: question.target, question, number: visits };
      const writes = createConversationWrites({
        outbox,
        isCurrent: () =>
          !stopped && signIn.isCurrent() && shown?.visit === visit && stillVerified(visit) !== null,
      });
      shown = {
        visit,
        writes,
        draft: "",
        textKey,
        release: textKey ? drafts?.openField(textKey) : undefined,
      };
      notify();
      return true;
    },
    route(visit) {
      if (!drafts || shown?.visit !== visit || !signIn.isCurrent()) return null;
      const question = stillVerified(visit);
      if (!question || !takesAnswer(question.question, answers(visit.target))) return null;
      return questionRoute(visit.target, question, drafts);
    },
    close,
    cancel(visit, cancelledText) {
      if (shown?.visit !== visit) return;
      if (shown.textKey) {
        if (cancelledText) drafts?.cancelText(shown.textKey, cancelledText);
      } else if (shown.draft && submitting.has(questionId(visit.target))) {
        // With no shared store, closing this field would drop the only copy.
        return;
      }
      close();
    },
    async submit(visit, body, option) {
      const now = shown;
      if (!now || now.visit !== visit) return { kind: "stale" };
      const key = questionId(visit.target);
      if (submitting.has(key) || editor.draft(visit) === null) return { kind: "blocked" };
      const question = stillVerified(visit);
      if (!question || !takesAnswer(question.question, answers(visit.target)))
        return { kind: "blocked" };
      const asked = question.question;
      const isPoll = asked.options.length > 0;
      if (option !== undefined && !asked.options.includes(option)) return { kind: "blocked" };
      const place = answerPlace(asked, (id) => question.byId.get(id)?.parentMessageId, {
        post: question.post,
        beside: isPoll,
      });
      const write = answerWrite(place, asked.id, body, option);
      if (!write) return { kind: "blocked" };
      submitting.add(key);
      try {
        const send = () => now.writes.submit(visit.target.workspaceId, write);
        const outcome =
          drafts && now.textKey ? await drafts.submit(now.textKey, send, body) : await send();
        if (
          isPoll &&
          (outcome.kind === "kept" || outcome.kind === "withheld") &&
          shown?.visit === visit
        )
          close();
        return outcome;
      } finally {
        submitting.delete(key);
      }
    },
    draft(visit) {
      const now = shown;
      if (!now || now.visit !== visit) return "";
      return now.textKey && drafts ? drafts.text(now.textKey) : now.draft;
    },
    keepDraft(visit, text) {
      const now = shown;
      if (!now || now.visit !== visit || editor.draft(visit) === null) return;
      if (now.textKey) drafts?.set(now.textKey, { selection: null, otherText: text });
      else now.draft = text;
    },
    recovery: createConversationWrites({
      outbox,
      isCurrent: () => !stopped && signIn.isCurrent(),
    }),
    stop() {
      stopped = true;
      close();
    },
  };
  return editor;
}
