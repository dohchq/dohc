// What a run reads of the home's chats through dohc's CLI and MCP tools while
// a Room's run works in the home. In every Room it reads only the messages a
// Room's run may read: the owner's. Every count, decision, reaction, Work card
// and request it reads in a Room comes from those messages alone, and each
// Room thread takes a heading of its own. Other chats read as they are.
import type {
  ChannelThreadSummary,
  ChatMessage,
  ChatReaction,
  ChatThread,
  LinkedChatStore,
} from "@dohc/workspace-contracts/engine";
import { compareMessageOrder } from "@dohc/workspace-contracts/chat-order";
import { homeRoom, type RoomWorkspace } from "./room";

// A Room thread's heading: the Room's name and when the thread started, since
// an untitled thread is named after its first message, whoever wrote it. A
// thread started in the same second as an earlier one in the Room takes its
// place among them, from 2.
export function roomThreadTitle(room: string, createdAtMs: number, ordinal = 1): string {
  const at = new Date(createdAtMs).toISOString().slice(0, 19).replace("T", " ");
  return `${room} · ${at} UTC${ordinal > 1 ? ` #${ordinal}` : ""}`;
}

// Said in each Room thread's heading, so a reader knows the thread is cut.
export const ROOM_READ_NOTE = "only the owner's messages show while a Room's run works here";

// How many request pages a read walks past when it leaves out every request on
// them. Each page holds up to the caller's limit, 200 for watch.
export const ROOM_REQUEST_PAGES = 50;

type ChatDecisionRecord = Awaited<ReturnType<LinkedChatStore["listThreadDecisions"]>>[number];
type Keep = (message: Pick<ChatMessage, "author" | "authorUserId">) => boolean;

export interface RoomRunReads {
  store: LinkedChatStore;
  // Whether a message may be read; without one, whether its thread is outside every Room.
  visible(threadId: string, messageId?: string): Promise<boolean>;
  // A Room thread's heading, or null for a thread outside every Room.
  heading(threadId: string): Promise<string | null>;
}

// Each answer is read once per request, so a page of rows asks once per thread.
function once<T>(work: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const answers = new Map<string, Promise<T>>();
  return (key) => {
    let answer = answers.get(key);
    if (!answer) answers.set(key, (answer = work(key)));
    return answer;
  };
}

export function roomRunReads(
  store: LinkedChatStore,
  workspaceId: string,
  keep: Keep,
  home: () => RoomWorkspace | null,
): RoomRunReads {
  let rooms: Promise<Map<string, string>> | undefined;
  // Every Room in the home, by its channel's id, with the Room's name. A
  // channel dohc can't tell is a Room or not reads as one.
  const roomNames = () =>
    (rooms ??= store.listChannels({ workspaceId }).then(async (channels) => {
      const found = new Map<string, string>();
      for (const channel of channels) {
        const room = await homeRoom(
          home(),
          { thread: { lane: "chat" }, channel },
          () => channel.wireId ?? store.getChannelWireId({ workspaceId, channelId: channel.id }),
        );
        if (room !== null) found.set(channel.id, channel.name);
      }
      return found;
    }));
  // Each thread's channel: from the thread when a read has it, looked up once otherwise.
  const channels = new Map<string, Promise<string | null>>();
  const channelOf = (thread: string | Pick<ChatThread, "id" | "channelId" | "linkedFile">) => {
    const threadId = typeof thread === "string" ? thread : thread.id;
    let channelId = channels.get(threadId);
    if (!channelId) {
      const named = typeof thread === "string" ? undefined : thread;
      channelId =
        named?.channelId !== undefined
          ? Promise.resolve(named.channelId)
          : named?.linkedFile
            ? Promise.resolve(null)
            : store.findThreadChannelId({ workspaceId, threadId });
      channels.set(threadId, channelId);
    }
    return channelId;
  };
  const roomOfThread = async (thread: Parameters<typeof channelOf>[0]) => {
    const channelId = await channelOf(thread);
    return (channelId !== null && (await roomNames()).get(channelId)) || null;
  };
  // Each Room thread's place among the Room's threads started in the same second.
  let ordinals: Promise<Map<string, number>> | undefined;
  const ordinalOf = async (threadId: string) =>
    (
      await (ordinals ??= store.listThreads({ workspaceId }).then(async (threads) => {
        const found = new Map<string, number>();
        const taken = new Map<string, number>();
        const sorted = [...threads].sort((a, b) =>
          a.createdAtMs !== b.createdAtMs ? a.createdAtMs - b.createdAtMs : a.id < b.id ? -1 : 1,
        );
        for (const thread of sorted) {
          if ((await roomOfThread(thread)) === null) continue;
          const key = `${thread.channelId} ${Math.floor(thread.createdAtMs / 1000)}`;
          const ordinal = (taken.get(key) ?? 0) + 1;
          taken.set(key, ordinal);
          found.set(thread.id, ordinal);
        }
        return found;
      }))
    ).get(threadId) ?? 1;
  const messagesOf = once((threadId) => store.listMessages({ workspaceId, threadId }));
  // The ids of the messages a Room thread's reader may read; null outside every Room.
  const readableIds = once(async (threadId) =>
    (await roomOfThread(threadId)) === null
      ? null
      : new Set((await messagesOf(threadId)).filter(keep).map((message) => message.id)),
  );
  const visible = async (threadId: string, messageId?: string) => {
    const kept = await readableIds(threadId);
    return !kept || (messageId !== undefined && kept.has(messageId));
  };
  const keptRows = async <T extends { threadId: string; messageId: string }>(rows: T[]) => {
    const shown = await Promise.all(rows.map((row) => visible(row.threadId, row.messageId)));
    return rows.filter((_, index) => shown[index]);
  };
  type Named = Pick<ChatThread, "id" | "createdAtMs" | "channelId" | "linkedFile">;
  const heading = async (thread: Named) => {
    const room = await roomOfThread(thread);
    return room === null
      ? null
      : `${roomThreadTitle(room, thread.createdAtMs, await ordinalOf(thread.id))} (${ROOM_READ_NOTE})`;
  };
  const renamed = async <T extends Named & Pick<ChatThread, "title">>(thread: T) => {
    const title = await heading(thread);
    return title === null ? thread : { ...thread, title };
  };
  // A reaction the run may read: the owner's, on a message it may read.
  const keptReactions = async (reactions: ChatReaction[]) =>
    (await keptRows(reactions)).filter((reaction) =>
      keep({ author: reaction.author, authorUserId: reaction.author.authorId }),
    );
  // A decision answered by a message left out keeps its state, not the answer.
  const keptDecisions = async <D extends Omit<ChatDecisionRecord, "workspaceId">>(
    threadId: string,
    decisions: D[],
  ) => {
    const kept = await readableIds(threadId);
    if (!kept) return decisions;
    return decisions
      .filter((decision) => kept.has(decision.messageId))
      .map(({ resolvedByMessageId, chosenOption, ...decision }) => ({
        ...decision,
        ...(resolvedByMessageId && kept.has(resolvedByMessageId)
          ? { resolvedByMessageId, ...(chosenOption ? { chosenOption } : {}) }
          : {}),
      })) as D[];
  };
  const keptWork = async <T extends { work?: { messageId: string } }>(
    threadId: string,
    item: T,
  ) => {
    const { work, ...rest } = item;
    return work && !(await visible(threadId, work.messageId)) ? rest : item;
  };
  // A Room thread's messages and open decisions, as the run may read them.
  const counted = async (threadId: string) => {
    const decisions = await keptDecisions(
      threadId,
      await store.listThreadDecisions(workspaceId, threadId),
    );
    return {
      kept: (await messagesOf(threadId)).filter(keep),
      openDecisionCount: decisions.filter((decision) => decision.state === "open").length,
    };
  };
  const summary = async ({ openingMessage, ...found }: ChannelThreadSummary) => {
    const threadId = found.thread.id;
    const { kept, openDecisionCount } = await counted(threadId);
    const all = await messagesOf(threadId);
    const before = all.slice(0, found.lastReadSequence).filter(keep);
    // The first unread message by time may have arrived after another unread
    // one, so only an earlier message is surely read.
    const unread = all[found.lastReadSequence];
    const read = unread
      ? before.filter((message) => compareMessageOrder(message, unread) < 0).length
      : before.length;
    return {
      ...(await keptWork(threadId, found)),
      thread: await renamed(found.thread),
      messageCount: kept.length,
      lastReadSequence: before.length,
      // The rest can hold read messages too, when the first unread one came late.
      unreadCount: Math.min(kept.length - read, found.unreadCount),
      openDecisionCount,
      ...(openingMessage && keep(openingMessage)
        ? {
            openingMessage: {
              ...openingMessage,
              reactions: await keptReactions(openingMessage.reactions),
            },
          }
        : {}),
    };
  };

  const reads: Partial<LinkedChatStore> = {
    async getMessage(input) {
      const message = await store.getMessage(input);
      if ((await roomOfThread(message.threadId)) !== null && !keep(message))
        throw new Error(`chat message not found: ${input.messageId}`);
      return message;
    },
    async listMessages(input) {
      if ((await roomOfThread(input.threadId)) === null) return await store.listMessages(input);
      return (await messagesOf(input.threadId)).filter(keep);
    },
    async listMessagesPage(input) {
      // A page with every message left out still says where the next one starts.
      const page = await store.listMessagesPage(input);
      if ((await roomOfThread(input.threadId)) === null) return page;
      return { ...page, messages: page.messages.filter(keep) };
    },
    async getThread(input) {
      const found = await store.getThread(input);
      if ((await roomOfThread(found.thread)) === null) return found;
      return {
        ...(await keptWork(input.threadId, found)),
        thread: await renamed(found.thread),
        messageCount: (await counted(input.threadId)).kept.length,
      };
    },
    async listThreads(input) {
      return await Promise.all((await store.listThreads(input)).map(renamed));
    },
    async listChannelThreads(input) {
      const summaries = await store.listChannelThreads(input);
      if (!(await roomNames()).has(input.channelId)) return summaries;
      return await Promise.all(summaries.map(summary));
    },
    async listGroupStream(input) {
      const stream = await store.listGroupStream(input);
      if (!(await roomNames()).has(input.channelId)) return stream;
      const items = await Promise.all(
        stream.items
          .filter((item) => keep(item.message))
          .map(async ({ post, decision, ...item }) => {
            const threadId = item.message.threadId;
            const [kept] = decision ? await keptDecisions(threadId, [decision]) : [];
            const shown = {
              ...item,
              ...(kept ? { decision: kept } : {}),
              reactions: await keptReactions(item.reactions),
            };
            if (!post) return shown;
            const { latestAgentReply: latest, lastReplyAtMs: _last, ...rest } = post;
            const { kept: messages, openDecisionCount } = await counted(threadId);
            const replies = messages.filter((message) => message.id !== item.message.id);
            const lastReplyAtMs = replies.at(-1)?.createdAtMs;
            return {
              ...shown,
              post: {
                ...(await keptWork(threadId, rest)),
                replyCount: replies.length,
                openDecisionCount,
                repliers: rest.repliers.filter(keep),
                ...(lastReplyAtMs !== undefined ? { lastReplyAtMs } : {}),
                ...(latest && keep(latest) ? { latestAgentReply: latest } : {}),
              },
            };
          }),
      );
      return { ...stream, items };
    },
    async getThreadProjection(input) {
      const projection = await store.getThreadProjection(input);
      if ((await roomOfThread(input.threadId)) === null) return projection;
      const { thread } = await store.getThread(input);
      const messages = (await messagesOf(input.threadId)).filter(keep);
      return {
        ...projection,
        text: [
          `# ${await heading(thread)}`,
          ...messages.map((message) => `\n${message.author.displayName}:\n${message.body}`),
        ].join("\n"),
      };
    },
    async listThreadDecisions(id, threadId) {
      return await keptDecisions(threadId, await store.listThreadDecisions(id, threadId));
    },
    async listThreadAttachments(id, threadId) {
      return await keptRows(await store.listThreadAttachments(id, threadId));
    },
    async listReactions(input) {
      const reactions = await store.listReactions(input);
      return (await readableIds(input.threadId)) ? await keptReactions(reactions) : reactions;
    },
    async listAgentUnreadThreads(id, reader) {
      return await Promise.all((await store.listAgentUnreadThreads(id, reader)).map(renamed));
    },
    async listAgentUnreadRequests(id, reader) {
      return await keptRows(await store.listAgentUnreadRequests(id, reader));
    },
    async listAgentRequestsPage(input) {
      // A page with every request left out reads on, so a reader that stops at
      // an empty page meets the next request it may read. After the bound, an
      // empty page still says more follow.
      let page = await store.listAgentRequestsPage(input);
      for (let pages = 1; ; pages++) {
        const requests = await keptRows(page.requests);
        const last = page.requests.at(-1);
        if (requests.length || !page.more || !last || pages === ROOM_REQUEST_PAGES)
          return { ...page, requests };
        const after = { createdAtMs: last.createdAtMs, messageId: last.messageId };
        page = await store.listAgentRequestsPage({ ...input, after });
      }
    },
    async listMentionsForHandle(id, handle) {
      return await keptRows(await store.listMentionsForHandle(id, handle));
    },
  };
  return {
    store: new Proxy(store, {
      get: (target, property) =>
        reads[property as keyof LinkedChatStore] ?? Reflect.get(target, property),
    }),
    visible,
    heading: once(async (threadId) =>
      (await roomOfThread(threadId)) === null
        ? null
        : await heading((await store.getThread({ workspaceId, threadId })).thread),
    ),
  };
}
