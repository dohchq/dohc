// What a Room's run reads of the home's chats through dohc's CLI and MCP
// tools. In the Room's own channel it reads only the messages the run's own
// context gives it: the owner's. Its threads take the Room's name, since an
// untitled thread is named after its first message, whoever wrote it.
import type {
  ChatChannelSummary,
  ChatMessage,
  LinkedChatStore,
} from "@dohc/workspace-contracts/engine";
import type { Room } from "./room";

type Keep = (message: Pick<ChatMessage, "author" | "authorUserId">) => boolean;

export function roomRunStore(store: LinkedChatStore, room: Room, keep: Keep): LinkedChatStore {
  let roomChannel: Promise<ChatChannelSummary | null> | undefined;
  const channelOf = (workspaceId: string) =>
    (roomChannel ??= store.listChannels({ workspaceId }).then(async (channels) => {
      for (const channel of channels) {
        const wireId =
          channel.wireId ?? (await store.getChannelWireId({ workspaceId, channelId: channel.id }));
        if (wireId === room.wireId) return channel;
      }
      return null;
    }));
  const inRoom = async (workspaceId: string, threadId: string) => {
    const channel = await channelOf(workspaceId);
    return !!channel && (await store.findThreadChannelId({ workspaceId, threadId })) === channel.id;
  };
  const readable = async <M extends Pick<ChatMessage, "author" | "authorUserId">>(
    workspaceId: string,
    threadId: string,
    messages: M[],
  ) => ((await inRoom(workspaceId, threadId)) ? messages.filter(keep) : messages);
  const renamed = async <T extends { id: string; title: string }>(
    workspaceId: string,
    thread: T,
  ) => {
    const channel = await channelOf(workspaceId);
    return channel && (await inRoom(workspaceId, thread.id))
      ? { ...thread, title: channel.name }
      : thread;
  };

  const reads: Partial<LinkedChatStore> = {
    async getMessage(input) {
      const message = await store.getMessage(input);
      if ((await readable(input.workspaceId, message.threadId, [message])).length === 0)
        throw new Error(`chat message not found: ${input.messageId}`);
      return message;
    },
    async listMessages(input) {
      return await readable(input.workspaceId, input.threadId, await store.listMessages(input));
    },
    async listMessagesPage(input) {
      const page = await store.listMessagesPage(input);
      return {
        ...page,
        messages: await readable(input.workspaceId, input.threadId, page.messages),
      };
    },
    async getThread(input) {
      const found = await store.getThread(input);
      if (!(await inRoom(input.workspaceId, input.threadId))) return found;
      const messages = (await store.listMessages(input)).filter(keep);
      return {
        ...found,
        thread: await renamed(input.workspaceId, found.thread),
        messageCount: messages.length,
      };
    },
    async listThreads(input) {
      return await Promise.all(
        (await store.listThreads(input)).map((thread) => renamed(input.workspaceId, thread)),
      );
    },
    async listChannelThreads(input) {
      const summaries = await store.listChannelThreads(input);
      if ((await channelOf(input.workspaceId))?.id !== input.channelId) return summaries;
      return await Promise.all(
        summaries.map(async ({ openingMessage, ...summary }) => ({
          ...summary,
          thread: await renamed(input.workspaceId, summary.thread),
          ...(openingMessage && keep(openingMessage) ? { openingMessage } : {}),
        })),
      );
    },
    async listGroupStream(input) {
      const stream = await store.listGroupStream(input);
      if ((await channelOf(input.workspaceId))?.id !== input.channelId) return stream;
      return {
        ...stream,
        items: stream.items
          .filter((item) => keep(item.message))
          .map(({ post, ...item }) => {
            if (!post) return item;
            const { latestAgentReply: latest, ...rest } = post;
            return {
              ...item,
              post: {
                ...rest,
                repliers: rest.repliers.filter(keep),
                ...(latest && keep(latest) ? { latestAgentReply: latest } : {}),
              },
            };
          }),
      };
    },
    async getThreadProjection(input) {
      const projection = await store.getThreadProjection(input);
      if (!(await inRoom(input.workspaceId, input.threadId))) return projection;
      const channel = await channelOf(input.workspaceId);
      const messages = (await store.listMessages(input)).filter(keep);
      return {
        ...projection,
        text: [
          `# ${channel?.name ?? "Room"}`,
          ...messages.map((message) => `\n${message.author.displayName}:\n${message.body}`),
        ].join("\n"),
      };
    },
  };
  return new Proxy(store, {
    get: (target, property) =>
      reads[property as keyof LinkedChatStore] ?? Reflect.get(target, property),
  });
}
