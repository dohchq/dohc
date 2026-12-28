import { describe, expect, it, vi } from "vitest";
import {
  chatQuestionId,
  createNeedsYouStack,
  threadQuestionId,
  type ChatQuestion,
  type ThreadQuestion,
} from "./needsYouStack";

const chat = (name: string, askedAtMs: number): ChatQuestion => ({
  kind: "chat",
  id: chatQuestionId("room", name),
  threadId: "room",
  messageId: name,
  channelId: "shop",
  post: false,
  askedAtMs,
});
const thread = (name: string, askedAtMs: number, requestId = "ask"): ThreadQuestion => ({
  kind: "thread",
  id: threadQuestionId(name + requestId),
  source: { from: "widget", canvasId: "shop", linkId: name },
  title: name,
  requestId,
  askedAtMs,
});
const whole = <Question>(...questions: Question[]) => ({ questions, whole: true });
const part = <Question>(...questions: Question[]) => ({ questions, whole: false });

function setup(begun: Set<string> = new Set()) {
  const dropped = vi.fn();
  const stack = createNeedsYouStack({ begun: (id) => begun.has(id), dropped });
  return { stack, dropped, begun, top: () => stack.view().card?.id };
}

describe("needs you stack", () => {
  it("keeps next and skipped questions on the chosen canvas while the home count stays live", () => {
    const { stack, top } = setup();
    const a = chat("a", 1);
    const b = chat("b", 3);
    const other = { ...chat("other", 2), channelId: "fair" };
    stack.readChats(whole(a, other, b));
    stack.open((q) => q.kind === "chat" && q.channelId === "fair");
    expect(top()).toBe(other.id);
    stack.skip(other.id);
    expect(stack.view()).toMatchObject({ card: null, waiting: 3, skipped: 1 });
    stack.open((q) => q.kind === "chat" && q.channelId === "shop");
    expect(stack.view()).toMatchObject({ card: a, after: 1, skipped: 0 });
    stack.skip(a.id);
    expect(top()).toBe(b.id);
    stack.answered(b.id, "Sent");
    expect(stack.view()).toMatchObject({ card: null, waiting: 2, skipped: 1 });
    stack.unskip();
    stack.answered(a.id, "Sent");
    expect(stack.view()).toMatchObject({ card: null, waiting: 1, skipped: 0 });
    stack.close();
    stack.open();
    expect(top()).toBe(other.id);
  });

  it("picks up a restored Room without a new question read or losing skipped work", () => {
    const { stack, top } = setup();
    const a = chat("a", 1);
    const b = chat("b", 2);
    stack.readChats(whole(a, b));
    const placed = new Set([a.id]);
    stack.open((q) => placed.has(q.id));
    stack.skip(a.id);
    placed.add(b.id);
    stack.canvasesChanged();
    expect(top()).toBe(b.id);
    expect(stack.view().skipped).toBe(1);
  });

  it.each(["chats", "threads"])("shows the oldest question first when %s answer first", (first) => {
    const { stack, top } = setup();
    const older = thread("older", 10);
    const reads = [
      () => stack.readChats(whole(chat("newer", 20))),
      () => stack.readThreads(whole(older, thread("last", 30))),
    ];
    for (const read of first === "chats" ? reads : reads.reverse()) read();
    expect(top()).toBe(older.id);
    expect(stack.view()).toMatchObject({ waiting: 3, after: 2, skipped: 0 });
  });

  it("brings the next question once one is answered, and never the same one again", () => {
    const { stack, top, dropped } = setup();
    const [a, b] = [chat("a", 1), chat("b", 2)];
    stack.readChats(whole(a, b));
    stack.open();
    stack.answered(a.id, "Sent");
    expect(top()).toBe(b.id);
    const receipt = stack.view().sent;
    expect(receipt).toEqual({ question: a, words: "Sent" });
    expect(dropped).toHaveBeenCalledWith(a.id);
    // A read from before the answer still names it.
    stack.readChats(whole(a, b));
    expect(stack.view()).toMatchObject({ card: b, waiting: 1, after: 0 });
    expect(stack.view().sent).toBe(receipt);
    stack.answered(b.id, "Sent");
    expect(stack.view().sent).toEqual({ question: b, words: "Sent" });
  });

  it("keeps a receipt for a reply that arrived second without claiming it settled the question", () => {
    const { stack } = setup();
    const a = chat("a", 1);
    stack.readChats(whole(a));
    stack.open();
    stack.answered(a.id, "Sent", "sent-only");
    expect(stack.view().sent).toEqual({ question: null, words: "Sent" });
  });

  it("gives no receipt for an answer arriving after the person moved on", () => {
    const { stack } = setup();
    const [a, b] = [chat("a", 1), chat("b", 2)];
    stack.readChats(whole(a, b));
    stack.open();
    stack.skip(a.id);
    stack.answered(a.id, "Sent");
    expect(stack.view()).toMatchObject({ card: b, sent: null });
  });

  it("keeps a question answered elsewhere in place while the list is open", () => {
    const { stack } = setup();
    const [a, b] = [chat("a", 1), chat("b", 2)];
    stack.readChats(whole(a, b));
    stack.open();
    stack.readChats(whole(b));
    expect(stack.view()).toMatchObject({ card: a, ended: true, waiting: 1, after: 1 });
    stack.leave(a.id);
    expect(stack.view()).toMatchObject({ card: b, ended: false });
  });

  it("passes over a question answered elsewhere while the list is closed", () => {
    const { stack } = setup();
    const [a, b] = [chat("a", 1), chat("b", 2)];
    stack.readChats(whole(a, b));
    stack.readChats(whole(b));
    expect(stack.view()).toMatchObject({ card: b, ended: false, waiting: 1 });
  });

  it("keeps an ended question that holds the person's own words, even once closed", () => {
    const { stack, begun, dropped } = setup();
    const [a, b] = [chat("a", 1), chat("b", 2)];
    stack.readChats(whole(a, b));
    begun.add(a.id);
    stack.open();
    stack.readChats(whole(b));
    stack.close();
    expect(stack.view()).toMatchObject({ card: a, ended: true });
    expect(dropped).not.toHaveBeenCalled();
    stack.leave(a.id);
    expect(stack.view().card).toEqual(b);
    expect(dropped).toHaveBeenCalledWith(a.id);
  });

  it("dismisses a recovered answer in a widget without moving another card", () => {
    const { stack, begun, dropped } = setup();
    const [a, b] = [chat("a", 1), chat("b", 2)];
    stack.readChats(whole(a, b));
    begun.add(b.id);
    stack.readChats(whole(a));
    stack.leave(b.id);
    expect(stack.view()).toMatchObject({ card: a, unsent: 0 });
    expect(dropped).toHaveBeenCalledWith(b.id);
  });

  it("puts new questions behind the one on show", () => {
    const { stack, top } = setup();
    const a = chat("a", 5);
    stack.readChats(whole(a));
    stack.open();
    stack.readThreads(whole(thread("older", 1)));
    expect(top()).toBe(a.id);
    expect(stack.view().after).toBe(1);
  });

  it("skips without losing the question, and brings it back when asked", () => {
    const { stack, dropped } = setup();
    const [a, b] = [chat("a", 1), chat("b", 2)];
    stack.readChats(whole(a, b));
    stack.open();
    stack.skip(a.id);
    stack.skip(b.id);
    expect(stack.view()).toMatchObject({ card: null, waiting: 2, skipped: 2 });
    expect(dropped).not.toHaveBeenCalled();
    stack.unskip();
    expect(stack.view()).toMatchObject({ card: a, waiting: 2, skipped: 0 });
  });

  it("starts over with the skipped questions when the list is opened again", () => {
    const { stack } = setup();
    const a = chat("a", 1);
    stack.readChats(whole(a));
    stack.open();
    stack.skip(a.id);
    stack.close();
    expect(stack.view().card).toBeNull();
    stack.open();
    expect(stack.view()).toMatchObject({ card: a, skipped: 0 });
  });

  it("leaves a skipped question out of the count once it's answered elsewhere", () => {
    const { stack } = setup();
    const a = chat("a", 1);
    stack.readChats(whole(a));
    stack.open();
    stack.skip(a.id);
    stack.readChats(whole());
    expect(stack.view()).toEqual({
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
    });
  });

  it("keeps what a part list leaves out, as when T3 Code closes", () => {
    const { stack } = setup();
    const a = thread("a", 1);
    stack.readThreads(whole(a));
    stack.readThreads(part());
    expect(stack.view()).toMatchObject({ card: a, ended: false, waiting: 1 });
    stack.readThreads(whole());
    expect(stack.view()).toMatchObject({ card: null, waiting: 0 });
  });

  it("treats a thread's next question as a new one", () => {
    const { stack } = setup();
    const first = thread("a", 1, "first");
    const second = thread("a", 2, "second");
    stack.readThreads(whole(first));
    stack.open();
    stack.answered(first.id, "Sent");
    expect(stack.view().card).toBeNull();
    stack.readThreads(whole(second));
    expect(stack.view()).toMatchObject({ card: second, waiting: 1 });
  });

  it("one source's list says nothing of the other's questions", () => {
    const { stack } = setup();
    const a = chat("a", 1);
    stack.readChats(whole(a));
    stack.readThreads(whole());
    expect(stack.view()).toMatchObject({ card: a, waiting: 1 });
  });

  it("only acts on the question on show", () => {
    const { stack, top } = setup();
    const [a, b] = [chat("a", 1), chat("b", 2)];
    stack.readChats(whole(a, b));
    stack.open();
    stack.skip(b.id);
    stack.leave(a.id);
    expect(top()).toBe(a.id);
    expect(stack.view().skipped).toBe(0);
  });
});

it("skips past a question that ended, so its card never gets stuck", () => {
  const stack = createNeedsYouStack({ begun: () => false });
  stack.readChats({ questions: [chat("a", 1), chat("b", 2)], whole: true });
  stack.open();
  const ended = stack.view().card!.id;
  stack.readChats({ questions: [chat("b", 2)], whole: true });
  expect(stack.view()).toMatchObject({ ended: true, card: { id: ended } });
  stack.skip(ended);
  expect(stack.view()).toMatchObject({ ended: false, waiting: 1, skipped: 0 });
  expect(stack.view().card!.id).not.toBe(ended);
});

it("moves on from a question its card found ended, while a list still names it", () => {
  const { stack } = setup();
  const [a, b] = [thread("a", 1), thread("b", 2)];
  stack.readThreads(whole(a, b));
  stack.open();
  stack.ended(a.id, true);
  expect(stack.view()).toMatchObject({ card: a, ended: true, waiting: 1 });
  stack.readThreads(part(a, b));
  expect(stack.view()).toMatchObject({ card: a, ended: true, waiting: 1 });
  stack.leave(a.id);
  expect(stack.view()).toMatchObject({ card: b, ended: false, waiting: 1 });
  stack.readThreads(whole(a, b));
  expect(stack.view()).toMatchObject({ card: b, waiting: 1, after: 0 });
});

it("asks again once a list let the question go and names it again, as when an unlink is undone", () => {
  const { stack } = setup();
  const a = thread("a", 1);
  stack.readThreads(whole(a));
  stack.open();
  stack.ended(a.id, true);
  stack.leave(a.id);
  // T3 Code closing says nothing of the question.
  stack.readThreads(part());
  stack.readThreads(whole(a));
  expect(stack.view()).toMatchObject({ card: null, waiting: 0 });
  stack.readThreads(whole());
  stack.readThreads(whole(a));
  expect(stack.view()).toMatchObject({ card: a, ended: false, waiting: 1 });
});

it("keeps a skipped question's words in reach after it ended", () => {
  const { stack, begun, dropped } = setup();
  const [a, b] = [chat("a", 1), chat("b", 2)];
  stack.readChats(whole(a, b));
  stack.open();
  begun.add(a.id);
  stack.skip(a.id);
  stack.readChats(whole(b));
  expect(stack.view()).toMatchObject({ card: b, waiting: 1, skipped: 0, after: 1, unsent: 1 });
  expect(dropped).not.toHaveBeenCalled();
  stack.answered(b.id, "Sent");
  expect(stack.view()).toMatchObject({ card: a, ended: true, waiting: 0 });
  stack.leave(a.id);
  expect(dropped).toHaveBeenCalledWith(a.id);
});

it("keeps the words when the person skips a question that has just ended", () => {
  const { stack, begun, dropped } = setup();
  const [a, b] = [chat("a", 1), chat("b", 2)];
  stack.readChats(whole(a, b));
  stack.open();
  begun.add(a.id);
  stack.readChats(whole(b));
  stack.skip(a.id);
  stack.readChats(whole(b));
  expect(stack.view()).toMatchObject({ card: b, waiting: 1, skipped: 1, unsent: 1 });
  expect(dropped).not.toHaveBeenCalled();
  stack.unskip();
  stack.answered(b.id, "Sent");
  expect(stack.view()).toMatchObject({ card: a, ended: true });
});

it("still rechecks a question after an earlier one went without a word", () => {
  vi.useFakeTimers();
  try {
    const { stack } = setup();
    const a = thread("a", 1);
    const b = thread("b", 2);
    stack.readThreads(whole(a, b));
    stack.open();
    stack.ended(a.id, false);
    stack.leave(a.id);
    vi.setSystemTime(stack.view().recheckAt! + 100);
    // T3 Code closed, so its list can't say whether the first still waits.
    stack.readThreads(part(b));
    expect(stack.view()).toMatchObject({ unsure: true, recheckAt: null });
    stack.ended(b.id, false);
    expect(stack.view().recheckAt).toBeGreaterThan(Date.now());
    stack.readThreads(whole());
    expect(stack.view()).toMatchObject({ unsure: false, recheckAt: null });
  } finally {
    vi.useRealTimers();
  }
});

it("still rechecks a question when a chat list arrives just as its time comes", () => {
  vi.useFakeTimers();
  try {
    const { stack } = setup();
    const a = thread("a", 1);
    stack.readThreads(whole(a));
    stack.open();
    stack.ended(a.id, false);
    stack.leave(a.id);
    const at = stack.view().recheckAt!;
    vi.setSystemTime(at + 50);
    stack.readChats(whole());
    expect(stack.view()).toMatchObject({ unsure: true, recheckAt: at });
    stack.readThreads(whole(a));
    expect(stack.view()).toMatchObject({ card: a, unsure: false, recheckAt: null });
  } finally {
    vi.useRealTimers();
  }
});

it("believes a list that goes on naming a question which only read as closed", () => {
  vi.useFakeTimers();
  try {
    const { stack } = setup();
    const a = thread("a", 1);
    stack.readThreads(whole(a));
    stack.open();
    stack.ended(a.id, false);
    stack.leave(a.id);
    stack.readThreads(whole(a));
    expect(stack.view()).toMatchObject({ card: null, waiting: 0 });
    vi.setSystemTime(stack.view().recheckAt!);
    stack.readThreads(whole(a));
    expect(stack.view()).toMatchObject({ card: a, ended: false, waiting: 1, recheckAt: null });
  } finally {
    vi.useRealTimers();
  }
});
