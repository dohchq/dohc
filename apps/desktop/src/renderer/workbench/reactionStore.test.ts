// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { bridgeMock } from "./chatBridgeMock.testHarness";
import { createReactionStore } from "./reactionStore";

const toggle = {
  threadId: "thread",
  messageId: "message",
  viewerAuthorId: "me",
  emoji: "👍",
  nextState: "added",
} as const;

it("paints the current and queued intents when a settled cell is toggled again", async () => {
  const store = createReactionStore("home");
  const onError = vi.fn();
  const input = { ...toggle, onError };
  const reaction = {
    threadId: input.threadId,
    messageId: input.messageId,
    emoji: input.emoji,
    reactionId: "saved",
    authorId: "me",
    authorKind: "human",
    authorDisplayName: "Me",
  };
  bridgeMock.listChatReactions.mockResolvedValue({ viewerAuthorId: "me", reactions: [reaction] });
  store.toggle(input);
  await new Promise<void>(store.whenIdle);
  expect(store.view("thread").reactions).toEqual([reaction]);

  const write = deferred();
  bridgeMock.setChatReaction.mockReturnValueOnce(write.promise);
  store.toggle({ ...input, nextState: "removed" });
  expect(store.view("thread").reactions).toEqual([]);
  store.toggle(input);
  expect(store.view("thread").reactions).toMatchObject([{ authorId: "me" }]);
  write.resolve();
  await new Promise<void>(store.whenIdle);
  expect(store.view("thread").reactions).toEqual([reaction]);
  expect(onError).not.toHaveBeenCalled();
});

it("keeps an accepted reaction after a failed listing until a newer read covers it", async () => {
  const store = createReactionStore("home");
  const onError = vi.fn();
  const stale = store.ticket();
  const failure = new Error("offline");
  bridgeMock.listChatReactions.mockRejectedValueOnce(failure);
  store.toggle({ ...toggle, onError });
  await new Promise<void>(store.whenIdle);
  expect(onError).toHaveBeenCalledWith(
    expect.stringContaining("Your reaction was saved"),
    failure,
    expect.any(Function),
  );
  const accepted = store.view("thread");
  expect(accepted.reactions).toMatchObject([{ authorId: "me" }]);

  store.ingest([
    { threadId: "thread", reactions: [], ticket: stale },
    { threadId: "thread", reactions: [], messageIds: ["other"], ticket: store.ticket() },
  ]);
  expect(store.view("thread")).toBe(accepted);
  store.ingest([{ threadId: "thread", reactions: [], ticket: store.ticket() }]);
  expect(store.view("thread").reactions).toEqual([]);
});
