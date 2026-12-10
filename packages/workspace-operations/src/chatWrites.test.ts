import { describe, expect, it } from "vitest";
import {
  answerDecision,
  answerDecisions,
  postToGroup,
  reactToMessage,
  replyInThread,
  sendToStream,
} from "./chatWrites";
import { MemoryChatStore, memoryWriteHost } from "./testing/memoryChatStore";

// `findMessage` gives the host the hook a filtered store's host provides.
function trip(options: { findMessage?: boolean } = {}) {
  const store = new MemoryChatStore();
  const group = store.addChannel({ id: "channel-trip", name: "Trip" });
  const dm = store.addChannel({ id: "channel-ada", name: "Ada", kind: "dm" });
  const { host, commands } = memoryWriteHost(store, options);
  return { store, group, dm, host, commands };
}

function asked(store: MemoryChatStore, options?: readonly string[]) {
  store.addThread({ id: "thread-plan", channelId: "channel-trip", lane: "posts" });
  const question = store.addMessage({
    id: "question",
    threadId: "thread-plan",
    body: "Which day?",
  });
  store.addDecision("thread-plan", {
    messageId: question.id,
    state: "open",
    ...(options ? { options } : {}),
  });
  store.log.length = 0;
  return question;
}

describe("post and send", () => {
  it("starts a post thread in a Group", async () => {
    const { host, commands } = trip();
    const posted = await postToGroup(host, {
      channelId: "channel-trip",
      title: "Plan",
      body: "Where to?\r\n",
      threadId: "thread-new",
    });
    expect(posted).toMatchObject({
      threadId: "thread-new",
      thread: { lane: "posts", title: "Plan" },
      message: { body: "Where to?" },
    });
    expect(commands).toEqual([
      {
        start: {
          channelId: "channel-trip",
          lane: "posts",
          title: "Plan",
          threadId: "thread-new",
          body: "Where to?",
        },
      },
    ]);
  });

  it("sends into a Group's chat lane and returns the running thread, not the one proposed", async () => {
    const { host } = trip();
    const first = await sendToStream(host, {
      channelId: "channel-trip",
      body: "Who drives?",
      threadId: "thread-first",
    });
    const second = await sendToStream(host, {
      channelId: "channel-trip",
      body: "I can.",
      threadId: "thread-second",
    });
    expect(first.threadId).toBe("thread-first");
    expect(second.threadId).toBe("thread-first");
    expect(second.message.threadId).toBe("thread-first");
  });

  it.each([
    ["an empty body", { body: " \r\n" }, "The message is empty. Enter a message."],
    [
      "a body over 64 KiB",
      { body: "界".repeat(30_000) },
      "The message is longer than 64 KiB. Shorten it.",
    ],
    [
      "thirteen choices",
      { body: "Pick", options: Array.from({ length: 13 }, (_, index) => `Choice ${index}`) },
      "A poll has at most twelve choices.",
    ],
    [
      "a repeated choice",
      { body: "Pick", options: ["Monday", " Monday "] },
      "Each choice appears once.",
    ],
    [
      "a blank choice",
      { body: "Pick", options: ["Monday", "  "] },
      "Each choice is one line of at most 200 characters.",
    ],
    [
      "a two-line choice",
      { body: "Pick", options: ["Mon\nday"] },
      "Each choice is one line of at most 200 characters.",
    ],
    [
      "a long choice",
      { body: "Pick", options: ["x".repeat(201)] },
      "Each choice is one line of at most 200 characters.",
    ],
    [
      "an explanation for only some choices",
      { body: "Pick", options: ["Monday", "Tuesday"], optionDetails: ["Early"] },
      "Give one explanation per choice, or none.",
    ],
    [
      "a two-line explanation",
      { body: "Pick", options: ["Monday", "Tuesday"], optionDetails: ["Ear\nly", null] },
      "Each explanation is one line of at most 300 characters.",
    ],
    [
      "a long explanation",
      { body: "Pick", options: ["Monday", "Tuesday"], optionDetails: [null, "x".repeat(301)] },
      "Each explanation is one line of at most 300 characters.",
    ],
  ] as const)("refuses %s before the host is asked", async (_case, message, reason) => {
    const { store, host } = trip();
    await expect(postToGroup(host, { channelId: "channel-trip", ...message })).rejects.toThrow(
      reason,
    );
    await expect(sendToStream(host, { channelId: "channel-trip", ...message })).rejects.toThrow(
      reason,
    );
    await expect(replyInThread(host, { threadId: "thread-plan", ...message })).rejects.toThrow(
      reason,
    );
    expect(store.log).toEqual([]);
  });
});

describe("reply", () => {
  it("finds the parent through the host's hook, and refuses one from another thread, or none, before the host writes", async () => {
    const { store, host } = trip({ findMessage: true });
    asked(store);
    store.addThread({ id: "thread-other", channelId: "channel-trip" });
    store.addMessage({ id: "elsewhere", threadId: "thread-other" });
    store.log.length = 0;
    await replyInThread(host, {
      threadId: "thread-plan",
      parentMessageId: "question",
      body: "Monday",
    });
    expect(store.log).toEqual(["getMessage", "admit", "reply"]);
    store.log.length = 0;
    await expect(
      replyInThread(host, { threadId: "thread-plan", parentMessageId: "elsewhere", body: "Hi" }),
    ).rejects.toThrow("dohc: no such message in this thread: elsewhere");
    await expect(
      replyInThread(host, { threadId: "thread-plan", parentMessageId: "missing", body: "Hi" }),
    ).rejects.toThrow("message-not-found");
    expect(store.log).toEqual(["getMessage", "getMessage"]);
  });
});

describe("answer", () => {
  it("replies, then resolves with this reply, each stage under its own key", async () => {
    const { store, host, commands } = trip();
    asked(store, ["Monday", "Tuesday"]);
    const outcome = await answerDecision(host, {
      threadId: "thread-plan",
      body: "Monday",
      idempotencyKey: "reply-key",
      resolves: { messageId: "question", chosenOption: " Monday ", idempotencyKey: "decision-key" },
    });
    expect(outcome).toMatchObject({
      state: "resolved",
      message: { body: "Monday" },
      decision: { resolvedByMessageId: outcome.message.id, chosenOption: "Monday" },
    });
    expect(store.log).toEqual(["admit", "listThreadDecisions", "reply", "resolve"]);
    expect(commands).toEqual([
      { reply: { threadId: "thread-plan", body: "Monday", idempotencyKey: "reply-key" } },
      {
        resolve: {
          threadId: "thread-plan",
          messageId: "question",
          resolvedByMessageId: outcome.message.id,
          chosenOption: "Monday",
          idempotencyKey: "decision-key",
        },
      },
    ]);
  });

  it("keeps the reply and names the winner when another reply answered first", async () => {
    const { store, host } = trip();
    asked(store);
    store.addMessage({ id: "earlier", threadId: "thread-plan", body: "Friday" });
    store.decisions.get("thread-plan")![0]!.state = "resolved";
    store.decisions.get("thread-plan")![0]!.resolvedByMessageId = "earlier";
    const outcome = await answerDecision(host, {
      threadId: "thread-plan",
      body: "Monday",
      resolves: { messageId: "question" },
    });
    expect(outcome).toMatchObject({
      state: "lost",
      winnerMessageId: "earlier",
      decision: { resolvedByMessageId: "earlier" },
    });
    expect(store.messages.get("thread-plan")!.map((message) => message.id)).toEqual([
      "question",
      "earlier",
      outcome.message.id,
    ]);
  });

  // The engine trims with Rust's str::trim, Unicode White_Space only: it keeps U+FEFF and strips U+0085.

  it("refuses a question the thread doesn't have before the reply", async () => {
    const { store, host } = trip();
    asked(store);
    await expect(
      answerDecision(host, {
        threadId: "thread-plan",
        body: "Monday",
        resolves: { messageId: "missing" },
      }),
    ).rejects.toThrow("dohc: no such question in this thread: missing");
    expect(store.log).not.toContain("reply");
  });

  describe("multiple questions in one reply", () => {
    it("refuses duplicate or invalid targets before writing a reply", async () => {
      const { store, host } = trip();
      asked(store, ["Monday", "Tuesday"]);
      await expect(
        answerDecisions(host, {
          threadId: "thread-plan",
          body: "Monday",
          resolves: [
            { messageId: "question", chosenOption: "Monday" },
            { messageId: "question", chosenOption: "Tuesday" },
          ],
        }),
      ).rejects.toThrow("Duplicate question target: question");
      await expect(
        answerDecisions(host, {
          threadId: "thread-plan",
          body: "Friday",
          resolves: [{ messageId: "question", chosenOption: "Friday" }],
        }),
      ).rejects.toThrow("Pick one of the poll's choices.");
      expect(store.log).not.toContain("reply");
    });
  });

  it("writes no reply when its host never checked the question", async () => {
    const { store, host } = trip();
    asked(store, ["Monday", "Tuesday"]);
    const answer = host.answer;
    host.answer = (command, _checkTargets, use) => answer(command, async () => undefined, use);
    await expect(
      answerDecision(host, {
        threadId: "thread-plan",
        body: "Monday",
        resolves: { messageId: "question", chosenOption: "Monday" },
      }),
    ).rejects.toThrow("The question wasn't checked before the reply.");
    expect(store.log).not.toContain("reply");
    expect(store.messages.get("thread-plan")).toHaveLength(1);
  });
});

describe("react", () => {
  it("refuses a toggle, and through the host's hook a message from another thread, before the host writes", async () => {
    const { store, host } = trip({ findMessage: true });
    asked(store);
    const toggle = "toggle" as unknown as "added";
    await expect(
      reactToMessage(host, {
        threadId: "thread-plan",
        messageId: "question",
        emoji: "👍",
        state: toggle,
      }),
    ).rejects.toThrow("A reaction is added or removed.");
    await expect(
      reactToMessage(host, {
        threadId: "thread-other",
        messageId: "question",
        emoji: "👍",
        state: "added",
      }),
    ).rejects.toThrow("dohc: no such message in this thread: question");
    expect(store.log).toEqual(["getMessage"]);
  });
});
