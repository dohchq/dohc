import { describe, expect, it, vi } from "vitest";
import {
  AGENT_CHANNEL_WIRE_ID,
  GENERAL_CHANNEL_WIRE_ID,
} from "@dohc/security-contract/chat-wire-ids";
import type { ChatMessage } from "@dohc/workspace-contracts/engine";
import { readLinkedRoomMessage, resolveLinkedRoom, type LinkedRoom } from "./linkedRoom";
import type { ShareViewIdentity } from "./registryStore";

const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const SOURCE = `share-source:v1:${"a".repeat(64)}`;
const VIEW: ShareViewIdentity = {
  shareId: "canvas-share",
  granterUserId: "owner",
  granterEmail: null,
  genericChatWritable: false,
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
    { workspaceId: "view", shareView: view },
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
      access: "read-write",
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
    ["the canvas answer is for another share", { canvas: canvasBody({ shareId: "other" }) }, VIEW],
    [
      "the canvas belongs to someone else now",
      { canvas: canvasBody({ granterUserId: "mallory" }) },
      VIEW,
    ],
    [
      "the canvas grant's generation is missing",
      { canvas: canvasBody({ generation: undefined }) },
      VIEW,
    ],
    ["the Room share ended", { room: null }, VIEW],
    ["the Room answer is for another share", { room: roomBody({ shareId: "other" }) }, VIEW],
    ["the Room grant's generation is missing", { room: roomBody({ generation: undefined }) }, VIEW],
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
    ["the Room level is unreadable", { room: roomBody({ access: "edit" }) }, VIEW],
  ])("shows no Room when %s", async (_why, bodies, view) => {
    await expect(resolve(bodies, view).result).resolves.toBeNull();
  });

  it("shows no Room when the relay can't be reached", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError("offline");
    });
    await expect(
      resolveLinkedRoom(
        { workspaceId: "view", shareView: VIEW },
        { baseUrl: "https://relay.test", token: "t", fetch },
      ),
    ).resolves.toBeNull();
  });
});

describe("readLinkedRoomMessage", () => {
  const room: LinkedRoom = {
    roomShareId: "room-share",
    fileShareId: "canvas-share",
    ownerWorkspaceId: SOURCE,
    channelWireId: "room-wire",
    granterUserId: "owner",
    access: "read-write",
  };
  const message = (patch: Partial<ChatMessage> = {}) =>
    ({
      id: "m1",
      workspaceId: "view",
      threadId: "t1",
      author: { kind: "human", humanId: "ben", humanName: "Ben" },
      authorUserId: "ben",
      body: "Do we have more blue mugs?",
      createdAtMs: 7,
      attachments: [],
      ...patch,
    }) as ChatMessage;
  const store = (
    patch: { channelId?: string; message?: ChatMessage } = {},
  ): Parameters<typeof readLinkedRoomMessage>[0] => ({
    listChannels: async () =>
      [
        { id: "room", wireId: "room-wire" },
        { id: "other", wireId: "other-wire" },
      ] as never,
    getThread: async () => ({ thread: { channelId: patch.channelId ?? "room" } }) as never,
    getMessage: async () => patch.message ?? message(),
  });

  it("reads a Room message with its relay-stamped author", async () => {
    await expect(readLinkedRoomMessage(store(), "view", room, "t1", "m1")).resolves.toEqual({
      messageId: "m1",
      threadId: "t1",
      body: "Do we have more blue mugs?",
      authorUserId: "ben",
      authorKind: "human",
      createdAtMs: 7,
    });
  });

  it("reads nothing outside the Room", async () => {
    await expect(
      readLinkedRoomMessage(store({ channelId: "other" }), "view", room, "t1", "m1"),
    ).resolves.toBeNull();
    await expect(
      readLinkedRoomMessage(
        store({ message: message({ threadId: "t2" }) }),
        "view",
        room,
        "t1",
        "m1",
      ),
    ).resolves.toBeNull();
    await expect(
      readLinkedRoomMessage(
        store({ message: message({ deletedAtMs: 9, body: "" }) }),
        "view",
        room,
        "t1",
        "m1",
      ),
    ).resolves.toBeNull();
  });
});
