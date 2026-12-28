import { describe, expect, it } from "vitest";
import type { ChatGroup } from "../../server/workspaceReads";
import { currentHome, roomGroup, roomLanes, roomPictures } from "./room";

const room = {
  workspaceId: "home",
  instance: 3,
  canvasId: "trip",
  roomId: "wire",
  groupId: "engine",
};
const group: ChatGroup = {
  id: "engine",
  name: "Planning",
  kind: "group",
  type: "chat",
  channelWireId: "wire",
  fileFolder: "canvas-trip",
  threadIds: [],
  unreadCount: 0,
  unreadThreadIds: [],
  unreadByThread: {},
  messagesByThread: {},
};

describe("a connected canvas Room", () => {
  it("ties each picture to the exact poll by attachment ID even when names and order disagree", () => {
    const card = {
      id: "867839c8-a89e-4f31-9917-5d9c72673c86",
      reference: "decision",
      z: 0,
      bounds: { x: 0, y: 0, width: 500, height: 400 },
      decision: {
        threadId: "thread",
        messageId: "question",
        images: [
          { option: "B", attachmentId: "one" },
          { option: "A", attachmentId: "two" },
        ],
      },
    };
    const a = { attachmentId: "one", objectId: "first", pathHint: "A.png" };
    const b = { attachmentId: "two", objectId: "second", pathHint: "B.png" };
    const ask = { threadId: "thread", id: "question", attachments: [a, b] };
    const options = ["A", "B"];
    expect(roomPictures([card], ask, options)).toMatchObject([
      { option: "A", path: "B.png", objectId: "second" },
      { option: "B", path: "A.png", objectId: "first" },
    ]);
    for (const change of [
      { threadId: "elsewhere" },
      { id: "other" },
      { attachments: [a, a, b] },
      { attachments: [a, { ...b, objectId: null }] },
      { attachments: [a, { ...b, attachmentId: undefined }] },
    ])
      expect(roomPictures([card], { ...ask, ...change }, options)).toBeUndefined();
    expect(roomPictures([card], ask, ["A", "Changed"])).toBeUndefined();
    expect(roomPictures([card, card], ask, options)).toBeUndefined();
    expect(roomPictures([], ask, options)).toBeUndefined();
  });
  it("belongs to one open sign-in and owner workspace activation", () => {
    const signIn = { isCurrent: () => true };
    const home = { workspaceId: "home", instance: 3, isOpen: () => true };
    expect(currentHome(room, signIn, home)).toBe(true);
    expect(currentHome(room, null, home)).toBe(false);
    expect(currentHome(room, { isCurrent: () => false }, home)).toBe(false);
    expect(currentHome(room, signIn, null)).toBe(false);
    for (const change of [{ workspaceId: "elsewhere" }, { instance: 4 }, { isOpen: () => false }])
      expect(currentHome(room, signIn, { ...home, ...change })).toBe(false);
  });

  it("follows a renamed Group, never a lookalike or a different kind of chat", () => {
    const renamed = { ...group, name: "Renamed" };
    const alias = { ...group, id: "wire", channelWireId: "engine" };
    expect(roomGroup(room, [alias, renamed])).toBe(renamed);
    expect(roomGroup(room, [alias])).toBeNull();
    expect(roomGroup(room, null)).toBeNull();
    const changes: Partial<ChatGroup>[] = [
      { id: "other" },
      { channelWireId: "replaced" },
      { fileFolder: "canvas-elsewhere" },
      { kind: "agent" },
      { kind: "dm" },
      { type: "posts" },
      { type: "both" },
    ];
    for (const change of changes) expect(roomGroup(room, [{ ...group, ...change }])).toBeNull();
    expect(roomGroup(room, [{ ...group, fileFolder: undefined }])).toBeNull();
  });

  it("never turns a Room prompt into a post, DM or agent chat", () => {
    const lanes = { kind: "lanes", groupKind: "group", canPost: false, canSend: true } as const;
    expect(roomLanes(lanes)).toBe(true);
    expect(roomLanes({ kind: "missing" })).toBe(false);
    expect(roomLanes({ ...lanes, canPost: true })).toBe(false);
    expect(roomLanes({ ...lanes, canSend: false })).toBe(false);
    expect(roomLanes({ ...lanes, groupKind: "dm" })).toBe(false);
    expect(roomLanes({ ...lanes, groupKind: "agent" })).toBe(false);
  });
});
