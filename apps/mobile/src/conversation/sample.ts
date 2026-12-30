import type {
  PhoneAgentRun,
  PhoneChatWake,
  PhoneMentionCandidate,
} from "@dohc/workspace-contracts/chat-wakes";
import { INBOX_COLLECTION_PATH } from "@dohc/workspace-contracts/inbox";
import { phoneWire } from "@dohc/workspace-contracts/phone-reads";
import {
  arrangeSampleCanvas,
  drawSampleCanvas,
  newSampleCanvas,
  sampleCanvases,
  sampleFiles,
  sampleInk,
  samplePages,
} from "../canvas/sample";
import { views } from "../server/workspaceData";
import { sampleWorkspaces } from "../chats/sample";
import type { ChatKind } from "../chats/types";
import { samplePageReads } from "../pages/sample";
import type { WakeTarget } from "../server/chatWakes";
import type { ChatWrite } from "../server/chatWrites";
import { OutboxError, type OutboxState } from "../server/outbox";
import type { SampleOps } from "../server/sample";
import type { FeedState, View, ViewState, WorkspaceData } from "../server/workspaceData";
import type {
  ChatGroup,
  ChatGroupKind,
  ChatMessage,
  ChatReaction,
  ChatThread,
  GroupStream,
  StreamItem,
  StreamLanes,
} from "../server/workspaceReads";
import {
  retryable,
  type ChatWakes,
  type RetryGate,
  type WakeRetry,
  type WakeView,
} from "./chatWakeState";
import type { WriteOutbox } from "./conversationWrites";
import type { Author } from "./types";

// Sample data for design review only: the reads a server would give the phone's chat screens, by view ID, and the
// sample's agents' wakes and outbox, all in memory. src/account/SampleAccount.tsx serves them to the server's screens.

type Person = Pick<ChatMessage, "authorKind" | "authorName" | "authorUserId">;
const maya: Person = { authorKind: "human", authorName: "Maya Chen", authorUserId: "maya" };
const sam: Person = { authorKind: "human", authorName: "Sam Ortiz", authorUserId: "sam" };
const me: Person = { authorKind: "human", authorName: "You", authorUserId: "me" };
const nova: Person = { authorKind: "agent", authorName: "Nova" };
const scout: Person = { authorKind: "agent", authorName: "Scout" };

/** The sample's agents for their cards, by the author ID a server message gives them. */
const agents: readonly Author[] = [
  { id: "agent:Nova", name: "Nova", kind: "agent", owner: "Ice" },
  {
    id: "agent:Scout",
    name: "Scout",
    kind: "agent",
    connected: true,
    agentHue: "amber",
    reported: { product: "Claude Code", version: "2.1", model: "Claude Opus 5.5" },
  },
];

/** An agent in this sample, by its author ID, for its card. */
export const sampleAgent = (id: string): Author | undefined =>
  agents.find((agent) => agent.id === id);

/** Today at the time given, so the sample's times read as today's. */
const today = (hour: number, minute: number) => new Date().setHours(hour, minute, 0, 0);
const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;

const reactions = (emoji: string, people: readonly Person[]): ChatReaction[] =>
  people.map((person) => ({
    emoji,
    authorId: person.authorUserId ?? `agent:${person.authorName}`,
    authorKind: person.authorKind === "agent" ? "agent" : "human",
    authorName: person.authorName,
    atMs: 0,
  }));

const message = (
  id: string,
  threadId: string,
  author: Person,
  createdAtMs: number,
  body: string,
  fields: Partial<ChatMessage> = {},
): ChatMessage => ({
  id,
  threadId,
  ...author,
  body,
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
  ...fields,
});

/** #planning's chat, as one thread, as a Group's chat lane is. */
const PLANNING_THREAD = "t-planning";
/** The thread that hangs from the Porto day trip message. */
const PORTO_THREAD = "thread-porto";

const portoAsk = message(
  "m4",
  PORTO_THREAD,
  me,
  today(9, 24),
  "@Nova can you add the Porto day trip to the itinerary app and check train times?",
);

const planning: readonly ChatMessage[] = [
  message(
    "m1",
    PLANNING_THREAD,
    maya,
    today(9, 2),
    "Booked the flat in Alfama 🎉 Check-in is from 3pm on the 12th.",
    { reactions: [...reactions("🙌", [me, sam, nova]), ...reactions("🏠", [sam])] },
  ),
  message(
    "m2",
    PLANNING_THREAD,
    maya,
    today(9, 3),
    "It has a terrace, so dinners at home are an option.",
  ),
  message(
    "m3",
    PLANNING_THREAD,
    sam,
    today(9, 20),
    "Nice. Can someone look at trains from Porto on the 15th?",
  ),
  portoAsk,
  message(
    "m5",
    PLANNING_THREAD,
    nova,
    today(9, 31),
    "The 8:09 Alfa Pendular gets you to Porto at 10:58. Which return should the itinerary use?",
    {
      needsDecision: true,
      decisionState: "resolved",
      options: ["17:52", "19:52", "21:07"],
      chosenOption: "19:52",
      resolvedByMessageId: "m6",
    },
  ),
  message(
    "m6",
    PLANNING_THREAD,
    sam,
    today(9, 40),
    "19:52 works for me, gives us dinner by the river.",
    { reactions: reactions("👍", [maya, nova]) },
  ),
  message(
    "m7",
    PLANNING_THREAD,
    nova,
    today(9, 41),
    "Updating the itinerary app with the 19:52 return.",
  ),
];

/** Design review only: the open poll and question `talk-decisions` adds to #planning, before Nova's last message. */
const openDecisions: readonly ChatMessage[] = [
  message("d1", PLANNING_THREAD, maya, today(9, 40), "Dinner on the 13th: where should I book?", {
    needsDecision: true,
    decisionState: "open",
    options: ["Time Out Market", "Taberna da Rua das Flores", "Cook on the terrace"],
  }),
  message("d2", PLANNING_THREAD, nova, today(9, 41), "What should I call the shared photo album?", {
    needsDecision: true,
    decisionState: "open",
  }),
];

/** Your message in #planning that mentions agents, for `talk-wakes`. */
const asking = (id: string, minute: number, body: string) =>
  message(id, PLANNING_THREAD, me, today(10, minute), body);

/** Design review only: `talk-wakes` shows #planning as these messages, each waking agents. */
const wakeMessages: readonly ChatMessage[] = [
  asking("k1", 0, "@Nova can you book a table for Friday?"),
  asking("k2", 10, "@Scout check the flat's wifi, and ask the other agent too."),
  asking("k3", 20, "@Nova add the museum hours to the itinerary."),
  asking("k4", 30, "@Scout update the budget with the train fares."),
  asking("k5", 40, "@Atlas and @Echo, that's all for today."),
  asking("k6", 50, "@Scout book the airport transfer."),
  asking("k7", 55, "@Iris draft the dinner menu."),
];

/** Design review only: Nova's open poll and question, last in #planning, which `notices-answer`'s Notices name. */
const novaAsks: readonly ChatMessage[] = [
  message(
    "q-return",
    PLANNING_THREAD,
    nova,
    today(9, 42),
    "Which return train should the itinerary use?",
    { needsDecision: true, decisionState: "open", options: ["17:52", "19:52", "21:07"] },
  ),
  message(
    "q-album",
    PLANNING_THREAD,
    nova,
    today(9, 43),
    "What should I call the shared photo album?",
    { needsDecision: true, decisionState: "open" },
  ),
];

/**
 * #planning's messages: `talk-wakes`'s own, `talk-decisions`'s open poll and question before Nova's last, or
 * `notices-answer`'s two open questions from Nova after them.
 */
const planningFor = (demo: string | null): readonly ChatMessage[] =>
  demo === "talk-wakes"
    ? wakeMessages
    : demo === "talk-decisions"
      ? [...planning.slice(0, -1), ...openDecisions, ...planning.slice(-1)]
      : demo === "notices-answer"
        ? [...planning, ...novaAsks]
        : planning;

const portoThread: readonly ChatMessage[] = [
  portoAsk,
  message(
    "r1",
    PORTO_THREAD,
    nova,
    today(9, 27),
    "Added a Porto day on the 15th to the itinerary app, with the 8:09 train out.",
    { reactions: [...reactions("👍", [maya, sam]), ...reactions("🎉", [me])] },
  ),
  message(
    "r2",
    PORTO_THREAD,
    sam,
    today(9, 29),
    "Can we leave a bit later? 8:09 is early after a late dinner.",
  ),
  message(
    "r3",
    PORTO_THREAD,
    nova,
    today(9, 31),
    "The 9:09 gets in at 11:58. I kept 8:09 for now and noted the later one.",
    { reactions: reactions("👀", [maya]) },
  ),
];

/** #announcements' posts, oldest first, each the first message of its own thread. */
const posts: readonly ChatMessage[] = [
  message(
    "p1",
    "thread-p1",
    nova,
    minutesAgo(26 * 60),
    "I totaled flights, the Alfama flat and the train passes. We're at €1,840 each, €60 under what we agreed.\nThe breakdown by day is in the budget page.",
    { reactions: reactions("👍", [maya, sam, me]) },
  ),
  message(
    "p2",
    "thread-p2",
    maya,
    minutesAgo(95),
    "Flights are booked for the 12th\nWe land at 10:40, so the first afternoon is free. Bring a light jacket for the evenings by the river.",
    { reactions: reactions("🎉", [sam, me]) },
  ),
  message("p3", "thread-p3", sam, minutesAgo(12), "Who wants the room with the balcony?"),
];
const postReplies: Readonly<Record<string, number>> = { p1: 2, p3: 4 };

const chatItem = (entry: ChatMessage): StreamItem =>
  entry === portoAsk
    ? { lane: "chat", message: entry, replyCount: 3, lastReplyAtMs: today(9, 31) }
    : { lane: "chat", message: entry, replyCount: 0, lastReplyAtMs: null };
const postItem = (entry: ChatMessage): StreamItem => {
  const replies = postReplies[entry.id] ?? 0;
  return {
    lane: "posts",
    message: entry,
    replyCount: replies,
    lastReplyAtMs: replies > 0 ? entry.createdAtMs + 30 * 60_000 : null,
  };
};

const groupKinds: Readonly<Record<ChatKind, ChatGroupKind>> = {
  group: "group",
  person: "dm",
  agent: "agent",
  comment: "dm",
};

/** What the sample's server would give a chat, beyond an empty one named for its row. */
interface SampleChat {
  readonly items: readonly StreamItem[];
  readonly lanes?: Pick<StreamLanes, "canPost" | "canSend">;
  readonly group?: Partial<ChatGroup>;
}

const seededChats = (demo: string | null): Readonly<Record<string, SampleChat | undefined>> => {
  const chat = planningFor(demo);
  const announcements = {
    type: "posts",
    postThreadIds: posts.map((entry) => entry.threadId),
    postTitles: { "thread-p1": "Trip budget is ready" },
  } as const;
  return {
    "g-planning": {
      items: chat.map(chatItem),
      group: { threadIds: [PLANNING_THREAD, PORTO_THREAD] },
    },
    "g-announcements": {
      items: posts.map(postItem),
      lanes: { canPost: true, canSend: false },
      group: announcements,
    },
    "g-food": {
      items: [...posts.map(postItem), ...chat.map(chatItem)],
      group: { ...announcements, type: "both" },
    },
    "a-nova": {
      items: [
        message(
          "n1",
          "t-nova",
          me,
          today(8, 40),
          "Can you draft a packing list for the 12th to the 19th? It should be warm.",
        ),
        message(
          "n2",
          "t-nova",
          nova,
          today(8, 42),
          "Added packing-list.md with clothes, documents and the adapter Sam mentioned.",
        ),
      ].map(chatItem),
    },
    "a-scout": {
      items: [
        message("s1", "t-scout", me, today(10, 12), "Can you check the flat's cancellation terms?"),
        message(
          "s2",
          "t-scout",
          scout,
          today(10, 14),
          "Free cancellation until Nov 5. After that, the first night is charged. I added this to budget.md under Lodging.",
        ),
        message("s3", "t-scout", me, today(10, 15), "Thanks. Remind me on the 4th."),
      ].map(chatItem),
    },
  };
};

function addRoom(
  reads: Map<string, unknown>,
  chats: ChatGroup[],
  { group, layout, markerFile }: (typeof sampleCanvases)[number],
  items: StreamItem[],
) {
  reads.set(views.canvas(layout.id, markerFile.objectId).id, { status: "ready", layout });
  reads.set("stream:" + group.id, {
    kind: "stream",
    groupId: group.id,
    name: group.name,
    groupKind: group.kind,
    items,
    readPosition: null,
  } satisfies GroupStream);
  reads.set("lanes:" + group.id, {
    kind: "lanes",
    groupKind: group.kind,
    canPost: false,
    canSend: true,
  } satisfies StreamLanes);
  chats.push({
    ...group,
    threadIds: items.map((item) => item.message.threadId),
    unreadCount: 0,
    unreadThreadIds: [],
    unreadByThread: {},
    messagesByThread: {},
  });
}

/**
 * The reads the sample's server would give, by view ID: the Chats rows of both sample workspaces as chats, each with
 * its stream and lanes, and every thread they show. A file's row opens an empty chat named for the file, which the
 * chats read doesn't list, as a server's doesn't.
 */
function sampleReads(demo: string | null) {
  const seeded = seededChats(demo);
  const reads = new Map<string, unknown>();
  const chats: ChatGroup[] = [];
  for (const row of sampleWorkspaces.flatMap((each) =>
    each.sections.flatMap((section) => section.rows),
  )) {
    const groupKind = groupKinds[row.kind];
    const { items, lanes, group } = seeded[row.id] ?? { items: [] };
    reads.set(`stream:${row.id}`, {
      kind: "stream",
      groupId: row.id,
      name: row.name,
      groupKind,
      items,
      readPosition: null,
    } satisfies GroupStream);
    reads.set(`lanes:${row.id}`, {
      kind: "lanes",
      groupKind,
      canPost: groupKind === "group",
      canSend: true,
      ...lanes,
    } satisfies StreamLanes);
    if (row.kind !== "comment")
      chats.push({
        id: row.id,
        name: row.name,
        kind: groupKind,
        threadIds: [...new Set(items.map((item) => item.message.threadId))],
        unreadCount: 0,
        unreadThreadIds: [],
        unreadByThread: {},
        messagesByThread: {},
        ...group,
      });
  }
  const roomMessages: ChatMessage[] = [];
  for (const canvas of demo === "canvas-empty" ? [] : sampleCanvases) {
    const items =
      canvas === sampleCanvases[0]
        ? [
            chatItem(
              message(
                "trip-list",
                "trip-plans",
                maya,
                today(9, 40),
                "I added the train tickets to the packing list.",
              ),
            ),
          ]
        : [];
    roomMessages.push(...items.map((item) => item.message));
    addRoom(reads, chats, canvas, items);
  }
  reads.set("chats", chats);
  // Each message once, in the thread it's in: the Porto thread's first, so its ask leads it.
  const threads = new Map<string, ChatMessage[]>();
  const shown = Object.values(seeded).flatMap(
    (chat) => chat?.items.map((item) => item.message) ?? [],
  );
  for (const entry of new Set([...portoThread, ...shown, ...roomMessages]))
    threads.set(entry.threadId, [...(threads.get(entry.threadId) ?? []), entry]);
  for (const [id, messages] of threads)
    reads.set(`thread:${id}`, { kind: "thread", id, title: "", messages } satisfies ChatThread);
  return reads;
}

/** A message as the server sends it: its author's name as shown, and an absent field for each null. */
const wireMessage = ({
  authorName,
  authorUserId,
  parentMessageId,
  attachments,
  decisionState,
  options,
  optionDetails,
  chosenOption,
  resolvedByMessageId,
  reactions,
  ...message
}: ChatMessage) => ({
  ...message,
  authorDisplayName: authorName,
  options: [...options],
  ...(authorUserId === undefined ? {} : { authorUserId }),
  ...(parentMessageId === null ? {} : { parentMessageId }),
  attachments: attachments.map(({ objectId, pathHint }) => ({
    ...(objectId === null ? {} : { objectId }),
    ...(pathHint === null ? {} : { pathHint }),
  })),
  ...(decisionState === null ? {} : { decisionState }),
  ...(optionDetails.length === 0 ? {} : { optionDetails: [...optionDetails] }),
  ...(chosenOption === null ? {} : { chosenOption }),
  ...(resolvedByMessageId === null ? {} : { resolvedByMessageId }),
  reactions: reactions.map(({ authorName: name, ...reaction }) => ({
    ...reaction,
    authorDisplayName: name,
  })),
});

/**
 * The sample server's answers to the chat reads Notices makes, from the same reads the sample's chat screens show: the
 * chat list, with each thread's lane, and each thread by its ID.
 */
export function sampleChatOps(demo: string | null, reads = sampleReads(demo)): SampleOps {
  return (name, args) => {
    if (name === "groupsFull")
      return phoneWire("groupsFull", {
        ok: true,
        groups: (reads.get("chats") as readonly ChatGroup[]).map((group) => ({
          id: group.id,
          name: group.name,
          kind: group.kind,
          type: group.type,
          channelWireId: group.channelWireId,
          fileFolder: group.fileFolder,
          threads: group.threadIds.map((id) => ({
            id,
            title: group.postTitles?.[id] ?? "",
            lane: group.postThreadIds?.includes(id) ? ("posts" as const) : ("chat" as const),
            unreadCount: 0,
            messageCount: 0,
          })),
        })),
      });
    if (name !== "chat" || typeof args.threadId !== "string") return undefined;
    const thread = reads.get(`thread:${args.threadId}`) as ChatThread | undefined;
    return thread
      ? phoneWire("chatThread", {
          ok: true,
          thread: { id: thread.id, title: thread.title },
          messages: thread.messages.map(wireMessage),
        })
      : phoneWire("chatThread", { ok: false, refusal: "missing" });
  };
}

const nothing = () => undefined;
const FEED: FeedState = { problem: null, failures: 0, reach: "answering", drops: 0 };

/** In-memory sample reads. Creating a canvas changes the two listings together. */
export function createSampleWorkspace(demo: string | null): WorkspaceData & { ops: SampleOps } {
  const reads = sampleReads(demo);
  const chatOps = sampleChatOps(demo, reads);
  if (demo !== "canvas-empty") reads.set(views.sketch(sampleInk.path).id, sampleInk);
  let files = demo === "canvas-empty" ? samplePages : sampleFiles;
  reads.set(views.files.id, files);
  const listeners = new Set<() => void>();
  const states = new Map<string, ViewState<unknown>>();
  return {
    workspaceId: sampleScope.workspaceId,
    isOpen: () => true,
    instance: 1,
    state<T>(view: View<T>) {
      let state = states.get(view.id);
      if (!state) {
        const missing = /^(stream|lanes|thread|page):/u.test(view.id) ? { kind: "missing" } : null;
        state = {
          value: reads.get(view.id) ?? samplePageReads.get(view.id) ?? missing,
          loading: false,
          problem: null,
          failures: 0,
        };
        states.set(view.id, state);
      }
      return state as ViewState<T>;
    },
    ops(name, args) {
      if (name === "arrangeCanvas" || name === "drawCanvas") {
        const { key, ...saved } =
          name === "drawCanvas" ? drawSampleCanvas(args, reads) : arrangeSampleCanvas(args, reads);
        const { path, objectId } = saved;
        if (name === "drawCanvas" && !files.some((f) => f.path === path)) {
          files = [...files, { path, objectId, page: false }];
          reads.set(views.files.id, files);
          states.delete(views.files.id);
        }
        states.delete(key);
        for (const notify of listeners) notify();
        return { ok: true, ...saved };
      }
      if (name === "captureInboxItem" || name === "captureInboxPhoto") {
        const id = String(args.requestId);
        const path = `${INBOX_COLLECTION_PATH}/${id}.md`;
        const markdown = [
          args.title && `# ${args.title}`,
          args.url,
          args.body,
          args.photo && "Photo",
        ]
          .filter(Boolean)
          .join("\n\n");
        reads.set(views.page(path).id, { kind: "page", markdown, objectId: id });
        states.delete(views.page(path).id);
        return { ok: true, path, objectId: id, recordId: id };
      }
      if (name !== "createCanvas") return chatOps(name, args);
      const canvas = newSampleCanvas(args);
      const { markerFile } = canvas;
      if (!files.some((file) => file.path === markerFile.path)) {
        const chats = [...(reads.get(views.chats.id) as ChatGroup[])];
        addRoom(reads, chats, canvas, []);
        reads.set(views.chats.id, chats);
        files = [...files, markerFile];
        reads.set(views.files.id, files);
        states.delete(views.chats.id);
        states.delete(views.files.id);
        for (const notify of listeners) notify();
      }
      return { ok: true, path: markerFile.path, objectId: markerFile.objectId };
    },
    subscribe(view, notify) {
      if (view.id !== views.files.id && view.id !== views.chats.id) return nothing;
      const listener = () => notify();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prefetch: nothing,
    prefetchAhead: nothing,
    prefetchPages: nothing,
    retry: nothing,
    refresh: () => Promise.resolve(),
    holdLive: () => nothing,
    holdFeedReads: () => nothing,
    invalidate: nothing,
    save(view, value) {
      reads.set(view.id, value);
      states.delete(view.id);
    },
    feed: () => FEED,
    subscribeFeed: () => nothing,
    subscribeChanges: () => nothing,
    retryFeed: nothing,
    retryFailed: nothing,
    suspect: () => false,
    resume: nothing,
    pause: nothing,
    stop: nothing,
    markRead: () => Promise.resolve(),
  };
}

/** A wake as the server's context would give it for `talk-wakes`. */
const sampleWake = (
  sequence: number,
  messageId: string,
  fields: Pick<PhoneChatWake, "state" | "agentName" | "winnerLabel" | "canRetry">,
): PhoneChatWake => ({
  wakeId: `wake-${String(sequence).padStart(32, "0")}`,
  messageId,
  threadId: PLANNING_THREAD,
  generation: 1,
  ...fields,
});

/**
 * `talk-wakes`'s wakes, by message: each state that shows a line, an agent with no current name, two wakes with the
 * same name, ended wakes with and without another computer, a message whose wakes show none, and last, one wake that
 * didn't start and one not confirmed on a named computer, each with another computer to try.
 */
const wakesByMessage: ReadonlyMap<string, readonly PhoneChatWake[]> = new Map([
  [
    "k1",
    [
      sampleWake(1, "k1", {
        state: "waiting",
        agentName: "Nova",
        winnerLabel: null,
        canRetry: false,
      }),
    ],
  ],
  [
    "k2",
    [
      sampleWake(2, "k2", {
        state: "claimed",
        agentName: "Scout",
        winnerLabel: "Ice's Mac",
        canRetry: false,
      }),
      sampleWake(3, "k2", {
        state: "claimed",
        agentName: null,
        winnerLabel: null,
        canRetry: false,
      }),
    ],
  ],
  [
    "k3",
    [
      sampleWake(4, "k3", {
        state: "unclaimed",
        agentName: "Nova",
        winnerLabel: null,
        canRetry: true,
      }),
      sampleWake(5, "k3", {
        state: "unclaimed",
        agentName: "Nova",
        winnerLabel: null,
        canRetry: false,
      }),
    ],
  ],
  [
    "k4",
    [
      sampleWake(6, "k4", {
        state: "unconfirmed",
        agentName: "Scout",
        winnerLabel: "Studio Mac",
        canRetry: false,
      }),
      sampleWake(7, "k4", {
        state: "unconfirmed",
        agentName: null,
        winnerLabel: null,
        canRetry: true,
      }),
    ],
  ],
  [
    "k5",
    [
      sampleWake(8, "k5", {
        state: "held",
        agentName: "Atlas",
        winnerLabel: null,
        canRetry: false,
      }),
      sampleWake(9, "k5", {
        state: "queued",
        agentName: "Echo",
        winnerLabel: "Ice's Mac",
        canRetry: false,
      }),
    ],
  ],
  [
    "k6",
    [
      sampleWake(10, "k6", {
        state: "unclaimed",
        agentName: "Scout",
        winnerLabel: null,
        canRetry: true,
      }),
    ],
  ],
  [
    "k7",
    [
      sampleWake(11, "k7", {
        state: "unconfirmed",
        agentName: "Iris",
        winnerLabel: "Ice's Mac",
        canRetry: true,
      }),
    ],
  ],
]);

/** Who the sample's chats can mention: its agents, each on Ice's Mac. */
const mentions: readonly PhoneMentionCandidate[] = ["Nova", "Scout", "Atlas", "Echo", "Iris"].map(
  (name) => ({ kind: "agent", handle: name, label: name, computers: ["Ice's Mac"] }),
);

/** How long the sample's Try again takes to answer, so its busy pill shows. */
const SAMPLE_RETRY_MS = 1200;
const NO_RETRIES: ReadonlyMap<string, WakeRetry> = new Map();
const NO_RUNS: readonly PhoneAgentRun[] = [];
/** Design review only: `-dohcDemo agents-live` has Nova working in the first canvas's Room. */
const liveRuns: readonly PhoneAgentRun[] = [
  {
    runId: "run-sample",
    threadId: "trip-plans",
    messageId: "trip-list",
    agentId: "nova",
    agentName: "Nova",
    leaseMs: 30_000,
  },
];

/**
 * The sample's wakes, in memory: only #planning's stream has any, in `talk-wakes`. Try again asks as a server
 * conversation's does, shows the line busy, then shows the agent waiting at the next generation. It never reaches a
 * server.
 */
export function createSampleWakes(demo: string | null): ChatWakes {
  let planning: WakeView = {
    byMessage: demo === "talk-wakes" ? wakesByMessage : new Map(),
    failed: false,
    mentions,
  };
  const other: WakeView = { byMessage: new Map(), failed: false, mentions };
  let retries = NO_RETRIES;
  let next = 100;
  let version = 0;
  const confirming = new Set<string>();
  const listeners = new Set<() => void>();
  const changed = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  const isPlanning = (target: WakeTarget) =>
    target.kind === "stream" && target.groupId === "g-planning";
  const shows = (wake: PhoneChatWake) =>
    planning.byMessage
      .get(wake.messageId)
      ?.some(
        (each) =>
          each.wakeId === wake.wakeId &&
          each.generation === wake.generation &&
          each.state === wake.state &&
          retryable(each),
      ) ?? false;
  const send = (wake: PhoneChatWake, gate: RetryGate) =>
    new Promise<void>((resolve) => {
      retries = new Map([
        ...retries,
        [wake.wakeId, { generation: wake.generation, phase: "sending" }],
      ]);
      changed();
      setTimeout(() => {
        retries = new Map([...retries].filter(([wakeId]) => wakeId !== wake.wakeId));
        // The screen moved on, or writes became blocked: the answer is dropped, as a server conversation's is.
        if (gate.allowed()) {
          const successor: PhoneChatWake = {
            ...wake,
            wakeId: `wake-${String(next).padStart(32, "0")}`,
            generation: wake.generation + 1,
            state: "waiting",
            winnerLabel: null,
            canRetry: false,
          };
          next += 1;
          const byMessage = new Map(planning.byMessage);
          byMessage.set(
            wake.messageId,
            (byMessage.get(wake.messageId) ?? []).map((each) =>
              each.wakeId === wake.wakeId ? successor : each,
            ),
          );
          planning = { ...planning, byMessage };
        }
        changed();
        resolve();
      }, SAMPLE_RETRY_MS);
    });
  return {
    want: () => nothing,
    wantRuns: () => nothing,
    runs: () => (demo === "agents-live" ? liveRuns : NO_RUNS),
    recheckRuns: () => undefined,
    view: (_workspaceId, target) => (isPlanning(target) ? planning : other),
    version: () => version,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    refresh: nothing,
    retries: (_workspaceId, target) => (isPlanning(target) ? retries : NO_RETRIES),
    async retry(_workspaceId, target, wake, gate) {
      if (!isPlanning(target) || retries.has(wake.wakeId) || confirming.has(wake.wakeId)) return;
      if (!shows(wake) || !gate.allowed()) return;
      if (wake.state !== "unclaimed") {
        confirming.add(wake.wakeId);
        const yes = await gate.confirm(wake);
        confirming.delete(wake.wakeId);
        if (!yes || !shows(wake) || !gate.allowed()) return;
      }
      await send(wake, gate);
    },
    pause: nothing,
    resume: nothing,
    stop: nothing,
  };
}

/** Whose records the sample's outbox keeps, and where. */
export const sampleScope = {
  origin: "https://sample.dohc.invalid",
  accountId: "me",
  workspaceId: "sample",
} as const;

type SampleRecord = OutboxState["records"][number];

/** A message in #planning as the outbox would keep it, at each stage `talk-outbox` shows. */
function seeded(sequence: number, body: string, fields: Partial<SampleRecord>): SampleRecord {
  return {
    ...sampleScope,
    operationId: `sample-op-${sequence}`,
    messageId: `sample-message-${sequence}`,
    sequence,
    dependsOn: null,
    target: { kind: "stream", id: "g-planning" },
    write: { operation: "send", args: { streamId: "g-planning", body } },
    stage: "queued",
    attempted: false,
    withheld: false,
    pendingSinceMs: null,
    result: null,
    ...fields,
  };
}

/** Design review only: `-dohcDemo talk-outbox` opens #planning with a message at each state that needs the person. */
const talkOutbox = (): SampleRecord[] => [
  seeded(1, "Can we push dinner to 8?", { withheld: true }),
  seeded(2, "Booked the 19:52 back from Porto.", { stage: "stalled", attempted: true }),
  seeded(3, "I'll bring the adapter.", {
    stage: "refused",
    attempted: true,
    result: {
      kind: "refused",
      reason: "Couldn't send",
      threadId: null,
      winnerMessageId: null,
    },
  }),
  seeded(4, "On my way.", {}),
];

/** A reaction in the Porto thread as the outbox would keep it. */
const reacted = (
  sequence: number,
  messageId: string,
  emoji: string,
  fields: Partial<SampleRecord>,
): SampleRecord =>
  seeded(sequence, "", {
    messageId: null,
    target: { kind: "thread", id: PORTO_THREAD },
    write: { operation: "react", args: { messageId, emoji, state: "added" } },
    ...fields,
  });

/**
 * Design review only: `-dohcDemo talk-thread` opens with a reply on its way in the Porto thread, a reaction kept
 * withheld, and one the server refused.
 */
const talkThread = (): SampleRecord[] => [
  seeded(1, "Later works for me too.", {
    target: { kind: "thread", id: PORTO_THREAD },
    write: {
      operation: "reply",
      args: { threadId: PORTO_THREAD, body: "Later works for me too.", parentMessageId: "r2" },
    },
    stage: "sending",
    attempted: true,
  }),
  reacted(2, "r2", "🙌", { withheld: true }),
  reacted(3, "r3", "✅", {
    stage: "refused",
    attempted: true,
    result: { kind: "refused", reason: "Couldn't send", threadId: null, winnerMessageId: null },
  }),
];

/**
 * The sample build's outbox, in memory: it never reaches a server. A write it takes shows Waiting to send, then
 * Sending, then stays as a message, or a reaction. Send on a withheld message does the same. Discard deletes it. A
 * reply to a post or send still here waits until that one is saved, then takes the thread it names.
 */
export function createSampleOutbox(seed: string | null): WriteOutbox {
  let records: SampleRecord[] =
    seed === "talk-outbox" ? talkOutbox() : seed === "talk-thread" ? talkThread() : [];
  let next = records.length + 1;
  let snapshot: OutboxState | null = null;
  const listeners = new Set<() => void>();
  const changed = () => {
    snapshot = null;
    for (const listener of listeners) listener();
  };
  const update = (operationId: string, fields: Partial<SampleRecord>) => {
    records = records.map((record) =>
      record.operationId === operationId ? { ...record, ...fields } : record,
    );
    changed();
  };
  const find = (operationId: string | null) =>
    records.find((record) => record.operationId === operationId);
  const savedThread = (record: SampleRecord | undefined) =>
    record?.result?.kind === "saved" ? record.result.threadId : null;
  const run = (record: SampleRecord) => {
    const { write } = record;
    // A reply waiting for its post or send asks again until that one is saved, then takes its thread.
    if (write.operation === "reply" && write.args.threadId === null) {
      const parent = find(record.dependsOn);
      if (!parent || parent.stage === "refused") {
        update(record.operationId, {
          stage: "refused",
          result: {
            kind: "refused",
            reason: "The message it replies to wasn't sent",
            threadId: null,
            winnerMessageId: null,
          },
        });
        return;
      }
      const threadId = savedThread(parent);
      if (threadId === null) {
        setTimeout(() => {
          const current = find(record.operationId);
          if (current && !current.withheld) run(current);
        }, 1000);
        return;
      }
      const bound: SampleRecord = {
        ...record,
        target: { kind: "thread", id: threadId },
        write: { operation: "reply", args: { ...write.args, threadId } },
      };
      update(record.operationId, { target: bound.target, write: bound.write });
      run(bound);
      return;
    }
    setTimeout(() => update(record.operationId, { stage: "sending", attempted: true }), 700);
    setTimeout(
      () =>
        update(record.operationId, {
          stage: "saved",
          result: {
            kind: "saved",
            // A post or send starts a thread here; a reply stays in its own.
            threadId:
              write.operation === "reply"
                ? write.args.threadId
                : write.operation === "react"
                  ? null
                  : `sample-thread-${record.sequence}`,
            messageId: record.messageId,
          },
        }),
      1600,
    );
  };
  const make = (
    write: ChatWrite,
    dependsOn: string | undefined,
    thread: string | undefined,
  ): SampleRecord => {
    const sequence = next;
    next += 1;
    const target =
      write.operation === "send"
        ? { kind: "stream" as const, id: write.args.streamId }
        : write.operation === "post"
          ? { kind: "stream" as const, id: write.args.groupId }
          : write.operation === "reply"
            ? write.args.threadId === null
              ? null
              : { kind: "thread" as const, id: write.args.threadId }
            : { kind: "thread" as const, id: thread ?? "" };
    return {
      ...seeded(sequence, "", {}),
      messageId: write.operation === "react" ? null : `sample-message-${sequence}`,
      dependsOn: dependsOn ?? null,
      target,
      write,
    };
  };
  return {
    state: () =>
      (snapshot ??= {
        status: "ready",
        records,
        unreadable: [],
        deletion: "none",
        unconfirmed: [],
      }),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async enqueue({ write, dependsOn, thread }) {
      const parent = dependsOn === undefined ? undefined : find(dependsOn);
      // As the outbox does: a reply waits only for a post or send it still has, that wasn't refused.
      if (
        dependsOn !== undefined &&
        (!parent || parent.stage === "refused" || parent.result?.kind === "missing")
      )
        throw new OutboxError("invalid");
      const record = make(write, dependsOn, thread);
      records = [...records, record];
      changed();
      run(record);
      return record;
    },
    async retryEnqueue(operationId) {
      const record = records.find((entry) => entry.operationId === operationId && entry.withheld);
      if (!record) throw new Error("No withheld message");
      const sendable = { ...record, withheld: false };
      update(operationId, { withheld: false });
      run(sendable);
      return sendable;
    },
    async discard(target) {
      if (target.kind === "record")
        records = records.filter((record) => record.operationId !== target.operationId);
      changed();
    },
    wake: () => undefined,
  };
}
