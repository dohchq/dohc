import { describe, expect, it } from "vitest";
import {
  clearedBy,
  clearStatus,
  type OutboxRecord,
  type WriteOutbox,
} from "../conversation/conversationWrites";
import { localOffers, maySend } from "../conversation/outboxMessages";
import type { LocalMark } from "../conversation/types";
import type { LocalActions } from "../conversation/useOutbox";
import { OutboxError } from "../server/outbox";
import type { ChatMessage, ChatThread } from "../server/workspaceReads";
import { answerLookup, answerView, createNoticeEditor, type NoticeEditor } from "./noticeAnswers";
import { isExpanded } from "./rowAccessibility";
import { verifiedQuestion, type MessageTarget, type TargetRead } from "./noticeWrites";

const SCOPE = { origin: "https://dohc.example", accountId: "u1" };

const question = (fields: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "q1",
  threadId: "t1",
  authorKind: "agent",
  authorName: "Scout",
  body: "Which return train?",
  createdAtMs: 1,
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
const thread = (messages: readonly ChatMessage[]): ChatThread => ({
  kind: "thread",
  id: "t1",
  title: "",
  messages,
});
// Workspace B: the Notice's own, while A is the one open.
const TARGET: MessageTarget = { workspaceId: "wB", threadId: "t1", messageId: "q1", answer: true };
const readOf = (messages: readonly ChatMessage[], post = false): TargetRead => ({
  kind: "read",
  thread: thread(messages),
  post,
});

function record(fields: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    ...SCOPE,
    workspaceId: "wB",
    operationId: "op-1",
    messageId: "m-op-1",
    sequence: 1,
    dependsOn: null,
    target: { kind: "thread", id: "t1" },
    write: {
      operation: "reply",
      args: { threadId: "t1", body: "19:52", resolves: { messageId: "q1", chosenOption: "19:52" } },
    },
    stage: "queued",
    attempted: false,
    withheld: false,
    pendingSinceMs: null,
    result: null,
    ...fields,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

function fakeOutbox() {
  const records: OutboxRecord[] = [];
  const enqueued: Parameters<WriteOutbox["enqueue"]>[0][] = [];
  const retried: string[] = [];
  let failure: OutboxError | null = null;
  let hold: Promise<void> | null = null;
  const outbox: WriteOutbox = {
    state: () => ({
      status: "ready",
      records,
      unreadable: [],
      deletion: "none",
      unconfirmed: [],
    }),
    subscribe: () => () => undefined,
    async enqueue(input) {
      enqueued.push(input);
      if (hold) await hold;
      if (failure) throw failure;
      const kept = record({ write: input.write, operationId: `op-${enqueued.length}` });
      records.push(kept);
      return kept;
    },
    async retryEnqueue(operationId) {
      retried.push(operationId);
      return record({ operationId });
    },
    discard: async () => undefined,
    wake: () => undefined,
  };
  return {
    outbox,
    records,
    enqueued,
    retried,
    fail: (error: OutboxError | null) => void (failure = error),
    holdUntil: (gate: Promise<void> | null) => void (hold = gate),
  };
}

function harness(read: TargetRead = readOf([question()])) {
  let signedIn = true;
  let current: TargetRead = read;
  let showing = true;
  const box = fakeOutbox();
  const editor = createNoticeEditor({
    signIn: { isCurrent: () => signedIn },
    outbox: box.outbox,
    enabled: true,
    // As the Notices screen verifies: the Notice's workspace still shows on the phone and the latest read shows the
    // question open.
    verify: (noticeId) =>
      noticeId === "relay:n1" && showing ? verifiedQuestion(TARGET, current) : null,
    answers: (target) =>
      answerLookup(box.outbox.state(), SCOPE)(target.workspaceId, target.messageId),
  });
  return {
    editor,
    box,
    signOut: () => void (signedIn = false),
    hide: () => void (showing = false),
    read: (next: TargetRead) => void (current = next),
  };
}

const visitOf = (editor: NoticeEditor) => {
  const visit = editor.state();
  if (!visit) throw new Error("No answer is open");
  return visit;
};

describe("answering a Notice's question in its row", () => {
  it("sends only to the Notice's own workspace, under the question's place, with resolves", async () => {
    const { editor, box } = harness();
    expect(editor.open("relay:n1")).toBe(true);
    expect(await editor.submit(visitOf(editor), "The 19:52")).toEqual({ kind: "kept" });
    expect(box.enqueued).toEqual([
      {
        workspaceId: "wB",
        write: {
          operation: "reply",
          args: {
            threadId: "t1",
            body: "The 19:52",
            parentMessageId: "q1",
            resolves: { messageId: "q1" },
          },
        },
      },
    ]);
    // Kept, the answer stays open until its field clears the text sent.
    expect(editor.state()).not.toBeNull();
  });

  it("places a poll's choice beside the poll, and a post's answer at its thread's top", async () => {
    const poll = question({ options: ["17:52", "19:52"], parentMessageId: "p0" });
    const { editor, box } = harness(
      readOf([question({ id: "p0", needsDecision: false, decisionState: null }), poll]),
    );
    editor.open("relay:n1");
    await editor.submit(visitOf(editor), "19:52", "19:52");
    expect(box.enqueued[0]?.write).toEqual({
      operation: "reply",
      args: {
        threadId: "t1",
        body: "19:52",
        parentMessageId: "p0",
        resolves: { messageId: "q1", chosenOption: "19:52" },
      },
    });

    const post = harness(readOf([question()], true));
    post.editor.open("relay:n1");
    await post.editor.submit(visitOf(post.editor), "Yes");
    expect(post.box.enqueued[0]?.write).toEqual({
      operation: "reply",
      args: { threadId: "t1", body: "Yes", resolves: { messageId: "q1" } },
    });
  });

  it("refuses a choice the poll doesn't offer", async () => {
    const { editor, box } = harness(readOf([question({ options: ["17:52"] })]));
    editor.open("relay:n1");
    expect(await editor.submit(visitOf(editor), "21:07", "21:07")).toEqual({ kind: "blocked" });
    expect(box.enqueued).toHaveLength(0);
  });

  it("sends once on a double tap", async () => {
    const { editor, box } = harness();
    editor.open("relay:n1");
    const gate = deferred();
    box.holdUntil(gate.promise);
    const visit = visitOf(editor);
    const first = editor.submit(visit, "Yes");
    const second = editor.submit(visit, "Yes");
    expect(await second).toEqual({ kind: "blocked" });
    gate.resolve();
    expect(await first).toEqual({ kind: "kept" });
    expect(box.enqueued).toHaveLength(1);
    // The question now has this phone's answer on its way, so it takes no other.
    expect(editor.open("relay:n1")).toBe(false);
  });

  it("asks nothing once the sign-in changed, the workspace hid, or a fresh read closed the question", async () => {
    const signedOut = harness();
    signedOut.editor.open("relay:n1");
    signedOut.signOut();
    expect(await signedOut.editor.submit(visitOf(signedOut.editor), "Yes")).toEqual({
      kind: "stale",
    });
    expect(signedOut.editor.open("relay:n1")).toBe(false);

    const hidden = harness();
    hidden.editor.open("relay:n1");
    hidden.hide();
    expect(await hidden.editor.submit(visitOf(hidden.editor), "Yes")).toEqual({ kind: "blocked" });

    const closed = harness();
    closed.editor.open("relay:n1");
    closed.read(readOf([question({ decisionState: "resolved" })]));
    expect(await closed.editor.submit(visitOf(closed.editor), "Yes")).toEqual({ kind: "blocked" });

    for (const { box } of [signedOut, hidden, closed]) expect(box.enqueued).toHaveLength(0);
  });

  it("drops a stale outcome when the sign-in changes during the enqueue", async () => {
    const { editor, box, signOut } = harness();
    editor.open("relay:n1");
    const gate = deferred();
    box.holdUntil(gate.promise);
    const pending = editor.submit(visitOf(editor), "Yes");
    signOut();
    gate.resolve();
    expect(await pending).toEqual({ kind: "stale" });
  });

  it("keeps a withheld answer under its operation ID, and Send retries that one", async () => {
    const { editor, box } = harness();
    editor.open("relay:n1");
    box.fail(new OutboxError("indeterminate", "op-held"));
    expect(await editor.submit(visitOf(editor), "Yes")).toEqual({
      kind: "withheld",
      operationId: "op-held",
    });
    // Its field clears the text, as for a kept answer, so it never goes again as another: the row's Send retries the
    // same operation.
    expect(editor.state()).not.toBeNull();
    expect(await editor.recovery.retry("op-held")).toEqual({ kind: "kept" });
    expect(box.retried).toEqual(["op-held"]);
    expect(box.enqueued).toHaveLength(1);
  });
});

const noActions: LocalActions = {
  blocked: false,
  problems: new Map(),
  send: () => undefined,
  discard: () => undefined,
  discardReaction: () => undefined,
  discardUnreadable: () => undefined,
  copy: () => undefined,
};

describe("what a Notice's row shows of its question", () => {
  it("finds only the account's answers in the Notice's workspace", () => {
    const box = fakeOutbox();
    box.records.push(
      record({ operationId: "mine" }),
      record({ operationId: "other-workspace", workspaceId: "wA" }),
      record({ operationId: "other-account", accountId: "u2" }),
    );
    const answers = answerLookup(box.outbox.state(), SCOPE)("wB", "q1");
    expect(answers.map((each) => each.operationId)).toEqual(["mine"]);
    expect(answerLookup(null, SCOPE)("wB", "q1")).toEqual([]);
  });
});

describe("an answer the person is still writing or sending", () => {
  const named = { threadId: "t1", messageId: "q1" };
  /** The row's view now, as a recycled row coming back on screen draws it. */

  it("closes a free answer only once its field cleared the text sent, so text typed meanwhile stays", async () => {
    const { editor } = harness();
    editor.open("relay:n1");
    const visit = visitOf(editor);
    editor.keepDraft(visit, "Yes, and");
    expect(await editor.submit(visit, "Yes")).toEqual({ kind: "kept" });
    // Kept, it stays open with what the field holds, until the field says it cleared the body sent.
    expect(editor.state()).toBe(visit);
    expect(editor.draft(visit)).toBe("Yes, and");

    // What the field reports: its text and revision, with the caret at the end, and its clear answers.
    let sequence = 0;
    const field = (text: string, revision: number, cleared: number, refused: number) => {
      sequence += 1;
      const end = text.length;
      return { text, revision, sequence, selectionStart: end, selectionEnd: end, cleared, refused };
    };
    // Sent at revision 3 under token 1. The field's own clear for that request closes it.
    const request = { revision: 3, token: 1 };
    expect(clearedBy(field("", 4, 1, 0), request)).toBe(true);
    // Text typed meanwhile: the field refuses, keeps it, and the answer stays open with Send on for the new text.
    const typed = field("Yes, and", 5, 0, 1);
    expect(clearedBy(typed, request)).toBe(false);
    expect(clearStatus(request, typed.revision, typed.refused)).toBe("settled");
    // Text still being composed: refused unchanged, so Send stays off for the body already kept.
    expect(clearedBy(field("Yes", 3, 0, 1), request)).toBe(false);
    expect(clearStatus(request, 3, 1)).toBe("refused");
    // An edit, or an earlier request's clear, closes nothing.
    expect(clearedBy(field("Ye", 4, 0, 0), request)).toBe(false);
    expect(clearedBy(field("", 4, 1, 0), { revision: 6, token: 2 })).toBe(false);
  });

  it("offers Discard on an answer still sending in a workspace the phone no longer shows, warning it may still send", async () => {
    const discarded: LocalMark[] = [];
    const { editor } = harness();
    const sending = answerView({
      noticeId: "relay:n1",
      shown: null,
      verified: null,
      showing: false,
      named,
      // Repeated 404s leave it sending, with no result.
      answers: [record({ stage: "sending", attempted: true })],
      editor,
      visit: null,
      actions: { ...noActions, discard: (mark) => void discarded.push(mark) },
    });
    expect(sending?.decision.state.kind).toBe("answering");
    const mark = sending?.marks[0];
    if (!sending || !mark) throw new Error("The row shows no answer");
    expect(mark.state.kind).toBe("sending");
    // The row opens to show it, with Discard and nothing else, and no Done.
    const row = {
      id: "relay:n1",
      relayId: "n1",
      senderKind: "agent" as const,
      senderLabel: "Nova",
      title: "Nova has a question",
      minutesAgo: 0,
      read: true,
      dismissible: true,
      answer: sending,
    };
    expect(isExpanded(row)).toBe(true);
    expect(localOffers(mark, { sendable: sending.sendable, discardsPending: true })).toEqual({
      send: false,
      copy: false,
      discard: true,
    });
    // Its request may have reached the server, so Discard warns that it may still send.
    expect(maySend(mark)).toBe(true);
    sending.actions.discard(mark);
    expect(discarded).toEqual([mark]);
    // Discard goes through this sign-in's recovery, whatever the list says.
    expect(
      await editor.recovery.discard({ kind: "record", operationId: mark.operationId }),
    ).toEqual({ kind: "discarded" });

    // One not yet tried has Discard too, still warning: it may start sending before the Discard does. Elsewhere, a
    // waiting message offers nothing.
    const waiting = { ...mark, state: { kind: "waiting" as const }, attempted: false };
    expect(localOffers(waiting, { sendable: false, discardsPending: true }).discard).toBe(true);
    expect(maySend(waiting)).toBe(true);
    expect(localOffers(waiting, { sendable: true, discardsPending: false }).discard).toBe(false);
  });
});
