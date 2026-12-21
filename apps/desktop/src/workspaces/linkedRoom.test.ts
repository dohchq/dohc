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
import { createLinkedRoomSync } from "./linkedRoomPosts";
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
  signal?: AbortSignal,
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
    signal,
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

  it("follows the Room grant to read-only at View", async () => {
    await expect(
      resolve({ room: roomBody({ access: "read-only" }) }).result,
    ).resolves.toMatchObject({ access: "read-only" });
  });

  it.each([
    ["the view has ended", {}, { ...VIEW, ended: true }],
    [
      "the view is a membership",
      {},
      {
        ...VIEW,
        grantedSelector: {
          paths: [],
          versionId: null,
          access: "comment" as const,
          wholeWorkspace: true as const,
        },
      },
    ],
    [
      "the view is a folder, not a canvas",
      {},
      {
        ...VIEW,
        grantedSelector: { paths: ["Shop"], versionId: null, access: "comment" as const },
      },
    ],
    [
      "the view shares more than the canvas",
      {},
      {
        ...VIEW,
        grantedSelector: { paths: [CANVAS, "Shop"], versionId: null, access: "comment" as const },
      },
    ],
    ["the view names no owner", {}, { ...VIEW, granterUserId: undefined }],
    ["the canvas share ended", { canvas: null }, VIEW],
    ["the canvas names no Room", { canvas: canvasBody({ roomShareId: undefined }) }, VIEW],
    [
      "the canvas belongs to someone else now",
      { canvas: canvasBody({ granterUserId: "mallory" }) },
      VIEW,
    ],
    ["the Room share ended", { room: null }, VIEW],
    ["the Room is someone else's", { room: roomBody({ granterUserId: "mallory" }) }, VIEW],
    [
      "the Room is a group with a folder",
      { room: roomBody({ selector: { kind: "group", channelWireId: "room-wire" } }) },
      VIEW,
    ],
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
    ["the Room names no channel", { room: roomBody({ selector: { kind: "chat" } }) }, VIEW],
    [
      "the Room's channel is blank",
      { room: roomBody({ selector: { kind: "chat", channelWireId: "" } }) },
      VIEW,
    ],
    [
      "no one confirms the owner",
      {
        canvas: canvasBody({ granterUserId: undefined }),
        room: roomBody({ granterUserId: undefined }),
      },
      { ...VIEW, granterUserId: undefined },
    ],
    [
      "the Room comes from another home than the canvas",
      { room: roomBody({ receivedSource: `share-source:v1:${"b".repeat(64)}` }) },
      VIEW,
    ],
    ["the view names no recipient", {}, { ...VIEW, recipientUserId: undefined }],
  ])("shows no Room when %s", async (_why, bodies, view) => {
    await expect(resolve(bodies, view).result).resolves.toBeNull();
  });

  it.each([
    [
      "can't be reached",
      async () => {
        throw new TypeError("offline");
      },
    ],
    ["fails", async () => new Response(null, { status: 503 })],
    ["turns down this session", async () => new Response(null, { status: 401 })],
  ])("says it can't check the Room when the relay %s, and shows none", async (_why, answer) => {
    const fetch = vi.fn<typeof globalThis.fetch>(answer);
    await expect(
      resolveLinkedRoom(
        { workspaceId: "view", shareView: VIEW },
        { baseUrl: "https://relay.test", token: "t", fetch },
      ),
    ).rejects.toBeInstanceOf(RoomUncheckedError);
  });

  it.each([
    ["the canvas answer is for another share", { canvas: canvasBody({ shareId: "other" }) }],
    ["the canvas grant's generation is missing", { canvas: canvasBody({ generation: undefined }) }],
    ["the canvas answer isn't an object", { canvas: [] as unknown as Body }],
    ["the Room answer is for another share", { room: roomBody({ shareId: "other" }) }],
    ["the Room grant's generation is missing", { room: roomBody({ generation: undefined }) }],
    ["the Room answer names no home", { room: roomBody({ receivedSource: undefined }) }],
    ["the Room level is unreadable", { room: roomBody({ access: "edit" }) }],
    ["the Room level is missing", { room: roomBody({ access: undefined }) }],
  ])("says it can't check the Room when %s", async (_why, bodies) => {
    await expect(resolve(bodies).result).rejects.toBeInstanceOf(RoomUncheckedError);
  });

  it("sets nothing aside when it can't read the Room's level", async () => {
    const pushSharedChannel = vi.fn(async () => ({ pushed: 0 }));
    const room = createLinkedRoomSync({
      changed: () => undefined,
      reach: async (_view, push) =>
        await push({
          resolve: () => resolve({ room: roomBody({ access: "edit" }) }).result,
          client: { pullSharedChannel: vi.fn(), pushSharedChannel },
        }),
    });
    room.queued("view", "m1", {
      roomShareId: "room-share",
      fileShareId: "canvas-share",
      ownerWorkspaceId: SOURCE,
      channelWireId: "room-wire",
      granterUserId: "owner",
      recipientUserId: "ben",
      access: "read-write",
      grant: { grantId: "g2", generation: 2 },
    });
    await expect(room.send("view", "send")).rejects.toBeInstanceOf(RoomUncheckedError);
    expect(pushSharedChannel).not.toHaveBeenCalled();
    expect(room.delivery("view", "m1")).toBe("not-sent");
  });

  it.each([
    ["another server", "https://other.test"],
    ["no server", undefined],
  ])("shows no Room for a view received on %s, and asks no one", async (_why, relayUrl) => {
    const { fetch, result } = resolve({}, { ...VIEW, relayUrl });
    await expect(result).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks the relay with the caller's signal, and answers nothing once it's aborted", async () => {
    const controller = new AbortController();
    const asked = resolve({}, VIEW, controller.signal);
    await asked.result;
    expect(asked.fetch.mock.calls.every(([, init]) => init?.signal === controller.signal)).toBe(
      true,
    );
    controller.abort();
    const late = resolve({}, VIEW, controller.signal);
    await expect(late.result).resolves.toBeNull();
    expect(late.fetch).not.toHaveBeenCalled();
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
  it.each([
    { access: "comment", generation: 3 },
    { generation: 3 },
    { grantId: "replaced" },
    { access: "comment" },
  ])(
    "rejects a changed canvas during a pull even when the Room stays writable %j",
    async (change) => {
      const view = {
        ...VIEW,
        receivedIdentity: { receivedSource: SOURCE, grantId: "g1", generation: 2 },
        grantedSelector: { paths: [CANVAS], versionId: null, access: "edit" as const },
      };
      let canvas = canvasBody({ access: "edit" });
      const test = reader();
      test.resolve.mockImplementation(() => resolve({ canvas }, view, undefined, true).result);
      test.pull.mockImplementationOnce(async () => {
        canvas = { ...canvas, ...change };
      });
      await expect(test.read("view", "t1", "m1")).resolves.toBeNull();
      expect(test.pull).toHaveBeenCalledOnce();
      expect(test.store.getMessage).not.toHaveBeenCalled();
      await expect(test.read("view", "t1", "m1")).resolves.toBeNull();
      expect(test.pull).toHaveBeenCalledOnce();
    },
  );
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

  it("reads nothing a regrant overtook while it pulled", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const regranted = { ...ROOM, grant: { grantId: "g3", generation: 1 } };
    const test = reader({ rooms: [ROOM, regranted] });
    test.pull.mockImplementationOnce(async () => held);
    const first = test.read("view", "t1", "m1");
    await expect(test.read("view", "t1", "m1")).resolves.toEqual({ ...READ, room: regranted });
    release();
    await expect(first).resolves.toBeNull();
  });

  it("keeps a read under one Room share when a read under another overlaps it in the same view", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const other = { ...ROOM, roomShareId: "room-share-2", grant: { grantId: "g9", generation: 1 } };
    // The first read resolves before and after the second one runs.
    const test = reader({ rooms: [ROOM, other, other, ROOM] });
    test.pull.mockImplementationOnce(async () => held);
    const first = test.read("view", "t1", "m1");
    await vi.waitFor(() => expect(test.pull).toHaveBeenCalledOnce());
    await expect(test.read("view", "t1", "m1")).resolves.toEqual({ ...READ, room: other });
    release();
    await expect(first).resolves.toEqual(READ);
  });

  it("reads nothing a regrant overtook while it read the copy", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const regranted = { ...ROOM, grant: { grantId: "g3", generation: 1 } };
    const test = reader({ rooms: [ROOM, ROOM, regranted] });
    test.store.getMessage.mockImplementationOnce(async () => {
      await held;
      return message();
    });
    const first = test.read("view", "t1", "m1");
    await vi.waitFor(() => expect(test.store.getMessage).toHaveBeenCalledOnce());
    await expect(test.read("view", "t1", "m1")).resolves.toEqual({ ...READ, room: regranted });
    release();
    await expect(first).resolves.toBeNull();
  });

  it.each([
    ["a thread outside the Room", { thread: { channelId: "other" } }],
    ["a post in the Room's feed", { thread: { lane: "posts" } }],
    ["a channel that isn't a chat", { channel: { type: "posts" } }],
    ["a direct message", { channel: { kind: "dm" } }],
    ["a message from another thread", { message: message({ threadId: "t2" }) }],
    ["a deleted message", { message: message({ deletedAtMs: 9, body: "" }) }],
    // At View nothing of this person's is pushed, so their own row may be unsent.
    ["this person's own row at View", { message: message({ authorUserId: "ben" }) }],
  ])("reads nothing for %s", async (_why, patch) => {
    await expect(reader(patch).read("view", "t1", "m1")).resolves.toBeNull();
  });

  it.each([
    ["a new generation", { grantId: "g2", generation: 3 }],
    ["a new grant", { grantId: "g3", generation: 2 }],
  ])(
    "reads nothing when the Room's grant moved to %s while the one read pulled",
    async (_why, grant) => {
      const test = reader({ rooms: [ROOM, { ...ROOM, grant }] });
      await expect(test.read("view", "t1", "m1")).resolves.toBeNull();
      expect(test.resolve).toHaveBeenCalledTimes(2);
      expect(test.store.getMessage).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["the Room's level", { access: "read-write" as const }],
    ["the Room's channel", { channelWireId: "other-wire" }],
    ["the Room's share", { roomShareId: "room-share-2" }],
    ["the account the view received it as", { recipientUserId: "cara" }],
  ])("reads nothing when %s changed while the one read pulled", async (_why, patch) => {
    const test = reader({ rooms: [ROOM, { ...ROOM, ...patch }] });
    await expect(test.read("view", "t1", "m1")).resolves.toBeNull();
    expect(test.store.getMessage).not.toHaveBeenCalled();
  });

  it("pulls nothing once the caller stops while the Room resolves", async () => {
    const controller = new AbortController();
    const test = reader();
    test.resolve.mockImplementationOnce(async () => {
      controller.abort();
      return ROOM;
    });
    await expect(test.read("view", "t1", "m1", controller.signal)).resolves.toBeNull();
    expect(test.pull).not.toHaveBeenCalled();
  });

  it("answers nothing once the caller stops while the copy is read", async () => {
    const controller = new AbortController();
    const test = reader();
    test.store.getMessage.mockImplementationOnce(async () => {
      controller.abort();
      return message();
    });
    await expect(test.read("view", "t1", "m1", controller.signal)).resolves.toBeNull();
  });

  it("reads nothing of this person's own at Comment or Edit, since a read sends nothing", async () => {
    const own = message({ authorUserId: "ben" });
    const test = reader({ rooms: [{ ...ROOM, access: "read-write" }], message: own });
    await expect(test.read("view", "t1", "m1")).resolves.toBeNull();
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
