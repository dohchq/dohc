// What asks an agent through dohc's CLI and MCP tools, and its thread: its
// requests, the mentions of its handle and its unread threads. A Room asks an
// agent nothing unless its canvas is private and dohc has listed its shares
// since the last pull. A Room's own run works in its own Room. After a share
// ends, what was sent while it lasted stays for the person to send again.
// Reads by id or by thread, and search, read as they are.
import type { LinkedChatStore } from "@dohc/workspace-contracts/engine";
import {
  agentRoomStanding,
  everyGroupIsRoom,
  homeRoom,
  roomListingMaySettle,
  roomSessionKey,
  type Room,
  type RoomWorkspace,
} from "./room";

type RoomLookup = Pick<LinkedChatStore, "listChannels" | "getChannelWireId" | "getThread">;
type Reads = Pick<
  LinkedChatStore,
  | "listAgentUnreadThreads"
  | "listAgentUnreadRequests"
  | "listAgentRequestsPage"
  | "listMentionsForHandle"
>;

/** A home's Rooms as one agent caller meets them. */
export interface AgentRooms {
  /**
   * The Room a thread is in, or null when it is in none. Undefined when dohc
   * can't place it, as when its Group isn't among the home's, which no agent
   * takes part in. `thread` is the thread as the caller already read it.
   */
  roomOf(
    threadId: string,
    thread?: { lane?: string | null; channelId?: string | null },
  ): Promise<Room | null | undefined>;
  /** Whether an agent may take part in `room` now, for a message sent at `at`. */
  open(room: Room | null | undefined, at?: number): boolean;
  /** As `open`, for a thread `roomOf` placed. False for any other thread. */
  openAt(threadId: string, at?: number): boolean;
  /** As `standing`, for a thread `roomOf` placed. Unchecked for any other thread. */
  standingAt(threadId: string): "open" | "shared" | "unchecked";
  /** Whether an agent takes part in `room` now, or else whether it is known shared. */
  standing(room: Room | null | undefined): "open" | "shared" | "unchecked";
  /** How many times `open` has asked for the home's Rooms to be checked again. */
  asked(): number;
}

export function agentRooms(
  lookup: RoomLookup,
  workspaceId: string,
  home: () => RoomWorkspace | null,
  options: {
    /** The Room whose own run calls, which works there. */
    own?: Room;
    /** Asks for the home's shares to be checked again, while dohc can't tell. */
    relist?(): void;
  } = {},
): AgentRooms {
  // Each Group's Room or null, by its id, or undefined when dohc can't tell.
  // A Group's place and its wire id never change, so only a Group not met
  // yet reads the home's again.
  const rooms = new Map<string, Room | null | undefined>();
  let reading: Promise<void> | undefined;
  const read = () =>
    (reading ??= (async () => {
      for (const channel of await lookup.listChannels({ workspaceId })) {
        if (rooms.has(channel.id)) continue;
        const room = await homeRoom(
          home(),
          { thread: { lane: "chat" }, channel },
          () => channel.wireId ?? lookup.getChannelWireId({ workspaceId, channelId: channel.id }),
        );
        rooms.set(channel.id, room);
      }
    })().finally(() => {
      reading = undefined;
    }));
  // Each thread's lane and Group, or null when it is in none.
  type Place = { lane: string | null; channelId: string | null };
  const channels = new Map<string, Promise<Place>>();
  const placed = new Map<string, Room | null | undefined>();
  let asks = 0;
  const standing = (room: Room | null | undefined) => {
    if (room === null || (room && options.own?.wireId === room.wireId)) return "open";
    return room ? agentRoomStanding(home(), room) : "unchecked";
  };
  const open = (room: Room | null | undefined, at = Infinity) => {
    if (room === null) return true;
    if (!room) return false;
    if (options.own?.wireId === room.wireId) return true;
    const workspace = home();
    if (agentRoomStanding(workspace, room) !== "open") {
      if (roomListingMaySettle(workspace)) {
        asks += 1;
        options.relist?.();
      }
      return false;
    }
    const { sharedUntilMs } = roomSessionKey(workspace, room);
    return sharedUntilMs === null || at > sharedUntilMs;
  };
  return {
    async roomOf(threadId, known) {
      let channel = channels.get(threadId);
      if (!channel) {
        const placeOf = (thread: { lane?: string | null; channelId?: string | null }) => ({
          lane: thread.lane ?? null,
          channelId: thread.channelId ?? null,
        });
        channel = known
          ? Promise.resolve(placeOf(known))
          : lookup.getThread({ workspaceId, threadId }).then(({ thread }) => placeOf(thread));
        channels.set(threadId, channel);
        channel.catch(() => channels.delete(threadId));
      }
      let id: string | null;
      try {
        const { lane, channelId } = await channel;
        // Elsewhere only a Group's chat lane is its Room.
        id = lane === "chat" || everyGroupIsRoom(home()) ? channelId : null;
      } catch {
        placed.set(threadId, undefined);
        return undefined;
      }
      // A listing under way may have started before the Group was made.
      for (let tries = 0; id !== null && !rooms.has(id) && tries < 2; tries++) await read();
      const room = id === null ? null : rooms.get(id);
      placed.set(threadId, room);
      return room;
    },
    open,
    openAt: (threadId, at) => placed.has(threadId) && open(placed.get(threadId), at),
    standing,
    standingAt: (threadId) => (placed.has(threadId) ? standing(placed.get(threadId)) : "unchecked"),
    asked: () => asks,
  };
}

// The requests a Room kept out of each page an agent caller read, by message id.
const leftOutOf = new WeakMap<object, readonly string[]>();

/** The requests a Room kept out of a page `listAgentRequestsPage` gave, by message id. */
export function requestsLeftOut(page: object): readonly string[] {
  return leftOutOf.get(page) ?? [];
}

// The store as an agent caller reads it, with each of these reads it has.
export function withoutSharedRoomRequests<S extends Partial<Reads>>(
  store: S,
  rooms: AgentRooms,
): S {
  // The rows whose message, sent at `at`, may ask the agent. Sharing is read
  // once every row is placed. Each row left out goes to `out`.
  const asking = async <T>(
    rows: T[],
    place: (row: T) => { threadId: string; at: number },
    out?: (row: T) => void,
  ) => {
    const found = await Promise.all(rows.map((row) => rooms.roomOf(place(row).threadId)));
    return rows.filter((row, index) => {
      const open = rooms.open(found[index], place(row).at);
      if (!open) out?.(row);
      return open;
    });
  };
  const request = (row: { threadId: string; createdAtMs: number }) => ({
    threadId: row.threadId,
    at: row.createdAtMs,
  });

  // Called only when the store has the read: see the proxy below.
  const full = store as S & Reads;
  const reads: Partial<Reads> = {
    async listAgentUnreadThreads(id, reader) {
      return await asking(await full.listAgentUnreadThreads(id, reader), (thread) => ({
        threadId: thread.id,
        at: thread.updatedAtMs,
      }));
    },
    async listAgentUnreadRequests(id, reader) {
      return await asking(await full.listAgentUnreadRequests(id, reader), request);
    },
    async listAgentRequestsPage(input) {
      // A page with every request left out reads on, so a reader that stops
      // at an empty page still meets every later request.
      const leftOut: string[] = [];
      for (let after = input.after; ;) {
        const page = await full.listAgentRequestsPage({ ...input, ...(after && { after }) });
        const requests = await asking(page.requests, request, (row) => leftOut.push(row.messageId));
        const last = page.requests.at(-1);
        if (requests.length || !page.more || !last) {
          const answer = { ...page, requests };
          leftOutOf.set(answer, leftOut);
          return answer;
        }
        after = { createdAtMs: last.createdAtMs, messageId: last.messageId };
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
