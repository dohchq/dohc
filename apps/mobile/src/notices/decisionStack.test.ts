import { chatMessage, queued } from "../server/testMessages";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OutboxRecord, WriteOutbox } from "../conversation/conversationWrites";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { createAnswerDrafts } from "./answerDrafts";
import {
  NO_QUESTIONS,
  type OpenQuestionList,
  type OpenQuestionStore,
} from "../server/openQuestions";
import type { OutboxState } from "../server/outbox";
import type { ChatGroup, ChatMessage, ChatThread, MissingChat } from "../server/workspaceReads";
import { allClear, createDecisionStack, LANDS_MS, questionId } from "./decisionStack";
import {
  answerLookup,
  createNoticeEditor,
  outstandingQuestions,
  type NoticeEditor,
} from "./noticeAnswers";
import { createNoticeTargets, type MessageTarget } from "./noticeWrites";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const SCOPE = { origin: "https://dohc.example", accountId: "u1" };

async function launch(disk: KeptDisk, userId = SCOPE.accountId) {
  const drafts = createAnswerDrafts({
    store: disk.launch(),
    signIn: { origin: SCOPE.origin, userId, isCurrent: () => true },
    held: () => false,
  });
  await drafts.load();
  return drafts;
}

/** Question 5 is asked in question 4's thread. */
const threadOf = (n: number) => (n === 5 ? "t4" : `t${n}`);
const asked = (n: number, workspaceId = "w1") => ({
  workspaceId,
  threadId: threadOf(n),
  messageId: `q${n}`,
  askedAtMs: n,
});
const id = (n: number, workspaceId = "w1") => questionId(asked(n, workspaceId));
const message = (n: number, fields: Partial<ChatMessage> = {}): ChatMessage =>
  chatMessage({
    id: `q${n}`,
    threadId: threadOf(n),
    authorKind: "agent",
    authorName: "Nova",
    body: `Question ${n}?`,
    createdAtMs: n,
    needsDecision: true,
    decisionState: "open",
    ...fields,
  });

function harness(
  first: readonly number[],
  chats: readonly ChatGroup[] = [],
  drafts = createAnswerDrafts(null),
) {
  // The server: how the thread of question n, `t<n>`, has it.
  const threads = new Map<string, "open" | "resolved" | "deleted" | "missing" | "fails">();
  for (const n of first) threads.set(`t${n}`, "open");
  const reads: string[] = [];
  const hidden = new Set<string>();
  const choices = new Map<string, string[]>();

  let list: OpenQuestionList = NO_QUESTIONS;
  const listening = new Set<() => void>();
  let number = 0;
  let rereads = 0;
  const publish = (next: Partial<OpenQuestionList>) => {
    list = { ...list, ...next };
    for (const listener of [...listening]) listener();
  };
  const store: OpenQuestionStore = {
    state: () => list,
    subscribe: (listener) => {
      listening.add(listener);
      return () => void listening.delete(listener);
    },
    want: () => () => undefined,
    reread: () => {
      rereads += 1;
      return ++number;
    },
    pause: () => undefined,
    resume: () => undefined,
    stop: () => undefined,
  };
  /** The server's list lands: a read started now. */
  const lists = async (questions: readonly number[], fields: Partial<OpenQuestionList> = {}) => {
    publish({
      questions: questions.map((n) => asked(n)),
      confirmed: true,
      problem: null,
      asOf: ++number,
      ...fields,
    });
    await flush();
  };
  const flush = () => vi.advanceTimersByTimeAsync(0);

  let records: OutboxRecord[] = [];
  let outboxStatus: OutboxState["status"] = "ready";
  const outboxListening = new Set<() => void>();
  const setRecords = async (next: OutboxRecord[]) => {
    records = next;
    for (const listener of [...outboxListening]) listener();
    await flush();
  };
  let kept = 0;
  const outbox: WriteOutbox = {
    state: () => ({
      status: outboxStatus,
      records: outboxStatus === "ready" ? records : [],
      unreadable: [],
      deletion: "none",
      unconfirmed: [],
    }),
    subscribe: (listener) => {
      outboxListening.add(listener);
      return () => void outboxListening.delete(listener);
    },
    async enqueue(input) {
      kept += 1;
      const threadId = input.write.operation === "reply" ? input.write.args.threadId! : "";
      const record: OutboxRecord = {
        ...SCOPE,
        workspaceId: "w1",
        operationId: `op-${kept}`,
        messageId: `m-${kept}`,
        sequence: kept,
        ...queued,
        target: { kind: "thread", id: threadId },
        write: input.write,
      };
      void setRecords([...records, record]);
      return record;
    },
    retryEnqueue: async () => records[0]!,
    discard: async () => undefined,
    wake: () => undefined,
  };
  const change = (operationId: string, fields: Partial<OutboxRecord>) =>
    setRecords(
      records.map((record) =>
        record.operationId === operationId ? { ...record, ...fields } : record,
      ),
    );
  /** The server saves the answer, so its question is resolved and leaves the list. */
  const saves = (operationId: string) => {
    const record = records.find((each) => each.operationId === operationId)!;
    if (record.write.operation === "reply") threads.set(record.write.args.threadId!, "resolved");
    return change(operationId, {
      stage: "saved",
      result: { kind: "saved", threadId: null, messageId: record.messageId },
    });
  };

  const signIn = { isCurrent: () => true };
  const targets = createNoticeTargets({
    signIn,
    read: async (_workspaceId, threadId) => {
      reads.push(threadId);
      const here = [...threads].filter(([key]) => threadOf(Number(key.slice(1))) === threadId);
      if (here.some(([, state]) => state === "fails")) throw new Error("offline");
      const messages = here.flatMap(([key, state]) =>
        state === "open" || state === "resolved" || state === "deleted"
          ? [
              message(Number(key.slice(1)), {
                decisionState: state === "deleted" ? "open" : state,
                ...(state === "deleted" ? { deletedAtMs: 100 } : {}),
                options: choices.get(key) ?? [],
              }),
            ]
          : [],
      );
      const value: ChatThread | MissingChat =
        messages.length === 0
          ? { kind: "missing" }
          : { kind: "thread", id: threadId, title: "", messages };
      return { value, cursor: "0.0.0" };
    },
    readChats: async () => ({ value: chats, cursor: "0.0.0" }),
  });
  const answers = (target: MessageTarget) =>
    answerLookup(outbox.state(), SCOPE)(target.workspaceId, target.messageId);
  let unplaced = 0;
  const done: string[] = [];
  const editor: NoticeEditor = createNoticeEditor({
    signIn,
    outbox,
    verify: (each) => stack.verify(each),
    answers,
  });
  const stack = createDecisionStack({
    list: store,
    targets,
    outbox,
    answers,
    outstanding: () => outstandingQuestions(outbox.state(), SCOPE),
    shows: (workspaceId) => !hidden.has(workspaceId),
    onUnplaced: () => void (unplaced += 1),
    onRetry: () => undefined,
    editor: () => editor,
    drafts,
    onDone: (target) => done.push(target.messageId),
  });
  let stop = stack.start();
  const top = () => {
    const view = stack.state();
    return view.kind === "question" ? `${view.question.messageId} ${view.standing}` : view;
  };
  const answer = async (body = "Yes") => {
    const visit = editor.state();
    if (!visit) throw new Error("no answer is open");
    const outcome = await editor.submit(visit, body);
    await flush();
    return outcome;
  };
  const lands = () => vi.advanceTimersByTimeAsync(LANDS_MS);
  return {
    stack,
    stop: () => stop(),
    /** Leaves the stack for a chat, whose list and reads end with it, and comes back. */
    leaveAndReturn() {
      stop();
      list = NO_QUESTIONS;
      stop = stack.start();
    },
    top,
    lists,
    publish,
    flush,
    threads,
    choices,
    reads,
    hidden,
    drafts,
    done,
    editor,
    answer,
    lands,
    saves,
    change,
    setRecords,
    rereads: () => rereads,
    records: () => records,
    async outboxIs(status: OutboxState["status"]) {
      outboxStatus = status;
      await setRecords(records);
    },
    unplaced: () => unplaced,
    skip() {
      const view = stack.state();
      if (view.kind === "question") stack.skip(view.question.id);
    },
    clear: () => allClear(stack.state()),
  };
}

it("limits evidence to the current verified Room and confirmed list while the draft stays put", async () => {
  const room: ChatGroup = {
    kind: "group",
    type: "chat",
    id: "g1",
    name: "Trip",
    fileFolder: "canvas-55e68ef7-be4f-4947-9c76-96257a980faf",
    channelWireId: "wire",
    threadIds: ["t1"],
    unreadCount: 0,
    unreadThreadIds: [],
    unreadByThread: {},
    messagesByThread: {},
  };
  const h = harness([1, 2], [room, { ...room, id: "g2", kind: "agent", threadIds: ["t2"] }]);
  const scope = () => {
    const view = h.stack.state();
    return view.kind === "question" ? view.evidence : null;
  };
  await h.lists([1, 2]);
  expect(scope()).toEqual({ workspaceId: "w1", asOf: 1 });
  h.drafts.set(id(1), { selection: null, otherText: "Let's keep" });
  const visit = h.editor.state();
  h.publish({ confirmed: false, problem: "offline" });
  expect(scope()).toBeNull();
  expect(h.top()).toBe("q1 open");
  expect(h.editor.state()).toBe(visit);
  expect(h.stack.verify(id(1))).not.toBeNull();
  expect(h.stack.state().recovery).toEqual([]);
  await h.lists([1, 2]);
  expect(scope()).toEqual({ workspaceId: "w1", asOf: 2 });
  h.skip();
  expect(h.top()).toBe("q2 open");
  expect(scope()).toBeNull();
  h.skip();
  h.stack.unskip();
  expect(scope()).toBeNull();
  await h.flush();
  expect(scope()).toEqual({ workspaceId: "w1", asOf: 2 });
  expect(h.drafts.get(id(1))?.otherText).toBe("Let's keep");
  await h.lists([2]);
  expect(scope()).toBeNull();
  expect(h.drafts.get(id(1))?.otherText).toBe("Let's keep");
});

it("shows a question only once its thread shows it open, reading only it and the next", async () => {
  const h = harness([1, 2, 3]);
  expect(h.top()).toMatchObject({ kind: "rest", list: "checking" });
  h.publish({ questions: [asked(3), asked(2), asked(1)], confirmed: true, asOf: 1 });
  expect(h.top()).toBe("q3 reading");
  await h.flush();
  expect(h.top()).toBe("q3 open");
  expect(h.reads).toEqual(["t3", "t2"]);
  expect(h.stack.state()).toMatchObject({ more: true });
  // Opening the stack answered nothing and marked nothing.
  expect(h.done).toEqual([]);
});

it("keeps typing in the next question while a saved reply refreshes the same thread", async () => {
  const h = harness([4, 5]);
  await h.lists([4, 5]);
  await h.answer();
  await h.lands();
  expect(h.top()).toBe("q5 open");
  const visit = h.editor.state();
  expect(visit).not.toBeNull();
  h.drafts.set(id(5), { selection: null, otherText: "On Tuesday" });
  const saving = h.saves("op-1");
  expect(h.top()).toBe("q5 reading");
  expect(h.stack.verify(id(5))).toBeNull();
  expect(h.editor.state()).toBe(visit);
  await saving;
  expect(h.top()).toBe("q5 open");
  expect(h.editor.state()).toBe(visit);
  expect(h.drafts.get(id(5))?.otherText).toBe("On Tuesday");
});

it("lands each answer, brings the next, and is all clear only once a later list is empty", async () => {
  const h = harness([1, 2]);
  await h.lists([2, 1]);
  h.drafts.set(id(2), { selection: null, otherText: "Yes" });
  expect((await h.answer()).kind).toBe("kept");
  expect(h.top()).toBe("q2 sending");
  await h.lands();
  // Sent, it's no draft, though its field never said it cleared.
  expect(h.drafts.get(id(2))).toBeUndefined();
  expect(h.top()).toBe("q1 open");
  await h.answer();
  await h.lands();
  expect(h.top()).toEqual({ kind: "rest", recovery: [], skipped: 0, sending: 2, list: "whole" });
  expect(h.clear()).toBe(false);
  await h.saves("op-1");
  await h.saves("op-2");
  expect(h.done).toEqual(["q2", "q1"]);
  // Both are saved, but the list on hand is from before.
  expect(h.top()).toEqual({ kind: "rest", recovery: [], skipped: 0, sending: 0, list: "checking" });
  expect(h.rereads()).toBe(2);
  await h.lists([]);
  expect(h.clear()).toBe(true);
});

it("passes over a question answered elsewhere, and takes one asked again", async () => {
  const h = harness([1, 3]);
  h.threads.set("t3", "resolved");
  await h.lists([3, 1]);
  expect(h.top()).toBe("q1 open");
  // Answered on the desktop while it's on top.
  await h.lists([]);
  expect(h.clear()).toBe(true);
  // Asked again since: a later list names it, so it's read again.
  await h.lists([1]);
  expect(h.top()).toBe("q1 open");
});

it("never takes a thread that lacks a question for its answer", async () => {
  const h = harness([]);
  h.threads.set("t2", "missing");
  await h.lists([2]);
  expect(h.top()).toBe("q2 unread");
  expect(h.clear()).toBe(false);
  // The server's copy catches up.
  h.threads.set("t2", "open");
  h.stack.retry();
  await h.flush();
  expect(h.top()).toBe("q2 open");
});

it("reads a thread again for a question asked in it since", async () => {
  const h = harness([4]);
  await h.lists([4]);
  expect(h.top()).toBe("q4 open");
  // Another device answers it, and the agent asks another in the same thread.
  h.threads.set("t4", "resolved");
  h.threads.set("t5", "open");
  await h.lists([5]);
  expect(h.top()).toBe("q5 open");
  await h.answer();
  await h.saves("op-1");
  await h.lands();
  await h.lists([]);
  expect(h.clear()).toBe(true);
});

it("keeps a skipped question and its draft, and isn't clear until it's answered", async () => {
  const h = harness([1, 2]);
  await h.lists([2, 1]);
  h.drafts.set(id(2), { selection: null, otherText: "Half a thought" });
  h.skip();
  await h.flush();
  expect(h.top()).toBe("q1 open");
  h.skip();
  expect(h.top()).toEqual({ kind: "rest", recovery: [], skipped: 2, sending: 0, list: "whole" });
  expect(h.clear()).toBe(false);
  h.stack.unskip();
  await h.flush();
  expect(h.top()).toBe("q2 open");
  expect(h.drafts.get(id(2))?.otherText).toBe("Half a thought");
  h.skip();
  h.skip();
  // Answered elsewhere, the question goes but the person's text is still theirs.
  await h.lists([]);
  expect(h.clear()).toBe(false);
  expect(h.stack.state()).toMatchObject({ kind: "rest", skipped: 0, recovery: [id(2)] });
  h.stack.discard(id(2), h.drafts.get(id(2)));
  expect(h.clear()).toBe(true);
});

it("recovers unlisted drafts after a SQLite restart without reading their targets or sending", async () => {
  const disk = keptDisk();
  const first = await launch(disk);
  const text = { selection: null, otherText: "  Keep\nmy words " };
  first.set(id(1), text);
  first.set(id(2), { selection: { kind: "option", option: "Tuesday" }, otherText: "" });
  await first.save();
  disk.crash();
  const h = harness([], [], await launch(disk));
  expect(h.stack.state()).toMatchObject({ list: "checking", recovery: [] });
  h.publish({ problem: "offline" });
  expect(h.stack.state()).toMatchObject({ list: "failed", recovery: [id(1), id(2)] });
  await h.lists([]);
  expect(h.clear()).toBe(false);
  expect(h.stack.state()).toMatchObject({ list: "whole", recovery: [id(1), id(2)] });
  expect(h.drafts.get(id(1))).toEqual(text);
  expect(h.editor.open(id(1))).toBe(false);
  expect(h.reads).toEqual([]);
  expect(h.records()).toEqual([]);
  expect((await launch(disk, "another")).keys()).toEqual([]);
  h.stack.discard(id(2), h.drafts.get(id(2)));
  await h.drafts.save();
  h.stop();
  disk.crash();
  const next = harness([], [], await launch(disk));
  await next.lists([]);
  expect(next.stack.state().recovery).toEqual([id(1)]);
  next.stack.discard(id(1), next.drafts.get(id(1)));
  await next.drafts.save();
  expect(next.clear()).toBe(true);
  next.stop();
  disk.crash();
  expect(await (await launch(disk)).count()).toBe(0);
  expect(disk.rows()).toEqual([]);
});

it("waits for both the list and the outbox before offering to discard a valid draft", async () => {
  const h = harness([1]);
  const draft = { selection: null, otherText: "Ask the hotel" };
  h.drafts.set(id(1), draft);
  await h.outboxIs("loading");
  await h.lists([1]);
  expect(h.stack.state().recovery).toEqual([]);
  h.stack.discard(id(1), draft);
  expect(h.drafts.get(id(1))).toBe(draft);
  await h.outboxIs("failed");
  expect(h.stack.state().recovery).toEqual([id(1)]);
  await h.outboxIs("ready");
  expect(h.stack.state().recovery).toEqual([]);
  h.leaveAndReturn();
  expect(h.stack.state().recovery).toEqual([]);
  expect(h.stack.verify(id(1))).toBeNull();
});

it("drops the previous visit on background and ignores a discard after the question reopens", async () => {
  const h = harness([1]);
  await h.lists([1]);
  const visit = h.editor.state()!;
  const text = { selection: null, otherText: "Keep me" };
  h.drafts.set(id(1), text);
  h.leaveAndReturn();
  await h.flush();
  expect(h.editor.state()).toBeNull();
  await h.lists([]);
  expect(h.stack.state()).toMatchObject({ kind: "rest", recovery: [id(1)] });
  expect((await h.editor.submit(visit, "Late")).kind).toBe("stale");
  await h.lists([1]);
  expect(h.top()).toBe("q1 open");
  expect(h.stack.state().recovery).toEqual([]);
  h.stack.discard(id(1), text);
  expect(h.drafts.get(id(1))).toBe(text);
  await h.lists([]);
  const later = { ...text, otherText: "Later edit" };
  h.drafts.set(id(1), later);
  h.stack.discard(id(1), text);
  expect(h.drafts.get(id(1))).toBe(later);
  h.stop();
  h.stack.discard(id(1), later);
  expect(h.drafts.get(id(1))).toBe(later);
  expect(h.records()).toEqual([]);
});

it("retires an open field on a failed read and shows only its draft when the workspace hides", async () => {
  const h = harness([1]);
  await h.lists([1]);
  const visit = h.editor.state()!;
  h.drafts.set(id(1), { selection: null, otherText: "My answer" });
  h.threads.set("t1", "fails");
  h.stack.retry();
  await h.flush();
  expect(h.stack.state()).toMatchObject({
    kind: "question",
    unreadable: true,
    shown: null,
    verified: null,
    evidence: null,
    recovery: [id(1)],
  });
  expect(h.editor.state()).toBeNull();
  expect((await h.editor.submit(visit, "Late")).kind).toBe("stale");
  h.hidden.add("w1");
  h.stack.refresh();
  expect(h.stack.state()).toMatchObject({ kind: "rest", list: "checking", recovery: [] });
  await h.lists([1]);
  expect(h.stack.state()).toMatchObject({ kind: "rest", recovery: [id(1)] });
  expect(h.records()).toEqual([]);
});

it("protects a damaged field until discard without blocking another question after restart", async () => {
  const disk = keptDisk();
  disk.sql(
    "INSERT INTO answer_drafts VALUES (?, ?, ?, ?)",
    SCOPE.origin,
    SCOPE.accountId,
    id(1),
    "{",
  );
  const h = harness([1, 2], [], await launch(disk));
  await h.lists([1, 2]);
  expect(h.stack.state().recovery).toEqual([id(1)]);
  expect(h.editor.state()).toBeNull();
  expect(h.stack.verify(id(1))).toBeNull();
  h.skip();
  await h.flush();
  expect(h.editor.state()?.noticeId).toBe(id(2));
  h.stack.discard(id(1), undefined);
  await h.drafts.save();
  expect(h.stack.state().recovery).toEqual([]);
  h.stop();
  disk.crash();
  expect(await (await launch(disk)).count()).toBe(0);
  expect(disk.rows()).toEqual([]);
});

it("checks a restored choice against the current poll and refuses a stale tap", async () => {
  const h = harness([1]);
  const draft = {
    selection: { kind: "option", option: "Monday" },
    otherText: "Next week",
  } as const;
  h.drafts.set(id(1), draft);
  h.choices.set("t1", ["Monday", "Tuesday"]);
  await h.lists([1]);
  expect(h.drafts.get(id(1))).toEqual(draft);
  expect(h.records()).toEqual([]);
  const old = h.editor.state()!;
  h.choices.set("t1", ["Tuesday", "Wednesday"]);
  h.stack.retry();
  await h.flush();
  expect(h.drafts.get(id(1))).toEqual({ selection: null, otherText: "Next week" });
  expect((await h.editor.submit(old, "Monday", "Monday")).kind).toBe("blocked");
  h.skip();
  h.stack.unskip();
  await h.flush();
  expect((await h.editor.submit(old, "Tuesday", "Tuesday")).kind).toBe("stale");
  expect(h.records()).toEqual([]);
});

it("does not open a restored answer over a closed question or an unverified thread", async () => {
  const disk = keptDisk();
  const first = await launch(disk);
  first.set(id(1), { selection: null, otherText: "Mine" });
  await first.save();
  for (const state of ["resolved", "deleted", "missing", "fails"] as const) {
    disk.crash();
    const h = harness([1], [], await launch(disk));
    h.threads.set("t1", state);
    await h.lists([1]);
    expect(h.editor.state()).toBeNull();
    expect(h.stack.verify(id(1))).toBeNull();
    expect(h.records()).toEqual([]);
    expect(h.clear()).toBe(false);
    expect(h.stack.state().recovery).toEqual([id(1)]);
    if (state === "missing" || state === "fails") {
      expect(h.stack.state()).toMatchObject({ unreadable: true, shown: null });
      h.threads.set("t1", "open");
      h.stack.retry();
      await h.flush();
      expect(h.stack.state().recovery).toEqual([]);
      expect(h.drafts.get(id(1))?.otherText).toBe("Mine");
    }
    h.stop();
  }
});

it("reconciles a restart after enqueue but before the draft cleared, preserving newer work", async () => {
  const before = harness([1]);
  await before.lists([1]);
  await before.answer();
  for (const body of ["Yes", "Edited"]) {
    const h = harness([1]);
    h.drafts.set(id(1), { selection: null, otherText: body });
    await h.setRecords(before.records());
    await h.lists([1]);
    expect(h.drafts.get(id(1))?.otherText).toBe(body === "Yes" ? undefined : body);
    expect(h.editor.state()).toBeNull();
    expect(h.records()).toHaveLength(1);
  }
});

it("brings back an answer that wasn't sent, and isn't clear while one is unsent", async () => {
  const h = harness([1]);
  await h.lists([1]);
  await h.answer();
  await h.lands();
  expect(h.top()).toMatchObject({ kind: "rest", sending: 1 });
  await h.change("op-1", {
    stage: "refused",
    result: { kind: "refused", reason: "Couldn't send", threadId: null, winnerMessageId: null },
  });
  expect(h.top()).toBe("q1 unsent");
  expect(h.clear()).toBe(false);
  // Discarded, it takes an answer again.
  await h.setRecords([]);
  await h.flush();
  expect(h.top()).toBe("q1 open");
});

it("isn't clear while a thread or the list can't be read, or the list is cut short", async () => {
  const h = harness([1]);
  h.threads.set("t1", "fails");
  await h.lists([1]);
  expect(h.top()).toBe("q1 unread");
  h.stack.retry();
  await h.flush();
  expect(h.top()).toBe("q1 unread");
  // The next list tries it again.
  h.threads.set("t1", "open");
  await h.lists([1]);
  expect(h.top()).toBe("q1 open");
  await h.lists([]);
  h.publish({ confirmed: false, problem: "offline" });
  expect(h.top()).toMatchObject({ list: "failed" });
  expect(h.clear()).toBe(false);
  await h.lists([], { truncated: true });
  expect(h.top()).toMatchObject({ list: "cut" });
  expect(h.clear()).toBe(false);
  await h.lists([], { truncated: false, unsupported: true });
  expect(h.clear()).toBe(false);
});

it("keeps what the person wrote when another answer wins, and takes no reply to it", async () => {
  const h = harness([1, 2]);
  await h.lists([2, 1]);
  h.drafts.set(id(2), { selection: null, otherText: "Mine" });
  h.threads.set("t2", "resolved");
  h.reads.length = 0;
  h.publish({ questions: [asked(1)], asOf: 50 });
  // The list dropped it, so nothing goes on the old read's word.
  expect(h.stack.state().recovery).toEqual([id(2)]);
  expect(h.stack.verify(id(2))).toBeNull();
  await h.flush();
  expect(h.top()).toBe("q1 open");
  expect(h.reads).toEqual([]);
  expect(h.drafts.get(id(2))?.otherText).toBe("Mine");
  h.publish({ questions: [], asOf: 52 });
  expect(h.clear()).toBe(false);
  h.stack.discard(id(2), h.drafts.get(id(2)));
  expect(h.clear()).toBe(true);
});

it("says so when an answer it sent loses to another", async () => {
  const h = harness([1]);
  await h.lists([1]);
  await h.answer();
  await h.lands();
  h.threads.set("t1", "resolved");
  await h.change("op-1", {
    stage: "refused",
    result: { kind: "refused", reason: "already answered", threadId: null, winnerMessageId: null },
  });
  expect(h.top()).toBe("q1 unsent");
  await h.setRecords([]);
  await h.lists([]);
  expect(h.clear()).toBe(true);
});

it("isn't clear while the phone holds an answer from an earlier visit, whatever the list says", async () => {
  const before = harness([1]);
  await before.lists([1]);
  await before.answer();
  // Notices opens the stack anew, over the same outbox, and the server no longer lists the question.
  const h = harness([1]);
  await h.setRecords(before.records());
  await h.lists([]);
  await h.lands();
  expect(h.top()).toMatchObject({ kind: "rest", sending: 1 });
  expect(h.clear()).toBe(false);
  // Its send failed, its thread can't be read, and its workspace went: the answer still shows, to discard.
  h.threads.set("t1", "fails");
  h.hidden.add("w1");
  await h.change("op-1", { withheld: true });
  expect(h.top()).toBe("q1 unsent");
  await h.setRecords([]);
  await h.lists([]);
  expect(h.clear()).toBe(true);
});

it("isn't clear while a listed question's workspace isn't one the phone shows", async () => {
  const h = harness([1]);
  const draft = { selection: null, otherText: "On Sunday" };
  h.drafts.set(id(1), draft);
  h.hidden.add("w1");
  await h.lists([1]);
  expect(h.top()).toMatchObject({ kind: "rest", list: "checking", recovery: [] });
  h.stack.discard(id(1), draft);
  expect(h.drafts.get(id(1))).toBe(draft);
  expect(h.unplaced()).toBe(1);
  // The workspace list agreed with nothing by the next one, so it says it couldn't check.
  await h.lists([1]);
  expect(h.top()).toMatchObject({ list: "failed", recovery: [id(1)] });
  h.hidden.clear();
  h.stack.refresh();
  await h.flush();
  expect(h.top()).toBe("q1 open");
});

it("isn't clear over an answer that wasn't sent, though a later one was saved", async () => {
  const before = harness([1]);
  await before.lists([1]);
  await before.answer("Far too long");
  const [first] = before.records();
  const h = harness([]);
  // Refused here, then answered again in the chat, whose thread the phone hasn't read since.
  await h.setRecords([
    {
      ...first!,
      stage: "refused",
      result: {
        kind: "refused",
        reason: "Couldn't send",
        threadId: null,
        winnerMessageId: null,
      },
    },
    {
      ...first!,
      operationId: "op-later",
      sequence: 2,
      messageId: "m-later",
      stage: "saved",
      result: { kind: "saved", threadId: null, messageId: "m-later" },
    },
  ]);
  await h.lists([]);
  expect(h.top()).toBe("q1 unsent");
  expect(h.clear()).toBe(false);
  await h.setRecords([]);
  await h.lists([]);
  expect(h.clear()).toBe(true);
});

it("keeps what's written while an answer goes, and drops only what it sent", async () => {
  for (const [later, left] of [
    ["Yes ", undefined],
    ["Yes, only on Tuesday", "Yes, only on Tuesday"],
  ] as const) {
    const h = harness([1]);
    await h.lists([1]);
    h.drafts.set(id(1), { selection: null, otherText: "Yes" });
    await h.answer("Yes");
    h.drafts.set(id(1), { selection: null, otherText: later });
    await h.lands();
    expect(h.drafts.get(id(1))?.otherText).toBe(left);
  }
});

it("clears the exact choice and note after interrupted enqueue, keeping subsequent note edits", async () => {
  const before = harness([1]);
  before.choices.set("t1", ["Monday", "Tuesday"]);
  await before.lists([1]);
  await before.editor.submit(before.editor.state()!, "Tuesday\n\nAfter lunch", "Tuesday");
  expect(before.records().map((record) => record.write)).toEqual([
    {
      operation: "reply",
      args: {
        threadId: "t1",
        body: "Tuesday\n\nAfter lunch",
        resolves: { messageId: "q1", chosenOption: "Tuesday" },
      },
    },
  ]);
  for (const text of ["After lunch", "New plan"]) {
    const h = harness([1]);
    const draft = {
      selection: { kind: "option", option: "Tuesday" },
      otherText: "",
      notes: [{ option: "Tuesday", text }],
    } as const;
    h.drafts.set(id(1), draft);
    await h.setRecords(before.records());
    await h.lists([1]);
    expect(h.drafts.get(id(1))).toEqual(text === "After lunch" ? undefined : draft);
    expect(h.records()).toHaveLength(1);
  }
});

it("keeps a choice picked since the one its answer took", async () => {
  for (const [later, left] of [
    ["19:52", undefined],
    ["21:07", "21:07"],
  ] as const) {
    const h = harness([1]);
    h.choices.set("t1", ["19:52", "21:07"]);
    await h.lists([1]);
    await h.editor.submit(h.editor.state()!, "19:52", "19:52");
    h.drafts.set(id(1), { selection: { kind: "option", option: later }, otherText: "" });
    await h.lands();
    const selection = h.drafts.get(id(1))?.selection;
    expect(selection?.kind === "option" ? selection.option : undefined).toBe(left);
  }
});

it("keeps a skip when the list lands before the workspaces do", async () => {
  const h = harness([1]);
  await h.lists([1]);
  h.skip();
  h.leaveAndReturn();
  h.hidden.add("w1");
  await h.lists([1]);
  expect(h.clear()).toBe(false);
  h.hidden.clear();
  h.stack.refresh();
  await h.flush();
  expect(h.top()).toMatchObject({ kind: "rest", skipped: 1 });
  expect(h.clear()).toBe(false);
});

it("isn't clear until the phone can read the answers it holds", async () => {
  const before = harness([1]);
  await before.lists([1]);
  await before.answer();
  const h = harness([]);
  await h.outboxIs("loading");
  await h.setRecords(before.records().map((record) => ({ ...record, withheld: true })));
  await h.lists([]);
  expect(h.top()).toMatchObject({ list: "checking" });
  await h.outboxIs("failed");
  expect(h.top()).toMatchObject({ list: "failed" });
  await h.outboxIs("ready");
  expect(h.top()).toBe("q1 unsent");
  expect(h.stack.state()).toMatchObject({ placed: true, unreadable: true });
});

it("says an unsent answer's question can't be read only once a read failed", async () => {
  const h = harness([1]);
  h.threads.set("t1", "fails");
  const before = harness([1]);
  await before.lists([1]);
  await before.answer();
  void h.setRecords(before.records().map((record) => ({ ...record, withheld: true })));
  expect(h.stack.state()).toMatchObject({ standing: "unsent", unreadable: false });
  await h.flush();
  expect(h.stack.state()).toMatchObject({ standing: "unsent", unreadable: true });
  h.hidden.add("w1");
  h.stack.refresh();
  expect(h.stack.state()).toMatchObject({ unreadable: false, placed: false });
});

it("closes the answer when the screen stops, and takes no skip while an answer lands", async () => {
  const h = harness([1, 2]);
  await h.lists([2, 1]);
  expect(h.editor.state()).not.toBeNull();
  h.stop();
  expect(h.editor.state()).toBeNull();
  h.leaveAndReturn();
  await h.lists([2, 1]);
  await h.answer();
  expect(h.stack.state()).toMatchObject({ landing: true });
  h.skip();
  await h.lands();
  h.skip();
  expect(h.top()).toMatchObject({ kind: "rest", skipped: 1, sending: 1 });
});

it("keeps its place when a new question arrives", async () => {
  const h = harness([1, 2, 9]);
  await h.lists([2, 1]);
  await h.lists([9, 2, 1]);
  expect(h.top()).toBe("q2 open");
});

it("comes back from a chat to the question it was on, with its skips", async () => {
  const h = harness([1, 2, 3]);
  await h.lists([3, 2, 1]);
  h.skip();
  await h.flush();
  expect(h.top()).toBe("q2 open");
  h.leaveAndReturn();
  await h.flush();
  expect(h.editor.state()).toBeNull();
  expect(h.clear()).toBe(false);
  await h.lists([3, 2, 1]);
  expect(h.top()).toBe("q2 open");
  // Answered in that chat.
  h.threads.set("t2", "resolved");
  await h.lists([3, 1]);
  expect(h.top()).toBe("q1 open");
  h.skip();
  expect(h.top()).toMatchObject({ kind: "rest", skipped: 2 });
});
