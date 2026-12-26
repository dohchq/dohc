import { describe, expect, it } from "vitest";
import { deferred } from "../server/testServer";
import type { AccountWorkspace } from "../server/api";
import type { NoticeRecord } from "../server/notices";
import type { WorkspaceList } from "../server/workspaceList";
import type { ChatMessage, ChatThread, MissingChat, Read } from "../server/workspaceReads";
import { createNoticeTargets, noticeAction, targetKey, type TargetRead } from "./noticeWrites";

const mention: NoticeRecord = {
  noticeId: "n1",
  changeSeq: 1,
  workspaceId: "w1",
  recipientShareId: null,
  kind: "mention",
  senderKind: "person",
  senderLabel: "Maya Chen",
  title: "Maya Chen mentioned you in #planning",
  body: "Can you check the train times?",
  target: { thread: "t1", message: "m1" },
  createdAtMs: 1000,
  readAtMs: null,
  dismissedAtMs: null,
  expiresAtMs: 10_000,
};

const trip: AccountWorkspace = {
  workspaceId: "w1",
  name: "Trip",
  canOpen: true,
  showOnPhone: true,
};
const listed: WorkspaceList = {
  status: "ready",
  workspaces: [trip],
  problem: null,
  pending: new Set(),
};

const message = (fields: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "m1",
  threadId: "t1",
  authorKind: "human",
  authorName: "Maya Chen",
  body: "Can you check the train times?",
  createdAtMs: 1,
  parentMessageId: null,
  attachments: [],
  needsDecision: false,
  decisionState: null,
  options: [],
  optionDetails: [],
  chosenOption: null,
  resolvedByMessageId: null,
  reactions: [],
  ...fields,
});
const thread = (messages: readonly ChatMessage[], id = "t1"): ChatThread => ({
  kind: "thread",
  id,
  title: "",
  messages,
});
const KEY = targetKey({ workspaceId: "w1", threadId: "t1" });
const readOf = (value: ChatThread): TargetRead => ({ kind: "read", thread: value });

const actionFor = (record: NoticeRecord, read: TargetRead) =>
  noticeAction(record, {
    list: listed,
    signIn: { isCurrent: () => true },
    reads: new Map([[KEY, read]]),
  });

describe("which Notice offers Reply", () => {
  it("does not label phone targets as computer-only when the workspace list failed", () => {
    const context = {
      list: { status: "failed", problem: "offline" } as const,
      signIn: null,
      reads: new Map(),
    };
    expect(noticeAction(mention, context).kind).toBe("pending");
    expect(noticeAction({ ...mention, target: { path: "notes.md" } }, context).kind).toBe(
      "pending",
    );
    expect(noticeAction({ ...mention, target: { path: "archive.zip" } }, context).kind).toBe(
      "elsewhere",
    );
  });

  it("checks the exact message ID and thread, never another message or its author", () => {
    // Another message in the thread, even by the same author, isn't the one the Notice names.
    expect(actionFor(mention, readOf(thread([message({ id: "m2" })]))).kind).toBe("open");
    // The message as another thread holds it, or a read of another thread.
    expect(actionFor(mention, readOf(thread([message({ threadId: "t2" })]))).kind).toBe("open");
    expect(actionFor(mention, readOf(thread([message()], "t2"))).kind).toBe("open");
    // Whoever wrote the message, an ordinary reply to it is a reply.
    expect(
      actionFor(mention, readOf(thread([message({ authorKind: "agent", authorName: "Nova" })])))
        .kind,
    ).toBe("reply");
    // A question in the message doesn't make Reply an answer.
    expect(
      actionFor(mention, readOf(thread([message({ needsDecision: true, decisionState: "open" })]))),
    ).toMatchObject({ kind: "reply" });
  });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const answer = (value: ChatThread): Read<ChatThread | MissingChat> => ({
  value,
  cursor: "0.1.1",
});

function harness(isCurrent = () => true) {
  const calls: {
    workspaceId: string;
    threadId: string;
    signal: AbortSignal;
    answer: ReturnType<typeof deferred<Read<ChatThread | MissingChat>>>;
  }[] = [];
  const targets = createNoticeTargets({
    signIn: { isCurrent },
    readChats: async () => ({ value: [], cursor: "0.0.0" }),
    read: (workspaceId, threadId, signal) => {
      const next = deferred<Read<ChatThread | MissingChat>>();
      calls.push({ workspaceId, threadId, signal, answer: next });
      return next.promise;
    },
  });
  return { targets, calls };
}
const T1 = { workspaceId: "w1", threadId: "t1", messageId: "m1" };

describe("the reads behind Reply", () => {
  it("drops an answer that comes after the sign-in changed, or after it stopped", async () => {
    let signedIn = true;
    const { targets, calls } = harness(() => signedIn);
    targets.want([T1, { ...T1, threadId: "t2" }]);
    signedIn = false;
    calls[0]?.answer.resolve(answer(thread([message()])));
    await settle();
    expect(targets.state().get(KEY)).toEqual({ kind: "reading" });
    // A sign-in that has ended asks nothing more.
    targets.want([{ ...T1, threadId: "t3" }]);
    expect(targets.retry(T1)).toBe(false);
    expect(calls).toHaveLength(2);

    const second = harness();
    second.targets.want([T1]);
    second.targets.stop();
    expect(second.calls[0]?.signal.aborted).toBe(true);
    second.calls[0]?.answer.resolve(answer(thread([message()])));
    await settle();
    expect(second.targets.state().get(KEY)).toBeUndefined();
    // The row on screen again, as when the screen's effect runs again, asks again.
    second.targets.want([T1]);
    expect(second.calls).toHaveLength(2);
  });
});

// An agent-run Notice from Nova whose target names an agent's open question.
const asked: NoticeRecord = {
  ...mention,
  noticeId: "n2",
  kind: "agent-run",
  senderKind: "agent",
  senderLabel: "Nova",
  title: "Nova is waiting for your answer",
  body: "Which return train?",
  target: { thread: "t1", run: "r1", message: "m1" },
};
const question = (fields: Partial<ChatMessage> = {}) =>
  message({
    authorKind: "agent",
    authorName: "Nova",
    body: "Which return train?",
    needsDecision: true,
    decisionState: "open",
    ...fields,
  });
const listedRead = (messages: readonly ChatMessage[]): TargetRead => ({
  kind: "read",
  thread: thread(messages),
  post: false,
});

describe("which Notice offers Answer", () => {
  const open = listedRead([question()]);

  it("checks the exact message, its thread, its author's kind and the decision, never a name or the prose", () => {
    for (const read of [
      listedRead([question({ id: "m2" })]),
      listedRead([question({ threadId: "t2" })]),
      { kind: "read", thread: thread([question()], "t2"), post: false } as const,
      listedRead([question({ authorKind: "human" })]),
      listedRead([question({ authorKind: "automation" })]),
      listedRead([question({ needsDecision: false, decisionState: null })]),
      listedRead([question({ decisionState: "resolved" })]),
      // A message that reads like a question, but asks no decision.
      listedRead([message({ authorKind: "agent", body: "Which return train should I use?" })]),
    ])
      expect(actionFor(asked, read).kind).toBe("open");
    // The Notice's sender doesn't have to be the question's author: the exact target decides, not a name.
    expect(actionFor({ ...asked, senderLabel: "Scout" }, open).kind).toBe("answer");
  });
});
