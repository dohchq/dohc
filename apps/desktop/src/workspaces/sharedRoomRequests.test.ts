import type { ChatAgentReader, LinkedChatStore } from "@dohc/workspace-contracts/engine";
import { describe, expect, it } from "vitest";
import type { RoomWorkspace } from "./room";
import { agentRooms, withoutSharedRoomRequests } from "./sharedRoomRequests";

const VIEW = "received-view";
const FOLDER = "canvas-311cc01e-efad-4dd1-8f21-78ed4ec9492f";
const WIRE = "channel_wire_shop";
const THREAD = "thread-room";

// A received canvas's view, pinned to the canvas folder.
const received = (
  grantedSelector: unknown = { paths: [FOLDER], versionId: null, access: "comment" },
) =>
  ({
    shareView: { shareId: "share-canvas", grantedSelector },
    roster: null,
  }) as unknown as RoomWorkspace;

// A joined home: a whole-workspace membership.
const joined = {
  shareView: {
    shareId: "share-home",
    grantedSelector: { paths: [], versionId: null, access: "edit", wholeWorkspace: true },
  },
  roster: null,
} as unknown as RoomWorkspace;

// A local home that doesn't sync, with no shares.
const local = { roster: null } as unknown as RoomWorkspace;

// A home's copy of one Group chat with the agent's handle mentioned in it. The
// copy of a received canvas's Room records no folder for its channel.
function store(folderPath: string | undefined, wireId: string | null = WIRE) {
  const channel = {
    id: "ch-room",
    kind: "channel",
    type: "chat",
    ...(wireId !== null && { wireId }),
    ...(folderPath !== undefined && { folderPath }),
  };
  const row = { threadId: THREAD, messageId: "m-owner", createdAtMs: 10 };
  return {
    listChannels: async () => [channel],
    getChannelWireId: async () => wireId,
    getThread: async () => ({ thread: { id: THREAD, lane: "chat", channelId: channel.id } }),
    listMentionsForHandle: async () => [row],
    listAgentUnreadThreads: async () => [{ id: THREAD, updatedAtMs: 10 }],
    listAgentUnreadRequests: async () => [row],
    listAgentRequestsPage: async () => ({ requests: [row], more: false }),
  } as unknown as Pick<
    LinkedChatStore,
    | "listChannels"
    | "getChannelWireId"
    | "getThread"
    | "listMentionsForHandle"
    | "listAgentUnreadThreads"
    | "listAgentUnreadRequests"
    | "listAgentRequestsPage"
  >;
}

const READER: ChatAgentReader = {
  kind: "unnamed",
  requesters: ["owner"],
  unattributedCounts: true,
};

// What an agent on this computer is handed from the home's one Group chat.
async function handed(home: RoomWorkspace, chats: ReturnType<typeof store>) {
  const rooms = agentRooms(chats, VIEW, () => home);
  const reads = withoutSharedRoomRequests(chats, rooms);
  return {
    rooms,
    mentions: await reads.listMentionsForHandle(VIEW, "claude"),
    unread: await reads.listAgentUnreadThreads(VIEW, READER),
    requests: await reads.listAgentUnreadRequests(VIEW, READER),
    page: (await reads.listAgentRequestsPage({ workspaceId: VIEW, reader: READER, limit: 50 }))
      .requests,
  };
}

describe("a received canvas's Room for an agent on this computer", () => {
  it.each([
    ["as the relay serves it, with no folder", undefined],
    ["with the canvas folder", FOLDER],
  ])("hands it nothing from the Room %s, and counts the Room as shared", async (_, folderPath) => {
    const { rooms, mentions, unread, requests, page } = await handed(received(), store(folderPath));
    expect({ mentions, unread, requests, page }).toEqual({
      mentions: [],
      unread: [],
      requests: [],
      page: [],
    });
    const room = await rooms.roomOf(THREAD);
    expect(room).toEqual({ wireId: WIRE, folder: FOLDER });
    expect(rooms.standing(room)).toBe("shared");
  });

  it("hands it nothing from a Group chat there when the view's pin can't be read", async () => {
    const { rooms, mentions, unread } = await handed(received(null), store(undefined));
    expect({ mentions, unread }).toEqual({ mentions: [], unread: [] });
    expect(rooms.standing(await rooms.roomOf(THREAD))).toBe("shared");
  });

  it("hands it nothing from a Group chat there whose wire id dohc can't find", async () => {
    const { rooms, mentions, unread } = await handed(received(), store(undefined, null));
    expect({ mentions, unread }).toEqual({ mentions: [], unread: [] });
    expect(rooms.openAt(THREAD)).toBe(false);
  });

  it("goes by the folder a joined home's or a local home's copy records", async () => {
    for (const home of [joined, local]) {
      const { rooms, mentions } = await handed(home, store(undefined));
      expect(await rooms.roomOf(THREAD)).toBeNull();
      expect(mentions).toHaveLength(1);
    }
    const { rooms, mentions } = await handed(joined, store(FOLDER));
    expect(await rooms.roomOf(THREAD)).toEqual({ wireId: WIRE, folder: FOLDER });
    expect(mentions).toEqual([]);
  });

  it("goes by the folder the copy records in a received share of anything but a canvas", async () => {
    const notes = received({ paths: ["notes"], versionId: null, access: "comment" });
    const { rooms, mentions } = await handed(notes, store(undefined));
    expect(await rooms.roomOf(THREAD)).toBeNull();
    expect(mentions).toHaveLength(1);
  });
});
