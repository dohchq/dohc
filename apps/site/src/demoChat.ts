import { extractChatFileReferences } from "../../../packages/workspace-contracts/src/chatMentions";

// The people in the trip workspace. They are sample teammates: their words
// are seeded or scripted, and only "You" is the visitor.
export const DEMO_PEOPLE = {
  you: { name: "You", kind: "human" },
  sam: { name: "Sam", kind: "human" },
  priya: { name: "Priya", kind: "human" },
  jonas: { name: "Jonas", kind: "human" },
  mei: { name: "Mei", kind: "human" },
  "sam-agent": { name: "Sam's agent", kind: "agent" },
} as const;
export type DemoPerson = keyof typeof DEMO_PEOPLE;

type DemoMessage = {
  id: string;
  threadId: string;
  author: DemoPerson | { automation: string; automationId: string; collectionPath: string };
  body: string;
  createdAtMs: number;
  mentions: string[];
  // The comment this one answers, in a post's thread.
  parentMessageId?: string;
};
type DemoLane = "posts" | "chat";
type DemoThread = {
  id: string;
  channelId: string | null;
  lane: DemoLane;
  path: string | null;
  createdAtMs: number;
  revision: number;
  read: number;
};
export type DemoChat = {
  channels: Array<{ id: string; name: string; type: DemoLane | "both"; createdAtMs: number }>;
  threads: DemoThread[];
  messages: DemoMessage[];
  reactions: Array<{ threadId: string; messageId: string; emoji: string }>;
  // The Groups the visitor moved to Archived.
  archived: string[];
};

const MINUTE = 60_000;

function seedThread(
  chat: DemoChat,
  place: { channelId: string; lane?: DemoLane } | { path: string },
  posts: ReadonlyArray<[DemoPerson, string, number]>,
  now: number,
): void {
  const id = `thread-${chat.threads.length + 1}`;
  const createdAtMs = now - (posts[0]?.[2] ?? 0) * MINUTE;
  chat.threads.push({
    id,
    channelId: "channelId" in place ? place.channelId : null,
    lane: ("lane" in place && place.lane) || "posts",
    path: "path" in place ? place.path : null,
    createdAtMs,
    revision: posts.length,
    read: posts.length,
  });
  for (const [author, body, minutesAgo] of posts) {
    chat.messages.push(message(id, chat.messages.length, author, body, now - minutesAgo * MINUTE));
  }
}

function message(
  threadId: string,
  index: number,
  author: DemoMessage["author"],
  body: string,
  createdAtMs: number,
): DemoMessage {
  return {
    id: `message-${index + 1}-${createdAtMs.toString(36)}`,
    threadId,
    author,
    body,
    createdAtMs,
    mentions: extractChatFileReferences(body).map((reference) => reference.path),
  };
}

export function seedDemoChat(now: number): DemoChat {
  const chat: DemoChat = {
    channels: [
      {
        id: "channel-trip",
        name: "lisbon-trip",
        type: "both",
        createdAtMs: now - 3 * 1440 * MINUTE,
      },
      {
        id: "channel-bookings",
        name: "bookings",
        type: "posts",
        createdAtMs: now - 3 * 1440 * MINUTE,
      },
    ],
    threads: [],
    messages: [],
    reactions: [],
    archived: [],
  };
  seedThread(
    chat,
    { channelId: "channel-trip" },
    [
      ["sam", "Who's sorting the Sintra cottage? It goes fast on weekends.", 90],
      ["priya", "I'll book it tonight. Jonas and I are in it, so I put us both in Guests.", 80],
      ["you", "Thanks! Mei still needs a room. I left her as Not booked.", 10],
    ],
    now,
  );
  seedThread(
    chat,
    { channelId: "channel-trip" },
    [
      ["sam", "Asked my agent for a page that shows who lands when.", 65],
      [
        "sam-agent",
        "Done: Trip planner, under Apps. It reads Guests, so it changes when Guests does. The plan is in @[Trip plan.md].",
        60,
      ],
    ],
    now,
  );
  seedThread(
    chat,
    { channelId: "channel-bookings" },
    [
      ["you", "Flat's booked for the 14th to the 17th.", 1440],
      ["you", "Deposit is in @[Budget.md].", 1439],
      ["sam", "Paid my share. Ticked it in Guests.", 1330],
    ],
    now,
  );
  seedThread(
    chat,
    { channelId: "channel-trip", lane: "chat" },
    [
      ["jonas", "Landing 9:40 on Saturday. Anyone else on that flight?", 45],
      ["priya", "Same one. Cottage key is under the blue pot.", 40],
      ["mei", "Still looking at Sunday trains. Will shout once I've booked.", 20],
    ],
    now,
  );
  seedThread(chat, { path: "Budget.md" }, [["sam", "Who still owes a deposit?", 120]], now);
  return chat;
}

function threadMessages(chat: DemoChat, threadId: string): DemoMessage[] {
  return chat.messages.filter((each) => each.threadId === threadId);
}

function authorOf(author: DemoMessage["author"]) {
  if (typeof author === "string") {
    const person = DEMO_PEOPLE[author];
    return {
      authorKind: person.kind,
      authorDisplayName: person.name,
      presentation: { group: `demo-${author}`, hue: null, self: author === "you" },
    };
  }
  return {
    authorKind: "automation" as const,
    authorDisplayName: author.automation,
    automation: { automationId: author.automationId, collectionPath: author.collectionPath },
    presentation: { group: `demo-automation-${author.automationId}`, hue: null, self: false },
  };
}

export function demoMessageRecord(entry: DemoMessage) {
  return {
    id: entry.id,
    threadId: entry.threadId,
    body: entry.body,
    createdAtMs: entry.createdAtMs,
    ...(entry.parentMessageId ? { parentMessageId: entry.parentMessageId } : {}),
    ...authorOf(entry.author),
  };
}

function reactionRecords(chat: DemoChat, messageId: string) {
  return chat.reactions
    .filter((each) => each.messageId === messageId)
    .map((each) => demoReactionRecord(each.threadId, each.messageId, each.emoji, "added"));
}

export function demoReactionRecord(
  threadId: string,
  messageId: string,
  emoji: string,
  state: "added" | "removed",
) {
  return {
    threadId,
    messageId,
    emoji,
    state,
    reactionId: `reaction-${messageId}-${emoji}`,
    authorId: "demo-user",
    authorKind: "human" as const,
    authorDisplayName: "You",
  };
}

function unread(chat: DemoChat, thread: DemoThread): number {
  return threadMessages(chat, thread.id)
    .slice(thread.read)
    .filter((each) => each.author !== "you").length;
}

export function demoThreadRecord(chat: DemoChat, thread: DemoThread) {
  const messages = threadMessages(chat, thread.id);
  const opening = messages[0];
  const updatedAtMs = messages.at(-1)?.createdAtMs ?? thread.createdAtMs;
  const title = (opening?.body ?? "New thread").slice(0, 200);
  return {
    id: thread.id,
    title,
    createdAtMs: thread.createdAtMs,
    updatedAtMs,
    channelId: thread.channelId ?? "",
    messageCount: messages.length,
    lastReadSequence: thread.read,
    unreadCount: unread(chat, thread),
    openDecisionCount: 0,
    ...(opening
      ? {
          openingMessage: {
            id: opening.id,
            bodySnippet: opening.body.slice(0, 500),
            createdAtMs: opening.createdAtMs,
            reactions: reactionRecords(chat, opening.id),
            ...authorOf(opening.author),
          },
        }
      : {}),
  };
}

export function demoChannelRecords(chat: DemoChat) {
  return chat.channels.map((channel) => {
    const threads = chat.threads.filter((thread) => thread.channelId === channel.id);
    return {
      id: channel.id,
      name: channel.name,
      slug: channel.name,
      kind: "channel" as const,
      type: channel.type,
      createdAtMs: channel.createdAtMs,
      updatedAtMs: Math.max(
        channel.createdAtMs,
        ...threads.map((thread) => demoThreadRecord(chat, thread).updatedAtMs),
      ),
      threadCount: threads.length,
      unreadCount: threads.reduce((sum, thread) => sum + unread(chat, thread), 0),
    };
  });
}

export function demoFileThreadRecords(chat: DemoChat) {
  return chat.threads.flatMap((thread) => {
    if (thread.path === null) return [];
    const { id, title, createdAtMs, updatedAtMs } = demoThreadRecord(chat, thread);
    return [{ id, title, createdAtMs, updatedAtMs, path: thread.path }];
  });
}

export function demoFeed(chat: DemoChat) {
  return chat.threads
    .flatMap((thread) => {
      const channel = chat.channels.find((each) => each.id === thread.channelId);
      const opening = threadMessages(chat, thread.id)[0];
      if (!channel || !opening || thread.lane !== "posts") return [];
      const { id, title, createdAtMs, updatedAtMs } = demoThreadRecord(chat, thread);
      return [
        {
          message: demoMessageRecord(opening),
          thread: { id, title, createdAtMs, updatedAtMs },
          channel: {
            id: channel.id,
            name: channel.name,
            slug: channel.name,
            kind: "channel" as const,
          },
          reactions: reactionRecords(chat, opening.id),
          matchedBy: [],
        },
      ];
    })
    .sort((left, right) => right.thread.updatedAtMs - left.thread.updatedAtMs);
}

/** Each file a message names with `@[path]`, as the desktop's attachment rows. */
export function demoMentions(chat: DemoChat, threadId?: string) {
  return chat.messages.flatMap((entry) =>
    threadId !== undefined && entry.threadId !== threadId
      ? []
      : entry.mentions.map((path) => ({
          entry,
          attachment: {
            attachmentId: `attachment-${entry.id}-${path}`,
            threadId: entry.threadId,
            messageId: entry.id,
            targetKind: "file" as const,
            objectId: path,
            pathHint: path,
            createdAtMs: entry.createdAtMs,
          },
        })),
  );
}

export function findDemoThread(chat: DemoChat, threadId: string): DemoThread {
  const thread = chat.threads.find((each) => each.id === threadId);
  if (!thread) throw new Error("This thread is no longer in the workspace.");
  return thread;
}

function touched(chat: DemoChat, threadId: string, change: (thread: DemoThread) => DemoThread) {
  return chat.threads.map((thread) => (thread.id === threadId ? change(thread) : thread));
}

/** Adds a message to a thread, or to a new thread in a channel. */
export function postDemoMessage(
  chat: DemoChat,
  to: { threadId: string; parentMessageId?: string } | { channelId: string; lane?: DemoLane },
  author: DemoMessage["author"],
  body: string,
  now: number,
  ids: { threadId?: string; messageId?: string } = {},
): { chat: DemoChat; threadId: string; message: DemoMessage } {
  let threads = chat.threads;
  let threadId: string;
  if ("threadId" in to) {
    findDemoThread(chat, to.threadId);
    threadId = to.threadId;
  } else {
    if (!chat.channels.some((channel) => channel.id === to.channelId))
      throw new Error("This Group is no longer in the workspace.");
    threadId = ids.threadId ?? `thread-${now.toString(36)}-${chat.threads.length + 1}`;
    threads = [
      ...threads,
      {
        id: threadId,
        channelId: to.channelId,
        lane: to.lane ?? "posts",
        path: null,
        createdAtMs: now,
        revision: 0,
        read: 0,
      },
    ];
  }
  const posted = message(threadId, chat.messages.length, author, body, now);
  if (ids.messageId) posted.id = ids.messageId;
  if ("parentMessageId" in to && to.parentMessageId) posted.parentMessageId = to.parentMessageId;
  const count = threadMessages(chat, threadId).length + 1;
  const next = {
    ...chat,
    threads: touched({ ...chat, threads }, threadId, (thread) => ({
      ...thread,
      revision: thread.revision + 1,
      // Your own message never counts as unread.
      read: author === "you" && thread.read === count - 1 ? count : thread.read,
    })),
    messages: [...chat.messages, posted],
  };
  return { chat: next, threadId, message: posted };
}

export function reactDemoMessage(
  chat: DemoChat,
  threadId: string,
  messageId: string,
  emoji: string,
  on: boolean,
): DemoChat {
  const others = chat.reactions.filter(
    (each) => !(each.messageId === messageId && each.emoji === emoji),
  );
  return {
    ...chat,
    threads: touched(chat, threadId, (thread) => ({ ...thread, revision: thread.revision + 1 })),
    reactions: on ? [...others, { threadId, messageId, emoji }] : others,
  };
}

export function readDemoThread(chat: DemoChat, threadId: string): DemoChat {
  const count = threadMessages(chat, threadId).length;
  if (findDemoThread(chat, threadId).read === count) return chat;
  return {
    ...chat,
    threads: touched(chat, threadId, (thread) => ({ ...thread, read: count })),
  };
}

export function demoThreadMessages(chat: DemoChat, threadId: string) {
  return threadMessages(chat, threadId);
}
