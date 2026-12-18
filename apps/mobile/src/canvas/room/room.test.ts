import { describe, expect, it } from "vitest";
import type { ChatGroup } from "../../server/workspaceReads";
import { currentHome, roomGroup, roomLanes, roomName } from "./room";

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
  it("shows the current canvas title until someone renames the Room", () => {
    const canvasId = "f12c7907-b435-4209-af7a-2132d2703021";
    const channelName = "Canvas f12c7907-b43";
    const named = { ...room, canvasId, channelName, canvasTitle: "Lisbon" };
    expect(roomName(named, channelName)).toBe("Lisbon");
    expect(roomName(named, "Renamed")).toBe("Renamed");
  });

  it("belongs to one open sign-in and owner workspace activation", () => {
    const signIn = { isCurrent: () => true };
    const home = { workspaceId: "home", instance: 3, joined: false, isOpen: () => true };
    expect(currentHome(room, signIn, home)).toBe(true);
    expect(currentHome(room, null, home)).toBe(false);
    expect(currentHome(room, { isCurrent: () => false }, home)).toBe(false);
    expect(currentHome(room, signIn, null)).toBe(false);
    for (const change of [
      { workspaceId: "elsewhere" },
      { instance: 4 },
      { joined: true },
      { isOpen: () => false },
    ])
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
      { access: "read-only" },
      { access: "read-write" },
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
