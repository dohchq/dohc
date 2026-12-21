// What asks an agent you run through dohc's CLI and MCP tools: its requests,
// the mentions of its handle and its unread threads. A Room whose canvas is
// shared, or whose sharing dohc can't check, asks it nothing. After a share
// ends, what was sent while it lasted stays for the person to send again.
// Reads by id or by thread, and search, read as they are.
import type { LinkedChatStore } from "@dohc/workspace-contracts/engine";
import {
  roomChannel,
  roomOf,
  roomSessionKey,
  roomSharing,
  type Room,
  type RoomWorkspace,
} from "./room";
import { ROOM_REQUEST_PAGES } from "./roomReads";

type RoomLookup = Pick<
  LinkedChatStore,
  "listChannels" | "getChannelWireId" | "findThreadChannelId"
>;
type Reads = Pick<
  LinkedChatStore,
  | "listAgentUnreadThreads"
  | "listAgentUnreadRequests"
  | "listAgentRequestsPage"
  | "listMentionsForHandle"
>;

// The store as an agent you run reads it, with each of these reads it has.
// Give it only to agents you run.
export function withoutSharedRoomRequests<S extends RoomLookup & Partial<Reads>>(
  store: S,
  workspaceId: string,
  home: () => RoomWorkspace | null,
): S {
  let rooms: Promise<Map<string, Room>> | undefined;
  // Every Room in the home, by its channel's id.
  const roomsByChannel = () =>
    (rooms ??= store.listChannels({ workspaceId }).then(async (channels) => {
      const found = new Map<string, Room>();
      for (const channel of channels) {
        const place = roomChannel({ thread: { lane: "chat" }, channel });
        if (!place) continue;
        const wireId =
          channel.wireId ?? (await store.getChannelWireId({ workspaceId, channelId: channel.id }));
        const room = roomOf(place, wireId);
        if (room) found.set(channel.id, room);
      }
      return found;
    }));
  const channels = new Map<string, Promise<string | null>>();
  const channelOf = (threadId: string, channelId?: string | null) => {
    let found = channels.get(threadId);
    if (!found) {
      found =
        channelId !== undefined
          ? Promise.resolve(channelId)
          : store.findThreadChannelId({ workspaceId, threadId });
      channels.set(threadId, found);
    }
    return found;
  };
  // The rows whose message, sent at `at`, may ask an agent you run. Sharing is
  // read once for each answer.
  const asking = async <T>(rows: T[], place: (row: T) => { threadId: string; at: number }) => {
    const workspace = home();
    const byRoom = await roomsByChannel();
    const shown = await Promise.all(
      rows.map(async (row) => {
        const { threadId, at } = place(row);
        const channelId = await channelOf(threadId);
        const room = channelId === null ? undefined : byRoom.get(channelId);
        if (!room) return true;
        if (roomSharing(workspace, room) !== "private") return false;
        const { sharedUntilMs } = roomSessionKey(workspace, room);
        return sharedUntilMs === null || at > sharedUntilMs;
      }),
    );
    return rows.filter((_, index) => shown[index]);
  };
  const request = (row: { threadId: string; createdAtMs: number }) => ({
    threadId: row.threadId,
    at: row.createdAtMs,
  });

  // Called only when the store has the read: see the proxy below.
  const full = store as S & Reads;
  const reads: Partial<Reads> = {
    async listAgentUnreadThreads(id, reader) {
      const threads = await full.listAgentUnreadThreads(id, reader);
      for (const thread of threads) void channelOf(thread.id, thread.channelId ?? null);
      return await asking(threads, (thread) => ({ threadId: thread.id, at: thread.updatedAtMs }));
    },
    async listAgentUnreadRequests(id, reader) {
      return await asking(await full.listAgentUnreadRequests(id, reader), request);
    },
    async listAgentRequestsPage(input) {
      // A page with every request left out reads on, so a reader that stops at
      // an empty page meets the next request that may ask it. After the bound,
      // an empty page still says more follow.
      let page = await full.listAgentRequestsPage(input);
      for (let pages = 1; ; pages++) {
        for (const row of page.requests) void channelOf(row.threadId, row.channel?.id ?? null);
        const requests = await asking(page.requests, request);
        const last = page.requests.at(-1);
        if (requests.length || !page.more || !last || pages === ROOM_REQUEST_PAGES)
          return { ...page, requests };
        const after = { createdAtMs: last.createdAtMs, messageId: last.messageId };
        page = await full.listAgentRequestsPage({ ...input, after });
      }
    },
    async listMentionsForHandle(id, handle) {
      return await asking(await full.listMentionsForHandle(id, handle), request);
    },
  };
  return new Proxy(store, {
    get: (target, property) =>
      (property in target && reads[property as keyof Reads]) || Reflect.get(target, property),
  });
}
