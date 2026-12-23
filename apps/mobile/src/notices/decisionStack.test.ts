import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OutboxRecord, WriteOutbox } from "../conversation/conversationWrites";
import { createPollDraftStore } from "../conversation/pollDrafts";
import {
  NO_QUESTIONS,
  type OpenQuestionList,
  type OpenQuestionStore,
} from "../server/openQuestions";
import type { ChatMessage, ChatThread, MissingChat } from "../server/workspaceReads";
import { allClear, createDecisionStack, LANDS_MS, questionId } from "./decisionStack";
import { answerLookup, createNoticeEditor, type NoticeEditor } from "./noticeAnswers";
import { createNoticeTargets, type MessageTarget } from "./noticeWrites";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const SCOPE = { origin: "https://dohc.example", accountId: "u1" };
const asked = (n: number, workspaceId = "w1") => ({
  workspaceId,
  threadId: `t${n}`,
  messageId: `q${n}`,
  askedAtMs: n,
});
const id = (n: number, workspaceId = "w1") => questionId(asked(n, workspaceId));
const message = (n: number, fields: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `q${n}`,
  threadId: `t${n}`,
  authorKind: "agent",
  authorName: "Nova",
  body: `Question ${n}?`,
  createdAtMs: n,
  parentMessageId: null,
  attachments: [],
  needsDecision: true,
  decisionState: "open",
  options: [],
  optionDetails: [],
  chosenOption: null,
  resolvedByMessageId: null,
  reactions: [],
  ...fields,
});

function harness(first: readonly number[]) {
  // The server: its open questions, and each thread's state.
  const threads = new Map<string, "open" | "resolved" | "missing" | "fails">();
  for (const n of first) threads.set(`t${n}`, "open");
  const reads: string[] = [];
  const hidden = new Set<string>();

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
  const outboxListening = new Set<() => void>();
  const setRecords = async (next: OutboxRecord[]) => {
    records = next;
    for (const listener of [...outboxListening]) listener();
    await flush();
  };
  let kept = 0;
  const outbox: WriteOutbox = {
    state: () => ({ status: "ready", records, unreadable: [], deletion: "none", unconfirmed: [] }),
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
        dependsOn: null,
        target: { kind: "thread", id: threadId },
        write: input.write,
        stage: "queued",
        attempted: false,
        withheld: false,
        pendingSinceMs: null,
        result: null,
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
      const state = threads.get(threadId);
      if (state === "fails") throw new Error("offline");
      const n = Number(threadId.slice(1));
      const value: ChatThread | MissingChat =
        state === undefined || state === "missing"
          ? { kind: "missing" }
          : {
              kind: "thread",
              id: threadId,
              title: "",
              messages: [message(n, { decisionState: state })],
            };
      return { value, cursor: "0.0.0" };
    },
    readChats: async () => ({ value: [], cursor: "0.0.0" }),
  });
  const answers = (target: MessageTarget) =>
    answerLookup(outbox.state(), SCOPE)(target.workspaceId, target.messageId);
  const drafts = createPollDraftStore();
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
    shows: (workspaceId) => !hidden.has(workspaceId),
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
    clear: () => allClear(stack.state()),
  };
}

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

it("lands each answer, brings the next, and is all clear only once a later list is empty", async () => {
  const h = harness([1, 2]);
  await h.lists([2, 1]);
  expect((await h.answer()).kind).toBe("kept");
  expect(h.top()).toBe("q2 sending");
  await h.lands();
  expect(h.top()).toBe("q1 open");
  await h.answer();
  await h.lands();
  expect(h.top()).toEqual({ kind: "rest", skipped: 0, sending: 2, list: "whole" });
  expect(h.clear()).toBe(false);
  await h.saves("op-1");
  await h.saves("op-2");
  expect(h.done).toEqual(["q2", "q1"]);
  // Both are saved, but the list on hand is from before.
  expect(h.top()).toEqual({ kind: "rest", skipped: 0, sending: 0, list: "checking" });
  expect(h.rereads()).toBe(2);
  await h.lists([]);
  expect(h.clear()).toBe(true);
});

it("passes over a question answered elsewhere, or that its thread no longer shows", async () => {
  const h = harness([1, 2, 3]);
  h.threads.set("t3", "resolved");
  h.threads.set("t2", "missing");
  await h.lists([3, 2, 1]);
  expect(h.top()).toBe("q1 open");
  // Answered on the desktop while it's on top.
  await h.lists([]);
  expect(h.clear()).toBe(true);
  // Asked again since: a later list names it, so it's read again.
  await h.lists([1]);
  expect(h.top()).toBe("q1 open");
});

it("keeps a skipped question and its draft, and isn't clear until it's answered", async () => {
  const h = harness([1, 2]);
  await h.lists([2, 1]);
  h.drafts.set(id(2), { selection: null, otherText: "Half a thought" });
  h.stack.skip();
  await h.flush();
  expect(h.top()).toBe("q1 open");
  h.stack.skip();
  expect(h.top()).toEqual({ kind: "rest", skipped: 2, sending: 0, list: "whole" });
  expect(h.clear()).toBe(false);
  h.stack.unskip();
  await h.flush();
  expect(h.top()).toBe("q2 open");
  expect(h.drafts.get(id(2))?.otherText).toBe("Half a thought");
  h.stack.skip();
  h.stack.skip();
  // Answered elsewhere, a skipped question holds nothing back.
  await h.lists([]);
  expect(h.clear()).toBe(true);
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
  h.threads.set("t1", "open");
  h.stack.retry();
  await h.flush();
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

it("keeps the question being answered when another answer wins, without reading it forever", async () => {
  const h = harness([1, 2]);
  await h.lists([2, 1]);
  h.drafts.set(id(2), { selection: null, otherText: "Mine" });
  h.threads.set("t2", "resolved");
  h.reads.length = 0;
  await h.lists([1]);
  await h.flush();
  expect(h.top()).toBe("q2 done");
  expect(h.reads).toEqual(["t2"]);
  await h.lists([1]);
  expect(h.reads.length).toBeLessThanOrEqual(2);
  h.stack.skip();
  await h.flush();
  expect(h.top()).toBe("q1 open");
  await h.lists([]);
  expect(h.clear()).toBe(true);
});

it("keeps its place when a new question arrives, and drops a workspace that stops showing", async () => {
  const h = harness([1, 2, 9]);
  await h.lists([2, 1]);
  await h.lists([9, 2, 1]);
  expect(h.top()).toBe("q2 open");
  h.hidden.add("w1");
  h.publish({});
  await h.flush();
  expect(h.top()).toMatchObject({ kind: "rest", skipped: 0 });
});

it("comes back from a chat to the question it was on, with its skips", async () => {
  const h = harness([1, 2, 3]);
  await h.lists([3, 2, 1]);
  h.stack.skip();
  await h.flush();
  expect(h.top()).toBe("q2 open");
  h.leaveAndReturn();
  await h.flush();
  expect(h.top()).toBe("q2 open");
  expect(h.clear()).toBe(false);
  await h.lists([3, 2, 1]);
  expect(h.top()).toBe("q2 open");
  // Answered in that chat.
  h.threads.set("t2", "resolved");
  await h.lists([3, 1]);
  expect(h.top()).toBe("q1 open");
  h.stack.skip();
  expect(h.top()).toMatchObject({ kind: "rest", skipped: 2 });
});
