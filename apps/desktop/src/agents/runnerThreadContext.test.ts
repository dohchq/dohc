import type { ChatMessage } from "@dohc/workspace-contracts/engine";
import { describe, expect, it } from "vitest";
import type { AwaitableAgentDispatchStore } from "./awaitableAgentDispatchStore";
import { buildRunnerThreadContext } from "./runnerThreadContext";

// A thread of `count` messages that alternate between the owner and Ana.
function thread(
  count: number,
  decisions: {
    messageId: string;
    resolvedByMessageId?: string;
    chosenOption?: string;
    options?: string[];
  }[] = [],
) {
  const messages = Array.from(
    { length: count },
    (_, order): ChatMessage =>
      ({
        id: `m${order}`,
        workspaceId: "w",
        threadId: "t",
        author: { kind: "human", displayName: order % 2 ? "Ana" : "Sam" },
        authorUserId: order % 2 ? "ana" : "owner",
        body: order % 2 ? `Ana's note ${order}` : `Sam's note ${order}`,
        createdAtMs: order,
        attachments: [],
      }) as ChatMessage,
  );
  const pages: number[] = [];
  const store = {
    getThread: async () => ({
      thread: {
        id: "t",
        workspaceId: "w",
        title: "",
        createdAtMs: Date.UTC(2026, 11, 21, 8, 30),
        updatedAtMs: 0,
        lane: "chat",
      },
      channel: { id: "c", name: "Shop", slug: "shop", kind: "channel" },
      messageCount: count,
    }),
    listMessagesPage: async (input: { afterMessageOrder?: number; limit: number }) => {
      const start = input.afterMessageOrder === undefined ? 0 : input.afterMessageOrder + 1;
      const page = messages.slice(start, start + input.limit);
      pages.push(page.length);
      const end = start + page.length;
      return { messages: page, nextAfterMessageOrder: end < count ? end - 1 : null };
    },
    listThreadDecisions: async () =>
      decisions.map((decision) => ({
        workspaceId: "w",
        threadId: "t",
        state: decision.resolvedByMessageId ? ("resolved" as const) : ("open" as const),
        atMs: 1,
        ...decision,
      })),
  };
  const dispatchStore = {
    getThreadDispatchPauseState: async () => null,
    latestRunForThread: async () => null,
  } as unknown as AwaitableAgentDispatchStore;
  const read = async (allAuthors = false, readEarlier = "dohc_read_chat", unrestricted = false) =>
    buildRunnerThreadContext({
      store: store as never,
      source: (await store.getThread()) as never,
      dispatchStore,
      workspaceId: "w" as never,
      threadId: "t" as never,
      askingMessageId: messages[count - 1 - ((count - 1) % 2)]!.id,
      runId: "current",
      readEarlier,
      keep: unrestricted ? undefined : (message) => allAuthors || message.authorUserId === "owner",
    });
  return { pages, read, messages };
}

describe("a run that may read only some of a thread", () => {
  it("keeps earlier readable context when a reply belongs to an omitted parent", async () => {
    const { messages, read } = thread(3);
    messages[2]!.parentMessageId = messages[1]!.id;
    const text = await read();
    expect(text).toContain("Sam's note 0");
    expect(text).toContain("Sam's note 2");
    expect(text).not.toContain("m1");
  });
  it("reads a 4,000-message thread in full pages", async () => {
    const { pages, read } = thread(4_000);
    const markdown = await read();
    expect(markdown).toContain("Sam's note 3998");
    expect(markdown).not.toContain("Ana");
    expect(pages.length).toBeLessThanOrEqual(8);
  });

  it("counts only the open decisions on messages it may read", async () => {
    const { read } = thread(4, [{ messageId: "m1" }]);
    expect(await read()).toContain("open decisions: none");
  });

  it("points the agent at the owner's answer even with a later reply", async () => {
    const { read } = thread(5, [
      { messageId: "m0", resolvedByMessageId: "m2", chosenOption: "Thu", options: ["Wed", "Thu"] },
    ]);
    const text = await read();
    expect(text).toContain("answer in m2");
    expect(text).toContain("Requests for this run: m4\n");
  });

  it("recovers an answered poll outside the newest page in an unrestricted conversation", async () => {
    const { messages, read } = thread(86, [
      { messageId: "m0", resolvedByMessageId: "m84", chosenOption: "B", options: ["A", "B"] },
    ]);
    messages[0]!.body = "Which launch?";
    expect(await read(true, "", true)).toContain("Which launch?");
  });

  it("keeps the answered poll and its work link across a long Room conversation", async () => {
    const { messages, read, pages } = thread(86, [
      { messageId: "m0", resolvedByMessageId: "m84", chosenOption: "B", options: ["A", "B"] },
      {
        messageId: "m1",
        resolvedByMessageId: "m84",
        chosenOption: "Private",
        options: ["Private"],
      },
      { messageId: "m2", resolvedByMessageId: "m4", chosenOption: "A", options: ["A", "B"] },
    ]);
    const poll = messages[0]!;
    poll.author = { kind: "agent", displayName: "Nova" };
    poll.body = `Which layout for @[work:${"a".repeat(43)}]?`;
    messages[84]!.body = "B\n\nKeep the typography from A.";
    const text = await read();

    expect(text).toContain("Requests for this run: m84\n");
    expect(text).toContain(poll.body);
    expect(text).toContain("answer in m84");
    expect(text).toContain("- [x] B");
    expect(text).toContain(messages[84]!.body);
    expect(text).not.toContain("Sam's note 2\n");
    expect(text).not.toMatch(/Private|Ana/);
    expect(pages).toEqual([86]);
  });

  it("keeps a branch's root and the poll answered by a second request when trimming long replies", async () => {
    const { messages, read } = thread(6, [
      { messageId: "m2", resolvedByMessageId: "m5", chosenOption: "Thu", options: ["Wed", "Thu"] },
    ]);
    for (const i of [2, 3, 4, 5]) messages[i]!.parentMessageId = "m0";
    messages[3]!.body = "noise".repeat(10_000);
    messages[5]!.agentRequests = [{ agentId: "nova", state: "running", runId: "current" }];
    const text = await read(true);
    expect(text).toContain("Requests for this run: m4, m5\n");
    expect(text).toContain("Sam's note 0");
    expect(text).toContain("answer in m5");
    expect(text).toContain("- [x] Thu");
    expect(text).not.toMatch(/noise|Ana's note 1/);
  });

  it.each([
    ["dohc_read_chat", "resolvedByMessageId: message-answer"],
    ["dohc chat show t --peek", "answer in msg_answer"],
  ])("matches an oversized question with %s before acting", async (command, marker) => {
    const { messages, read } = thread(3, [
      {
        messageId: "m0",
        resolvedByMessageId: "message-answer",
        chosenOption: "Thu",
        options: ["Wed", "Thu"],
      },
    ]);
    messages[0]!.body = "large".repeat(10_000);
    messages[2]!.id = "message-answer";
    const text = await read(false, command);
    expect(text).not.toContain("large");
    expect(text).toContain(marker);
    expect(text).toContain(command);
    expect(text).toContain("Sam's note 2");
  });

  it("treats a collaborator's later request and another run's messages as context", async () => {
    const { messages, read } = thread(4);
    messages[0]!.agentRequests = [{ agentId: "other", state: "running", runId: "other" }];
    messages[3]!.body = "Change the draft instead";
    const text = await read(true);
    expect(text).toContain("Change the draft instead");
    expect(text).toContain("Requests for this run: m2\n");
  });

  it("does not identify a trigger hidden by Room filtering", async () => {
    const { read, messages } = thread(3);
    messages[2]!.authorUserId = "ana";
    expect(await read()).not.toMatch(/Requests for this run|m2/);
  });

  it("leaves out the choice someone else's answer made", async () => {
    const { read } = thread(4, [
      { messageId: "m0", resolvedByMessageId: "m1", chosenOption: "Thu", options: ["Wed", "Thu"] },
    ]);
    const text = await read();
    expect(text).not.toContain("[x]");
    expect(text).not.toContain("answer in");
  });
});
