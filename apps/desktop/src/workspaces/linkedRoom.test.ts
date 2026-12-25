import { describe, expect, it, vi } from "vitest";
import {
  AGENT_CHANNEL_WIRE_ID,
  GENERAL_CHANNEL_WIRE_ID,
} from "@dohc/security-contract/chat-wire-ids";
import type { ChatMessage } from "@dohc/workspace-contracts/engine";
import {
  createLinkedRoomReader,
  pullLinkedRoom,
  resolveLinkedRoom,
  RoomUncheckedError,
  type LinkedRoom,
} from "./linkedRoom";
import type { ShareViewIdentity } from "./registryStore";

const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const SOURCE = `share-source:v1:${"a".repeat(64)}`;
const VIEW: ShareViewIdentity = {
  shareId: "canvas-share",
  granterUserId: "owner",
  granterEmail: null,
  genericChatWritable: false,
  recipientUserId: "ben",
  relayUrl: "https://relay.test",
  grantedSelector: { paths: [CANVAS], versionId: null, access: "comment" },
};
type Body = Record<string, unknown>;
const canvasBody = (patch: Body = {}): Body => ({
  shareId: "canvas-share",
  granterUserId: "owner",
  grantId: "g1",
  generation: 2,
  receivedSource: SOURCE,
  roomShareId: "room-share",
  selector: { paths: [CANVAS], versionId: null },
  access: "comment",
  ...patch,
});
const roomBody = (patch: Body = {}): Body => ({
  shareId: "room-share",
  granterUserId: "owner",
  grantId: "g2",
  generation: 2,
  receivedSource: SOURCE,
  selector: { kind: "chat", channelWireId: "room-wire" },
  access: "read-write",
  ...patch,
});

function resolve(
  bodies: { canvas?: Body | null; room?: Body | null } = {},
  view: ShareViewIdentity = VIEW,
  forPrivateAsk = false,
) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
    const body = String(url).endsWith("/canvas-share")
      ? bodies.canvas === undefined
        ? canvasBody()
        : bodies.canvas
      : bodies.room === undefined
        ? roomBody()
        : bodies.room;
    return body ? Response.json(body) : new Response(null, { status: 404 });
  });
  const result = resolveLinkedRoom(
    { workspaceId: "view", shareView: view, forPrivateAsk },
    { baseUrl: "https://relay.test", token: "t", fetch },
  );
  return { fetch, result };
}

describe("resolveLinkedRoom", () => {
  it("names the Room under its own share, at the Room grant's level", async () => {
    const { fetch, result } = resolve();
    await expect(result).resolves.toEqual({
      roomShareId: "room-share",
      fileShareId: "canvas-share",
      ownerWorkspaceId: SOURCE,
      channelWireId: "room-wire",
      granterUserId: "owner",
      recipientUserId: "ben",
      access: "read-write",
      grant: { grantId: "g2", generation: 2 },
    });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://relay.test/sync/shares/canvas-share",
      "https://relay.test/sync/shares/room-share",
    ]);
  });

  it.each([
    ["the view has ended", {}, { ...VIEW, ended: true }],
    ["the canvas share ended", { canvas: null }, VIEW],
    [
      "the canvas belongs to someone else now",
      { canvas: canvasBody({ granterUserId: "mallory" }) },
      VIEW,
    ],
    ["the Room share ended", { room: null }, VIEW],
    ["the Room is someone else's", { room: roomBody({ granterUserId: "mallory" }) }, VIEW],
    [
      "the Room is General",
      { room: roomBody({ selector: { kind: "chat", channelWireId: GENERAL_CHANNEL_WIRE_ID } }) },
      VIEW,
    ],
    [
      "the Room is an agent's chat",
      {
        room: roomBody({
          selector: { kind: "chat", channelWireId: `${AGENT_CHANNEL_WIRE_ID}_helper` },
        }),
      },
      VIEW,
    ],
    [
      "the Room comes from another home than the canvas",
      { room: roomBody({ receivedSource: `share-source:v1:${"b".repeat(64)}` }) },
      VIEW,
    ],
  ])("shows no Room when %s", async (_why, bodies, view) => {
    await expect(resolve(bodies, view).result).resolves.toBeNull();
  });

  it("says it can't check the Room when the relay fails, and shows none", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
    await expect(
      resolveLinkedRoom(
        { workspaceId: "view", shareView: VIEW },
        { baseUrl: "https://relay.test", token: "t", fetch },
      ),
    ).rejects.toBeInstanceOf(RoomUncheckedError);
  });

  it("says it can't check the Room when the Room level is unreadable", async () => {
    await expect(resolve({ room: roomBody({ access: "edit" }) }).result).rejects.toBeInstanceOf(
      RoomUncheckedError,
    );
  });

  it("shows no Room for a view received on another server, and asks no one", async () => {
    const { fetch, result } = resolve({}, { ...VIEW, relayUrl: "https://other.test" });
    await expect(result).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("the linked Room reader", () => {
  const ROOM: LinkedRoom = {
    roomShareId: "room-share",
    fileShareId: "canvas-share",
    ownerWorkspaceId: SOURCE,
    channelWireId: "room-wire",
    granterUserId: "owner",
    recipientUserId: "ben",
    access: "read-only",
    grant: { grantId: "g2", generation: 2 },
  };
  const message = (patch: Partial<ChatMessage> = {}) =>
    ({
      id: "m1",
      workspaceId: "view",
      threadId: "t1",
      author: { kind: "human", humanId: "nova", humanName: "Nova" },
      authorUserId: "owner",
      body: "Do we have more blue mugs?",
      createdAtMs: 7,
      attachments: [],
      ...patch,
    }) as ChatMessage;
  function reader(
    patch: {
      rooms?: (LinkedRoom | null)[];
      channel?: Record<string, unknown>;
      thread?: Record<string, unknown>;
      message?: ChatMessage;
      pull?: () => Promise<void>;
    } = {},
  ) {
    const rooms = [...(patch.rooms ?? [ROOM])];
    const resolve = vi.fn(async () => (rooms.length > 1 ? rooms.shift() : rooms[0]) ?? null);
    const pull = vi.fn(patch.pull ?? (async () => undefined));
    const store = {
      listChannels: vi.fn(async () => [
        { id: "room", wireId: "room-wire", kind: "channel", type: "chat", ...patch.channel },
        { id: "other", wireId: "other-wire", kind: "channel", type: "chat" },
      ]),
      getThread: vi.fn(async () => ({
        thread: { id: "t1", channelId: "room", lane: "chat", ...patch.thread },
      })),
      getMessage: vi.fn(async () => patch.message ?? message()),
    };
    const read = createLinkedRoomReader({
      resolve,
      pull,
      store: async () => store as never,
    });
    return { read, resolve, pull, store };
  }
  const MESSAGE = {
    messageId: "m1",
    threadId: "t1",
    body: "Do we have more blue mugs?",
    authorUserId: "owner",
    authorKind: "human",
    createdAtMs: 7,
  };
  it("rejects a changed canvas during a pull even when the Room stays writable", async () => {
    const view = {
      ...VIEW,
      receivedIdentity: { receivedSource: SOURCE, grantId: "g1", generation: 2 },
      grantedSelector: { paths: [CANVAS], versionId: null, access: "edit" as const },
    };
    let canvas = canvasBody({ access: "edit" });
    const test = reader();
    test.resolve.mockImplementation(() => resolve({ canvas }, view, true).result);
    test.pull.mockImplementationOnce(async () => {
      canvas = { ...canvas, access: "comment", generation: 3 };
    });
    await expect(test.read("view", "t1", "m1")).resolves.toBeNull();
    expect(test.pull).toHaveBeenCalledOnce();
    expect(test.store.getMessage).not.toHaveBeenCalled();
    await expect(test.read("view", "t1", "m1")).resolves.toBeNull();
    expect(test.pull).toHaveBeenCalledOnce();
  });
  // The Room as the read confirmed it, so a caller can hold on to that grant.
  const READ = { room: ROOM, message: MESSAGE };

  it("pulls the Room under its grant, then reads the message with its relay-stamped author", async () => {
    const test = reader();
    const signal = new AbortController().signal;
    await expect(test.read("view", "t1", "m1", signal)).resolves.toEqual(READ);
    expect(test.resolve).toHaveBeenCalledWith("view", signal);
    expect(test.pull).toHaveBeenCalledWith("view", ROOM, signal);
    expect(test.pull.mock.invocationCallOrder[0]).toBeLessThan(
      test.store.getMessage.mock.invocationCallOrder[0]!,
    );
  });

  it("reads nothing when the Room can't be confirmed, the pull fails, or the caller stops", async () => {
    await expect(reader({ rooms: [null] }).read("view", "t1", "m1")).resolves.toBeNull();
    const failed = reader({ pull: async () => Promise.reject(new Error("pull stopped")) });
    await expect(failed.read("view", "t1", "m1")).resolves.toBeNull();
    expect(failed.store.getMessage).not.toHaveBeenCalled();
    const controller = new AbortController();
    const stopped = reader({ pull: async () => controller.abort() });
    await expect(stopped.read("view", "t1", "m1", controller.signal)).resolves.toBeNull();
    expect(stopped.store.getMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["a thread outside the Room", { thread: { channelId: "other" } }],
    ["a direct message", { channel: { kind: "dm" } }],
    ["a deleted message", { message: message({ deletedAtMs: 9, body: "" }) }],
    // At View nothing of this person's is pushed, so their own row may be unsent.
    ["this person's own row at View", { message: message({ authorUserId: "ben" }) }],
  ])("reads nothing for %s", async (_why, patch) => {
    await expect(reader(patch).read("view", "t1", "m1")).resolves.toBeNull();
  });

  it("reads nothing when the Room's grant moved to a new generation while the one read pulled", async () => {
    const test = reader({
      rooms: [ROOM, { ...ROOM, grant: { grantId: "g2", generation: 3 } }],
    });
    await expect(test.read("view", "t1", "m1")).resolves.toBeNull();
    expect(test.resolve).toHaveBeenCalledTimes(2);
    expect(test.store.getMessage).not.toHaveBeenCalled();
  });

  it("reads nothing when the account the view received it as changed while the one read pulled", async () => {
    const test = reader({ rooms: [ROOM, { ...ROOM, recipientUserId: "cara" }] });
    await expect(test.read("view", "t1", "m1")).resolves.toBeNull();
    expect(test.store.getMessage).not.toHaveBeenCalled();
  });
});

describe("pullLinkedRoom", () => {
  it("pulls the Room's channel under its own share and sends nothing", async () => {
    const client = {
      pullSharedChannel: vi.fn(async () => ({ fetched: 1, applied: 1, skipped: 0, nextCursor: 4 })),
      pushSharedChannel: vi.fn(async () => ({ pushed: 0 })),
    };
    const room = {
      roomShareId: "room-share",
      fileShareId: "canvas-share",
      ownerWorkspaceId: SOURCE,
      channelWireId: "room-wire",
      granterUserId: "owner",
      recipientUserId: "ben",
      access: "read-write",
      grant: { grantId: "g2", generation: 2 },
    } satisfies LinkedRoom;
    const signal = new AbortController().signal;
    const onApplied = vi.fn();
    await pullLinkedRoom(client, room, signal, onApplied);
    expect(client.pullSharedChannel).toHaveBeenCalledWith({
      shareId: "room-share",
      channelWireId: "room-wire",
      signal,
      onApplied,
    });
    expect(client.pushSharedChannel).not.toHaveBeenCalled();
  });
});
