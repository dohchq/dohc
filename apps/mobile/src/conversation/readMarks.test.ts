import { describe, expect, it } from "vitest";
import type { ChatMessage, GroupStream } from "../server/workspaceReads";
import {
  markShown,
  markShownLanes,
  markShownPosts,
  shownMessages,
  showsEveryMessage,
} from "./readMarks";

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
  const clearing: boolean[] = [];
  return {
    marks,
    clearing,
    data: {
      markRead: (threadId: string, messageId: string, clears: boolean) => {
        marks.push([threadId, messageId]);
        clearing.push(clears);
      },
    },
  };
}

describe("a screen's read marks", () => {
  it("mark each thread's newest message shown", () => {
    const { marks, data } = recorder();
    markShown(
      data,
      [
        message("message-1", "thread-a", 1),
        message("message-3", "thread-b", 3),
        message("message-2", "thread-a", 2),
      ],
      true,
      true,
    );
    expect(marks).toEqual([
      ["thread-a", "message-2"],
      ["thread-b", "message-3"],
    ]);
  });

  it("break a tie in time by code point, as the engine's byte order does", () => {
    for (const [earlier, later] of [
      ["message-", "message-\u{10000}"],
      ["message-", "message-\u{10000}"],
    ] as const) {
      for (const shown of [
        [message(earlier, "thread-a", 5), message(later, "thread-a", 5)],
        [message(later, "thread-a", 5), message(earlier, "thread-a", 5)],
      ]) {
        const { marks, data } = recorder();
        markShown(data, shown, true, true);
        expect(marks, JSON.stringify(later)).toEqual([["thread-a", later]]);
      }
    }
  });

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

  it("mark nothing without a store or messages", () => {
    const { marks, data } = recorder();
    markShown(null, [message("message-1", "thread-a", 1)], true, true);
    markShown(data, null, true, true);
    expect(marks).toEqual([]);
  });
});

describe("a thread opened at a message", () => {
  const thread = [
    message("message-1", "thread-a", 1),
    message("message-2", "thread-a", 2),
    message("message-3", "thread-a", 3),
    message("message-4", "thread-a", 4),
  ];

  it("is read through its anchor while the newer messages stay below the screen", () => {
    const { marks, data } = recorder();
    markShown(data, shownMessages(thread, "message-2", new Set()), true, true);
    markShown(
      data,
      shownMessages(thread, "message-2", new Set(["message-1", "message-2"])),
      true,
      true,
    );
    expect(marks).toEqual([
      ["thread-a", "message-2"],
      ["thread-a", "message-2"],
    ]);
  });

  it("is read through each newer message as it comes on screen, and not back when the person scrolls up", () => {
    const { marks, data } = recorder();
    const onScreen = new Set(["message-2", "message-3"]);
    markShown(data, shownMessages(thread, "message-2", onScreen), true, true);
    onScreen.add("message-1");
    markShown(data, shownMessages(thread, "message-2", onScreen), true, true);
    expect(marks).toEqual([
      ["thread-a", "message-3"],
      ["thread-a", "message-3"],
    ]);
  });

  it("is read through a message that arrives while the person is at the end, once it comes on screen", () => {
    const { marks, data } = recorder();
    const onScreen = new Set(["message-3", "message-4"]);
    const arrived = [...thread, message("message-5", "thread-a", 5)];
    markShown(data, shownMessages(arrived, "message-2", onScreen), true, true);
    onScreen.add("message-5");
    markShown(data, shownMessages(arrived, "message-2", onScreen), true, true);
    expect(marks).toEqual([
      ["thread-a", "message-4"],
      ["thread-a", "message-5"],
    ]);
  });

  it("marks without clearing while a newer message is below the screen, and clears once the newest shows", () => {
    const { marks, clearing, data } = recorder();
    const shown = (onScreen: ReadonlySet<string>) => {
      const messages = shownMessages(thread, "message-2", onScreen);
      markShown(data, messages, true, messages.length === thread.length);
    };
    shown(new Set(["message-2"]));
    shown(new Set(["message-2", "message-4"]));
    expect(marks).toEqual([
      ["thread-a", "message-2"],
      ["thread-a", "message-4"],
    ]);
    expect(clearing).toEqual([false, true]);
  });

  it("is read through its newest message without an anchor, or with one it lacks", () => {
    for (const anchor of [null, "message-9"]) {
      const { marks, data } = recorder();
      markShown(data, shownMessages(thread, anchor, new Set()), true, true);
      expect(marks, String(anchor)).toEqual([["thread-a", "message-4"]]);
    }
  });
});

describe("a stream's posts", () => {
  it("mark an unread post up to its own message, even with no replies to open, and leave read posts alone", () => {
    const { marks, data } = recorder();
    const posts = [message("message-a", "thread-a", 1), message("message-b", "thread-b", 2)];
    markShownPosts(data, posts, new Set(["thread-a"]), true);
    expect(marks).toEqual([["thread-a", "message-a"]]);
  });

  it("mark nothing while covered, or before the chat list's counts are read", () => {
    const { marks, data } = recorder();
    const posts = [message("message-a", "thread-a", 1)];
    markShownPosts(data, posts, new Set(["thread-a"]), false);
    markShownPosts(data, posts, null, true);
    expect(marks).toEqual([]);
  });
});

describe("a Group that takes posts and chat", () => {
  const items = [
    { lane: "posts" as const, message: message("post", "thread-post", 1) },
    { lane: "chat" as const, message: message("chat", "thread-chat", 2) },
  ];
  const unread = new Set(["thread-post", "thread-chat"]);
  const marked = (shown: "posts" | "chat" | null) => {
    const { marks, data } = recorder();
    markShownLanes(data, items, shown, unread, true, true);
    return marks;
  };

  it("marks only the lane on screen read", () => {
    expect(marked("posts")).toEqual([["thread-post", "post"]]);
    expect(marked("chat")).toEqual([["thread-chat", "chat"]]);
  });

  it("clears the chat lane's thread on a fresh screen, and never a post's", () => {
    for (const fresh of [true, false]) {
      const { marks, clearing, data } = recorder();
      markShownLanes(data, items, null, unread, true, fresh);
      expect(marks).toEqual([
        ["thread-chat", "chat"],
        ["thread-post", "post"],
      ]);
      expect(clearing, String(fresh)).toEqual([fresh, false]);
    }
  });

  it("marks both lanes where the stream shows them together", () => {
    expect(marked(null)).toEqual([
      ["thread-chat", "chat"],
      ["thread-post", "post"],
    ]);
  });
});

describe("a stream's chat lane", () => {
  const stream = (...messages: [threadId: string, at: number][]): GroupStream => ({
    kind: "stream",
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
