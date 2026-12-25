import { describe, expect, it } from "vitest";
import type { ChatMessage, GroupStream } from "../server/workspaceReads";
import { markShown, showsEveryMessage } from "./readMarks";

const message = (id: string, threadId: string, createdAtMs: number): ChatMessage => ({
  id,
  threadId,
  authorKind: "human",
  authorName: "Maya Chen",
  body: "",
  createdAtMs,
  parentMessageId: null,
  attachments: [],
  needsDecision: false,
  decisionState: null,
  options: [],
  optionDetails: [],
  chosenOption: null,
  resolvedByMessageId: null,
  reactions: [],
});

function recorder() {
  const marks: Array<[threadId: string, messageId: string]> = [];
  return {
    marks,
    data: {
      markRead: (threadId: string, messageId: string) => void marks.push([threadId, messageId]),
    },
  };
}

describe("a screen's read marks", () => {
  it("mark nothing while another screen covers this one, and the newest message once it shows again", () => {
    const { marks, data } = recorder();
    const before = [message("message-1", "thread-a", 1)];
    markShown(data, before, true, true);
    const after = [...before, message("message-2", "thread-a", 2)];
    markShown(data, after, false, true);
    expect(marks).toEqual([["thread-a", "message-1"]]);
    markShown(data, after, true, true);
    expect(marks).toEqual([
      ["thread-a", "message-1"],
      ["thread-a", "message-2"],
    ]);
  });
});

describe("a mark", () => {
  it("says which of the thread's messages the screen shows, so one that arrives late is marked too", () => {
    const shown: (readonly string[])[] = [];
    const data = {
      markRead: (
        _thread: string,
        _message: string,
        _clears: boolean,
        ids: readonly string[] = [],
      ) => void shown.push(ids),
    };
    const before = [message("message-2", "thread-a", 2), message("message-3", "thread-b", 3)];
    markShown(data, before, true, true);
    markShown(data, [message("message-1", "thread-a", 1), ...before], true, true);
    expect(shown).toEqual([
      ["message-2"],
      ["message-3"],
      ["message-1", "message-2"],
      ["message-3"],
    ]);
  });
});

describe("a stream's chat lane", () => {
  const stream = (...messages: [threadId: string, at: number][]): GroupStream => ({
    kind: "stream",
    groupId: "g-1",
    name: "Trip",
    groupKind: "group",
    items: messages.map(([threadId, at]) => ({
      lane: "chat",
      message: message(`m-${at}`, threadId, at),
      replyCount: 0,
      lastReplyAtMs: null,
    })),
    readPosition: null,
  });

  it("clears only when it shows every message of each chat thread, so a reply it leaves out stays counted", () => {
    expect(showsEveryMessage(stream(["chat", 1], ["chat", 2]), { chat: 2 })).toBe(true);
    expect(showsEveryMessage(stream(["chat", 1], ["chat", 2]), { chat: 3 })).toBe(false);
    expect(showsEveryMessage(stream(["a", 1], ["b", 2]), { a: 1, b: 2 })).toBe(false);
    expect(showsEveryMessage(stream(["a", 1], ["b", 2]), { a: 1 })).toBe(true);
    expect(showsEveryMessage(stream(), {})).toBe(false);
  });
});
