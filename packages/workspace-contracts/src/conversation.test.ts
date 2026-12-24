import { describe, expect, it } from "vitest";
import {
  answerPlace,
  continuesRun,
  splitThreads,
  type RunMessage,
  type ThreadMessage,
} from "./conversation";

const noon = new Date(2026, 10, 5, 12, 0).getTime();
const sam: RunMessage = {
  createdAtMs: noon,
  authorKind: "human",
  authorDisplayName: "Sam",
  authorGroup: "Sam",
  authorUserId: "account-a",
};
const later = (ms: number, changes: Partial<RunMessage> = {}): RunMessage => ({
  ...sam,
  createdAtMs: noon + ms,
  ...changes,
});

describe("a conversation's runs", () => {
  it("joins a message to the run before it only within its rules", () => {
    for (const [name, previous, message, joins] of [
      ["starts with the first message", undefined, sam, false],
      ["joins the same author a minute later", sam, later(60_000), true],
      ["joins up to just under 5 minutes", sam, later(5 * 60_000 - 1), true],
      ["splits at 5 minutes", sam, later(5 * 60_000), false],
      [
        "splits two people with the same name by their accounts",
        sam,
        later(60_000, { authorUserId: "account-b" }),
        false,
      ],
      ["splits a person and an agent", sam, later(60_000, { authorKind: "agent" }), false],
      [
        "splits two agents that share a group by their names",
        { ...sam, authorKind: "agent", authorDisplayName: "Nova" },
        later(60_000, { authorKind: "agent", authorDisplayName: "Orbit" }),
        false,
      ],
    ] as [string, RunMessage | undefined, RunMessage, boolean][]) {
      expect(continuesRun(previous, message), name).toBe(joins);
    }
  });
});

const message = (id: string, parentMessageId?: string | null): ThreadMessage => ({
  id,
  parentMessageId,
});
const ids = (messages: readonly ThreadMessage[] | undefined) => messages?.map(({ id }) => id);

describe("a conversation's threads", () => {
  it("keeps every message that isn't a reply in the stream, in order, and each reply in its parent's thread", () => {
    const threads = splitThreads([
      message("a"),
      message("b", null),
      message("a1", "a"),
      message("c"),
      message("a2", "a"),
    ]);
    expect(ids(threads.top)).toEqual(["a", "b", "c"]);
    expect([...threads.replies.keys()]).toEqual(["a"]);
    expect(ids(threads.replies.get("a"))).toEqual(["a1", "a2"]);
  });

  it("puts a reply to a reply in its first message's thread", () => {
    const threads = splitThreads([message("a"), message("a1", "a"), message("a1x", "a1")]);
    expect(ids(threads.top)).toEqual(["a"]);
    expect(ids(threads.replies.get("a"))).toEqual(["a1", "a1x"]);
    expect(threads.replies.has("a1")).toBe(false);
  });

  it("keeps a reply whose parent isn't given in the stream, with its own replies under it", () => {
    const threads = splitThreads([message("orphan", "not-loaded"), message("o1", "orphan")]);
    expect(ids(threads.top)).toEqual(["orphan"]);
    expect(ids(threads.replies.get("orphan"))).toEqual(["o1"]);
  });
});

describe("where an answer goes", () => {
  const question = (changes: Partial<ThreadMessage> & { threadId?: string } = {}) => ({
    id: "q-1",
    threadId: "thread-lane",
    parentMessageId: null,
    ...changes,
  });

  it("puts a free answer under the first message of the question's chain", () => {
    const parents = new Map<string, string | null>([
      ["root", null],
      ["middle", "root"],
    ]);
    const nested = question({ parentMessageId: "middle" });
    expect(answerPlace(nested, (id) => parents.get(id), { post: false, beside: false })).toEqual({
      threadId: "thread-lane",
      parentMessageId: "root",
    });
    // A question at the top of the conversation takes its answer under itself.
    expect(answerPlace(question(), () => undefined, { post: false, beside: false })).toEqual({
      threadId: "thread-lane",
      parentMessageId: "q-1",
    });
    // A parent the reader doesn't have ends the chain at the question.
    expect(
      answerPlace(question({ parentMessageId: "unread" }), () => undefined, {
        post: false,
        beside: false,
      }),
    ).toEqual({ threadId: "thread-lane", parentMessageId: "q-1" });
  });

  it("puts an answer beside the question under the question's own parent", () => {
    expect(answerPlace(question(), () => undefined, { post: false, beside: true })).toEqual({
      threadId: "thread-lane",
      parentMessageId: null,
    });
    expect(
      answerPlace(question({ parentMessageId: "root" }), () => null, { post: false, beside: true }),
    ).toEqual({ threadId: "thread-lane", parentMessageId: "root" });
  });

  it("puts a post's answer at the top of the post's own thread", () => {
    const asked = question({ threadId: "thread-post", parentMessageId: "root" });
    for (const beside of [true, false])
      expect(answerPlace(asked, () => null, { post: true, beside })).toEqual({
        threadId: "thread-post",
        parentMessageId: null,
      });
  });
});
