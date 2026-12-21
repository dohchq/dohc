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
  const read = (readEarlier?: string) =>
    buildRunnerThreadContext({
      ...(readEarlier ? { readEarlier } : {}),
      store: store as never,
      dispatchStore,
      workspaceId: "w" as never,
      threadId: "t" as never,
      askingMessageId: `m${count - 1 - ((count - 1) % 2)}`,
      keep: (message) => message.authorUserId === "owner",
    });
  return { pages, read };
}

describe("a run that may read only some of a thread", () => {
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

  it("leaves out the choice someone else's answer made", async () => {
    const { read } = thread(4, [
      { messageId: "m0", resolvedByMessageId: "m1", chosenOption: "Thu", options: ["Wed", "Thu"] },
    ]);
    expect(await read()).not.toContain("[x]");
  });

  it("says how to read the earlier messages it may read", async () => {
    const { read } = thread(4_000);
    expect(await read("dohc chat read t")).toContain("Read them with `dohc chat read t`.");
  });

  it("heads the thread with the Room's name and when the thread started", async () => {
    const { read } = thread(4);
    expect(await read()).toContain("Shop · 2026-12-21 08:30:00 UTC");
  });
});
