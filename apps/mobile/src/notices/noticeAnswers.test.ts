import { chatMessage, queued } from "../server/testMessages";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../server/testServer";
import {
  clearedBy,
  clearStatus,
  type OutboxRecord,
  type WriteOutbox,
} from "../conversation/conversationWrites";
import { OutboxError } from "../server/outbox";
import { keptDisk } from "../server/testKeptDisk";
import { createAnswerDrafts, type AnswerDrafts } from "./answerDrafts";
import { questionId } from "./decisionStack";
import type { ChatMessage, ChatThread } from "../server/workspaceReads";
import { answerLookup, answerView, createNoticeEditor, type NoticeEditor } from "./noticeAnswers";
import { verifiedQuestion, type MessageTarget, type TargetRead } from "./noticeWrites";

const SCOPE = { origin: "https://dohc.example", accountId: "u1" };

const question = (fields: Partial<ChatMessage> = {}): ChatMessage =>
  chatMessage({
    id: "q1",
    threadId: "t1",
    authorKind: "agent",
    authorName: "Scout",
    body: "Which return train?",
    needsDecision: true,
    decisionState: "open",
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
const readOf = (messages: readonly ChatMessage[]): TargetRead => ({
  kind: "read",
  thread: thread(messages),
  post: false,
});

function record(fields: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    ...SCOPE,
    workspaceId: "wB",
    operationId: "op-1",
    messageId: "m-op-1",
    sequence: 1,
    ...queued,
    target: { kind: "thread", id: "t1" },
    write: {
      operation: "reply",
      args: { threadId: "t1", body: "19:52", resolves: { messageId: "q1", chosenOption: "19:52" } },
    },
    ...fields,
  };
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

function harness(
  read: TargetRead = readOf([question()]),
  drafts: AnswerDrafts | null = createAnswerDrafts(null),
) {
  let signedIn = true;
  let current: TargetRead = read;
  let showing = true;
  const box = fakeOutbox();
  const editor = createNoticeEditor({
    drafts,
    signIn: { isCurrent: () => signedIn },
    outbox: box.outbox,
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

function row(editor: NoticeEditor) {
  const verified = verifiedQuestion(TARGET, readOf([question()]));
  return answerView({
    noticeId: "relay:n1",
    shown: verified,
    verified,
    showing: true,
    named: TARGET,
    answers: [],
    editor,
    visit: visitOf(editor),
    actions: {
      blocked: false,
      problems: new Map(),
      send: vi.fn(),
      discard: vi.fn(),
      discardReaction: vi.fn(),
      discardUnreadable: vi.fn(),
      copy: vi.fn(),
    },
  })!;
}

describe("answering a Notice's question in its row", () => {
  it("drops only the visible answer on Cancel reply, keeping drafts across navigation", async () => {
    const disk = keptDisk();
    const drafts = createAnswerDrafts({
      store: disk.launch(),
      signIn: { origin: SCOPE.origin, userId: SCOPE.accountId, isCurrent: () => true },
      held: () => false,
    });
    await drafts.load();
    const { editor, box } = harness(undefined, drafts);
    const open = () => {
      expect(editor.open("relay:n1")).toBe(true);
      return row(editor);
    };
    const first = open();
    first.keepDraft("Porto album");
    await drafts.save();
    first.cancel("Porto album");
    expect(editor.state()).toBeNull();
    const second = open();
    expect(second.draft()).toBe("");
    await drafts.save();
    expect(disk.sql("SELECT question FROM answer_drafts")).toEqual([]);

    second.keepDraft("Porto album");
    first.cancel("Porto album");
    expect(second.draft()).toBe("Porto album");
    second.cancel();
    const resumed = open();
    expect(resumed.draft()).toBe("Porto album");
    drafts.set(questionId(TARGET), { selection: null, otherText: "Later thread edit" });
    resumed.cancel("Porto album");
    expect(open().draft()).toBe("Later thread edit");
    expect(box.enqueued).toEqual([]);
    await drafts.save();
  });

  it.each(["remounted", "reopened", "another editor", "local only"])(
    "keeps a pending answer on Cancel reply after a failed or uncertain Send (%s)",
    async (where) => {
      const drafts = where === "local only" ? null : createAnswerDrafts(null);
      const { editor, box } = harness(undefined, drafts);
      editor.open("relay:n1");
      const first = row(editor);
      first.keepDraft("Tuesday");
      const hold = deferred<void>();
      box.holdUntil(hold.promise);
      const reopen = where === "reopened" || where === "another editor";
      box.fail(reopen ? new OutboxError("indeterminate", "op-held") : new OutboxError("closed"));
      const pending = first.submit("Tuesday");
      const current = where === "another editor" ? harness(undefined, drafts).editor : editor;
      if (reopen) {
        editor.close();
        current.open("relay:n1");
      }
      const field = row(current);
      expect(field.draft()).toBe("Tuesday");
      field.cancel("Tuesday");
      hold.resolve();
      await pending;
      expect(box.enqueued).toHaveLength(1);
      if (drafts) {
        expect(current.state()).toBeNull();
        current.open("relay:n1");
      }
      expect(row(current).draft()).toBe("Tuesday");
    },
  );

  it("keeps Answer on the verified question while its draft loads, fails and retries", async () => {
    const disk = keptDisk();
    const key = questionId(TARGET);
    disk.sql(
      "INSERT INTO message_drafts (origin, account_id, workspace_id, chat_id, lane, text) VALUES (?, ?, ?, ?, ?, ?)",
      SCOPE.origin,
      SCOPE.accountId,
      "wB",
      "t1",
      "reply",
      "Lunch",
    );
    disk.sql(
      "INSERT INTO answer_drafts (origin, account_id, question, draft) VALUES (?, ?, ?, ?)",
      SCOPE.origin,
      SCOPE.accountId,
      key,
      JSON.stringify({ selection: null, otherText: "The 19:52" }),
    );
    const drafts = createAnswerDrafts({
      store: disk.launch(),
      signIn: { origin: SCOPE.origin, userId: SCOPE.accountId, isCurrent: () => true },
      held: () => false,
    });
    disk.failReads = /answer_drafts/;
    const reading = drafts.load();
    const { editor, box } = harness(undefined, drafts);
    // False tells Notices to leave the list and open an ordinary reply.
    expect(editor.open("relay:n1")).toBe(true);
    const visit = visitOf(editor);
    expect(drafts.state()).toBe("loading");
    expect(editor.draft(visit)).toBeNull();
    expect(editor.route(visit)?.params).toMatchObject({ answer: "q1", message: "q1" });
    await reading;
    expect(drafts.state()).toBe("read-failed");
    expect(editor.draft(visit)).toBeNull();
    expect(editor.route(visit)?.params).toMatchObject({ answer: "q1", message: "q1" });
    editor.keepDraft(visit, "Lunch");
    expect(await editor.submit(visit, "Lunch")).toEqual({ kind: "blocked" });
    disk.failReads = null;
    await drafts.load();
    expect(editor.state()).toBe(visit);
    expect(editor.draft(visit)).toBe("The 19:52");
    expect(box.enqueued).toEqual([]);
    await editor.submit(visit, "The 19:52");
    expect(box.enqueued).toMatchObject([
      {
        write: {
          args: { body: "The 19:52", parentMessageId: "q1", resolves: { messageId: "q1" } },
        },
      },
    ]);
    await drafts.save();
    expect(disk.sql("SELECT text FROM message_drafts")).toEqual([{ text: "Lunch" }]);
  });

  it("drops only the confirmed answer when the row closes during Send", async () => {
    for (const [result, remaining] of [
      ["kept", ""],
      ["edited", "Wednesday"],
      ["indeterminate", "Tuesday"],
      ["failed", "Tuesday"],
    ] as const) {
      const drafts = createAnswerDrafts(null);
      const { editor, box } = harness(undefined, drafts);
      const gate = deferred<void>();
      box.holdUntil(gate.promise);
      if (result === "indeterminate") box.fail(new OutboxError("indeterminate", "op-held"));
      if (result === "failed") box.fail(new OutboxError("closed"));
      editor.open("relay:n1");
      const visit = visitOf(editor);
      editor.keepDraft(visit, "Tuesday");
      const pending = editor.submit(visit, "Tuesday");
      editor.close();
      if (result === "edited") {
        editor.open("relay:n1");
        editor.keepDraft(visitOf(editor), "Wednesday");
      }
      gate.resolve();
      expect((await pending).kind).toBe("stale");
      expect(box.enqueued).toHaveLength(1);
      expect(drafts.text(questionId(TARGET)), result).toBe(remaining);
    }
  });

  it("keeps a failed alert apart from edits in a field that was emptied but is still open", () => {
    const drafts = createAnswerDrafts(null);
    const { editor, box } = harness(undefined, drafts);
    const key = questionId(TARGET);
    editor.open("relay:n1");
    const visit = visitOf(editor);
    const other = questionId({ ...TARGET, messageId: "q2" });
    expect(drafts.recover(other, "April", "r0")).toBe(other);
    editor.keepDraft(visit, "x");
    editor.keepDraft(visit, "");
    const copy = drafts.recover(key, "Tuesday", "r1")!;
    editor.keepDraft(visit, "W");
    expect(drafts.get(copy)?.otherText).toBe("Tuesday");
    expect(editor.draft(visit)).toBe("W");
    expect(box.enqueued).toEqual([]);
    editor.keepDraft(visit, "");
    editor.close();
    expect(drafts.recover(key, "Friday", "r2")).toBe(key);
  });

  it("resumes the exact question draft on Answer and Open after restart, only while verified", async () => {
    const disk = keptDisk();
    const launch = async () => {
      const drafts = createAnswerDrafts({
        store: disk.launch(),
        signIn: { origin: SCOPE.origin, userId: SCOPE.accountId, isCurrent: () => true },
        held: () => false,
      });
      await drafts.load();
      return drafts;
    };
    const before = await launch();
    before.set(questionId(TARGET), { selection: null, otherText: "The 19:52" });
    await before.save();
    disk.crash();
    const drafts = await launch();
    const { editor, box, read } = harness(undefined, drafts);
    editor.open("relay:n1");
    const visit = visitOf(editor);
    expect(editor.draft(visit)).toBe("The 19:52");
    editor.keepDraft(visit, "The 20:15");
    expect(editor.route(visit)?.params).toEqual({
      workspace: "wB",
      thread: "1",
      id: "t1",
      message: "q1",
      answer: "q1",
    });
    expect(drafts.get(questionId(TARGET))?.otherText).toBe("The 20:15");
    read(readOf([question({ decisionState: "resolved" })]));
    expect(editor.route(visit)).toBeNull();
    read(readOf([question({ deletedAtMs: 42 })]));
    expect(editor.route(visit)).toBeNull();
    expect(await editor.submit(visit, "The 20:15")).toEqual({ kind: "blocked" });
    editor.close();
    editor.keepDraft(visit, "");
    expect(drafts.get(questionId(TARGET))?.otherText).toBe("The 20:15");
    await drafts.save();
    expect(box.enqueued).toEqual([]);
  });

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

  it("sends once on a double tap", async () => {
    const { editor, box } = harness();
    editor.open("relay:n1");
    const gate = deferred<void>();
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
      unsent: true,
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

describe("an answer the person is still writing or sending", () => {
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
});
