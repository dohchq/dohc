import type { OutboxRecord } from "../conversation/conversationWrites";
import { stagedChoice, type PollDraft } from "../conversation/pollDrafts";
import type { OpenQuestionStore } from "../server/openQuestions";
import { threadRoute } from "../workspace/threadRoute";
import type { AnswerDrafts } from "./answerDrafts";
import type { NoticeEditor } from "./noticeAnswers";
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
// message. One a read shows answered is passed over, and so is one a later list drops. Local drafts never add a
// target to read or answer. An answer leaves the stack once the outbox
// keeps it, and comes back if it isn't sent. Skipping keeps the question, and its draft, for later. Nothing here marks a
// Notice or a thread read by opening.
//
// It's all clear only when a list read since the last answer was sent names nothing else, and no question is skipped,
// on its way, unsent, unread, or in a workspace the phone doesn't know to show. Answers the outbox still holds from an
// earlier visit count too.

/** How long an answered question stays in sight before the next takes its place. */
export const LANDS_MS = 380;

/** A question's name in the stack, its editor and its draft. */
export const questionId = (question: {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly messageId: string;
}) => JSON.stringify([question.workspaceId, question.threadId, question.messageId]);

/** What this phone's answers say of their question, or null when they leave it open. */
export function answersStand(
  answers: readonly OutboxRecord[],
): "saved" | "unsent" | "sending" | null {
  // One that wasn't sent still needs the person, though a later one was saved.
  if (answers.some((record) => record.stage === "refused" || record.withheld || record.held))
    return "unsent";
  if (answers.some((record) => record.stage !== "saved")) return "sending";
  return answers.length > 0 ? "saved" : null;
}

/**
 * Where a question stands, by this phone's answers to it and the latest read of its thread:
 * - `sending`: an answer is on its way;
 * - `unsent`: one needs the person: it wasn't sent, or another answer won;
 * - `done`: an answer is saved, or a current read shows it answered;
 * - `open`, `reading`: it takes an answer, or its read is under way;
 * - `unread`: its read failed, or doesn't show it.
 */
export type Standing = "sending" | "unsent" | "done" | "open" | "reading" | "unread";

export function standingOf(
  target: MessageTarget,
  read: TargetRead | undefined,
  answers: readonly OutboxRecord[],
): Standing {
  const stand = answersStand(answers);
  if (stand !== null) return stand === "saved" ? "done" : stand;
  if (read === undefined || read.kind === "reading") return "reading";
  const shown = shownQuestion(target, read);
  if (!shown) return "unread";
  return shown.question.deletedAtMs === undefined && verifiedQuestion(target, read)
    ? "open"
    : "done";
}

export type StackQuestion = MessageTarget & {
  readonly id: string;
  /** Null for one only an answer on this phone names. */
  readonly askedAtMs: number | null;
};

/** Only a verified Room question on the latest confirmed list may show linked work. */
export type EvidenceScope = { readonly workspaceId: string; readonly asOf: number };

export type StackView = {
  /** Local draft keys with no usable field. These never supply a question, workspace or thread. */
  readonly recovery: readonly string[];
} & (
  | {
      readonly kind: "question";
      readonly question: StackQuestion;
      readonly standing: Standing;
      /** The question as a current read shows it, in any state. */
      readonly shown: ShownQuestion | null;
      readonly verified: VerifiedQuestion | null;
      readonly evidence: EvidenceScope | null;
      readonly answers: readonly OutboxRecord[];
      /** Its thread's latest read failed, or lacks it. */
      readonly unreadable: boolean;
      /** The phone shows its workspace, so its chat opens. */
      readonly placed: boolean;
      /** Its answer has just gone, so it takes nothing more. */
      readonly landing: boolean;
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
    }
);

/** Open continues a text draft in its thread. The route carries only the verified target. */
export function questionRoute(
  target: MessageTarget,
  open: VerifiedQuestion | null,
  drafts: AnswerDrafts,
) {
  const { workspaceId, threadId, messageId } = target;
  const id = questionId(target);
  // Only an empty string confirms there's no draft. Keep the question selected through a failed read.
  const resume =
    open?.question.options.length === 0 && questionId(open.target) === id && drafts.text(id) !== "";
  return threadRoute(workspaceId, threadId, {
    message: messageId,
    ...(resume ? { answer: messageId } : {}),
  });
}

/** The person has nothing left to answer, as far as the server and this phone know. */
export const allClear = (view: StackView) =>
  view.kind === "rest" &&
  view.skipped === 0 &&
  view.sending === 0 &&
  view.list === "whole" &&
  view.recovery.length === 0;

export interface DecisionStack {
  /** A new object at each change. */
  state(): StackView;
  subscribe(listener: () => void): () => void;
  /** Puts the top question aside, with its draft, while it's still `id` and no answer to it is on its way. */
  skip(id: string): void;
  /** Brings every skipped question back. */
  unskip(): void;
  /** A confirmation belongs only to the read-only draft that opened it. */
  discard(id: string, expected: PollDraft | undefined): void;
  /** Reads what failed again: the top question's thread, or the lists. */
  retry(): void;
  /** Judges every question again, as when a workspace shows or hides. */
  refresh(): void;
  /** The question `id` names, as the latest list and read verify it now, or null. */
  verify(id: string): VerifiedQuestion | null;
  /** Follows its sources until the returned function is called, which keeps its skips and place. */
  start(): () => void;
}

export function createDecisionStack(options: {
  readonly list: OpenQuestionStore;
  readonly targets: NoticeTargets;
  readonly outbox: { subscribe(listener: () => void): () => void };
  /** This phone's answers to the question, from the outbox now. */
  answers(target: MessageTarget): readonly OutboxRecord[];
  /** The questions the account's unsettled answers name, in any workspace, or why the outbox can't say. */
  outstanding(): readonly MessageTarget[] | "loading" | "failed";
  /** Whether the phone shows and can open the workspace now. */
  shows(workspaceId: string): boolean;
  /** The person asked for the lists again, so whatever else failed is tried too. */
  onRetry(): void;
  /** A list names a question in a workspace the phone doesn't show: one of the two is old. */
  onUnplaced(): void;
  readonly editor: () => Pick<NoticeEditor, "open" | "close" | "state">;
  readonly drafts: AnswerDrafts;
  /** An answer to the question was saved. */
  onDone(target: MessageTarget): void;
}): DecisionStack {
  const { list, targets, outbox, answers, shows, drafts } = options;
  const listeners = new Set<() => void>();
  /** Every question met since it was made, in the order it shows them. */
  const met = new Map<string, StackQuestion>();
  const skipped = new Set<string>();
  /** The list each done question was last on. A later list that still names it has it judged again. */
  const done = new Map<string, number>();
  /** The list each question's thread was last read again for. */
  const checked = new Map<string, number>();
  /** Reads from before the list their thread was read again for. */
  const old = new Map<string, TargetRead>();
  const counted = new Set<string>();
  let listed: ReadonlySet<string> = new Set();
  let held: "known" | "loading" | "failed" = "loading";
  let top: string | null = null;
  let landing: { readonly id: string; readonly timer: ReturnType<typeof setTimeout> } | null = null;
  /** The list read that holds every answer saved here. */
  let needs = 1;
  /** The first and latest lists to name a question the phone can't place, or null. */
  let unplaced: { readonly first: number; readonly latest: number } | null = null;
  const checking: StackView = {
    kind: "rest",
    skipped: 0,
    sending: 0,
    list: "checking",
    recovery: [],
  };
  let view: StackView = checking;
  let running = false;
  let settling = false;
  let again = false;

  const readOf = (question: MessageTarget) => {
    const key = targetKey(question);
    const read = targets.state().get(key);
    return read === old.get(key) ? undefined : read;
  };
  const judge = (question: StackQuestion) =>
    standingOf(question, readOf(question), answers(question));
  /** Has its thread read once more for this list, and says whether it did. */
  const check = (question: StackQuestion, asOf: number) => {
    if (checked.get(question.id) === asOf) return false;
    checked.set(question.id, asOf);
    const key = targetKey(question);
    const read = targets.state().get(key);
    // With no read of it here, the next is new anyway.
    if (read && targets.retry(question)) {
      const now = targets.state().get(key);
      if (now) old.set(key, now);
    }
    return true;
  };
  const isSaved = (question: MessageTarget) =>
    answers(question).some((record) => record.stage === "saved");
  /** Drops the draft its answer took with it. Text written since, while the answer went, stays. */
  const sent = (question: StackQuestion) => {
    const draft = drafts.get(question.id);
    if (!draft) return;
    const record = answers(question).at(-1);
    if (!record || record.withheld || record.write.operation !== "reply") return;
    const { body, threadId, resolves } = record.write.args;
    if (threadId !== question.threadId || resolves?.messageId !== question.messageId) return;
    const choice = stagedChoice(draft);
    if (choice?.option !== resolves.chosenOption) return;
    const held = choice?.body ?? draft.otherText;
    if (held.trim() === body.trim()) drafts.clear(question.id);
  };
  const meet = (target: MessageTarget, askedAtMs: number | null) => {
    const id = questionId(target);
    const { workspaceId, threadId, messageId } = target;
    if (met.get(id)?.askedAtMs == null)
      met.set(id, { id, workspaceId, threadId, messageId, askedAtMs, answer: true });
    return id;
  };

  /** Reads the list and the outbox into `met` and `done`. */
  function follow() {
    const now = list.state();
    const unsettled = options.outstanding();
    held = typeof unsettled === "string" ? unsettled : "known";
    if (typeof unsettled !== "string") for (const target of unsettled) meet(target, null);
    // A failed refresh retains the last list for this visit. Linked evidence still needs confirmation.
    if (now.confirmed) {
      const names = new Set<string>();
      let strange = false;
      for (const question of now.questions) {
        names.add(questionId(question));
        if (shows(question.workspaceId)) meet({ ...question, answer: true }, question.askedAtMs);
        else strange = true;
      }
      listed = names;
      if (!strange) unplaced = null;
      else if (unplaced?.latest !== now.asOf) {
        unplaced = { first: unplaced?.first ?? now.asOf, latest: now.asOf };
        options.onUnplaced();
      }
    } else if (now.asOf === 0) listed = new Set();
    for (const [id, question] of met) {
      for (const record of answers(question))
        if (record.stage === "saved" && !counted.has(record.operationId)) {
          counted.add(record.operationId);
          options.onDone(question);
          needs = list.reread();
        }
      const stand = answersStand(answers(question));
      if (stand !== null) {
        // The app may have closed after enqueue committed, before the field or landing cleared it.
        if (stand !== "unsent") sent(question);
        if (stand === "saved") done.set(id, now.asOf);
        else done.delete(id);
        continue;
      }
      // No list yet, as on return from a chat opened over the stack: it says nothing of what it lacks.
      if (!now.confirmed) continue;
      if (!listed.has(id)) {
        done.set(id, now.asOf);
        continue;
      }
      if ((done.get(id) ?? Infinity) < now.asOf) done.delete(id);
      const standing = judge(question);
      // A failed read is tried again with each list too, so a return to the server mends it.
      if (standing === "done" || standing === "unread") {
        if (!check(question, now.asOf) && standing === "done") done.set(id, now.asOf);
      }
    }
  }

  /** Keeps the answered question in sight a moment, when its answer has just gone. */
  function land() {
    if (landing || view.kind !== "question" || view.question.id !== top) return;
    const { id } = view.question;
    const stand = answersStand(answers(view.question));
    if ((stand !== "sending" && stand !== "saved") || answersStand(view.answers) === stand) return;
    if (view.standing === "sending") return;
    landing = {
      id,
      timer: setTimeout(() => {
        landing = null;
        // The outbox has it. Its field clears itself too, but its card can leave before a slow one answers.
        const question = met.get(id);
        if (question) sent(question);
        update();
      }, LANDS_MS),
    };
  }

  function settle() {
    follow();
    land();
    const waiting = [...met.values()].filter((question) => {
      const standing = judge(question);
      if (done.has(question.id) || skipped.has(question.id) || standing === "sending") return false;
      return standing === "unsent" || (listed.has(question.id) && shows(question.workspaceId));
    });
    const landed = landing ? met.get(landing.id) : undefined;
    if (!landed && !waiting.some(({ id }) => id === top)) {
      const order = [...met.keys()];
      const from = top === null ? -1 : order.indexOf(top);
      top = (waiting.find(({ id }) => order.indexOf(id) > from) ?? waiting[0])?.id ?? null;
    }
    const question = landed ?? (top === null ? undefined : met.get(top));
    const next = waiting[waiting.findIndex(({ id }) => id === question?.id) + 1] ?? waiting[0];
    const under = next && next.id !== question?.id ? next : undefined;
    // A saved answer's thread is read once more, so the outbox can hand it off.
    const saved = [...met.values()].filter((each) => isSaved(each) && shows(each.workspaceId));
    for (const each of saved) check(each, -1);
    targets.want(
      [question, under, ...saved].filter(
        (each) => each !== undefined && shows(each.workspaceId),
      ) as StackQuestion[],
    );

    const now = list.state();
    const checkingDrafts =
      held === "loading" || (!now.confirmed && now.problem === null && !now.unsupported);
    const recovery = drafts.keys().filter((id) => {
      if (drafts.damaged(id) || drafts.copyOnly(id)) return true;
      if (checkingDrafts) return false;
      const target = met.get(id);
      if (!listed.has(id) || done.has(id) || held === "failed") return true;
      // Give the workspace list the same chance to catch up as the question stack does.
      if (!target || !shows(target.workspaceId))
        return !now.confirmed || unplaced?.first !== now.asOf;
      const standing = judge(target);
      return standing !== "open" && standing !== "reading";
    });
    const editor = options.editor();
    if (question) {
      const read = readOf(question);
      const standing = judge(question);
      const verified = verifiedQuestion(question, read);
      const open = editor.state()?.noticeId === question.id;
      if (!open) editor.close();
      if (
        standing === "open" &&
        held === "known" &&
        !landed &&
        verified &&
        !drafts.damaged(question.id)
      ) {
        const draft = drafts.get(question.id);
        // A removed option cannot stay staged. Preserve any custom text for the person to review.
        if (
          draft?.selection?.kind === "option" &&
          !verified.question.options.includes(draft.selection.option)
        )
          drafts.set(question.id, { ...draft, selection: null });
        if (!open) editor.open(question.id);
      }
      // Keep focus during a shared thread reread. Send still needs the new verification.
      else if (
        open &&
        !landed &&
        (standing !== "reading" || held !== "known" || drafts.damaged(question.id))
      )
        editor.close();
      const placed = shows(question.workspaceId);
      view = {
        kind: "question",
        recovery,
        question,
        standing,
        shown: shownQuestion(question, read),
        verified,
        evidence:
          verified &&
          verified.question.deletedAtMs === undefined &&
          read?.kind === "read" &&
          read.room &&
          placed &&
          !landed &&
          standing === "open" &&
          now.confirmed &&
          listed.has(question.id)
            ? { workspaceId: verified.target.workspaceId, asOf: now.asOf }
            : null,
        answers: answers(question),
        unreadable:
          read?.kind === "failed" || (read?.kind === "read" && !shownQuestion(question, read)),
        placed,
        landing: landed !== undefined,
        more: under !== undefined,
      };
    } else {
      editor.close();
      const left = [...met.values()];
      view = {
        kind: "rest",
        recovery,
        skipped: left.filter(({ id }) => skipped.has(id) && !done.has(id)).length,
        sending: left.filter((each) => judge(each) === "sending").length,
        list:
          now.problem !== null ||
          now.unsupported ||
          held === "failed" ||
          (unplaced && unplaced.latest > unplaced.first)
            ? "failed"
            : !now.confirmed || now.asOf < needs || unplaced || held === "loading"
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

  return {
    state: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    skip(id) {
      if (view.kind !== "question" || view.question.id !== id || view.landing) return;
      skipped.add(id);
      update();
    },
    unskip() {
      skipped.clear();
      top = null;
      update();
    },
    discard(id, expected) {
      if (running && view.recovery.includes(id)) drafts.discard(id, expected);
    },
    retry() {
      if (view.kind === "question") targets.retry(view.question);
      else {
        unplaced = null;
        options.onRetry();
        needs = list.reread();
      }
      update();
    },
    refresh: update,
    verify(id) {
      const question = met.get(id);
      if (
        !running ||
        id !== top ||
        skipped.has(id) ||
        !question ||
        !shows(question.workspaceId) ||
        !listed.has(id) ||
        drafts.damaged(id) ||
        held !== "known"
      )
        return null;
      const verified = verifiedQuestion(question, readOf(question));
      return verified?.question.deletedAtMs === undefined ? verified : null;
    },
    start() {
      running = true;
      const release = list.want();
      const stops = [
        list.subscribe(update),
        targets.subscribe(update),
        outbox.subscribe(update),
        drafts.subscribe(update),
      ];
      update();
      return () => {
        running = false;
        if (landing) {
          clearTimeout(landing.timer);
          const question = met.get(landing.id);
          if (question) sent(question);
        }
        landing = null;
        for (const stop of stops) stop();
        release();
        options.editor().close();
        targets.stop();
        // On return the card renders once before start() can reverify its thread.
        view = checking;
        listed = new Set();
        old.clear();
        checked.clear();
      };
    },
  };
}
