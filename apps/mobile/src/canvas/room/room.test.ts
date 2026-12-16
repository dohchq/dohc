import { describe, expect, it } from "vitest";
import { chatWrite } from "../../conversation/conversationWrites";
import { createDraftLanes, createDraftStore } from "../../conversation/drafts";
import {
  activeMention,
  askReplacement,
  mentionCompletion,
  mentionMatches,
  NO_REPLACING,
  phoneMentions,
} from "../../conversation/mentionDraft";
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
  it("hides only the suffix the desktop gave this Room at creation", () => {
    const canvasId = "f12c7907-b435-4209-af7a-2132d2703021";
    const channelName = "Travel plans f12c7907-b43";
    const binding = { ...room, canvasId, channelName };
    expect(roomName(binding, channelName)).toBe("Travel plans");
    expect(roomName({ ...room, canvasId }, channelName)).toBe(channelName);
    expect(roomName({ ...binding, canvasId: "another" }, channelName)).toBe(channelName);
    for (const name of ["Travel", "Renamed f12c7907-b43", "Travel plans f12c7907-b435"])
      expect(roomName(binding, name)).toBe(name);
    for (const name of ["Planning", "Tea f12c7907-b44", " f12c7907-b43", "Tea  f12c7907-b43"])
      expect(roomName({ ...binding, channelName: name }, name)).toBe(name);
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

  it("keeps an editable mention in the original Group draft across a switch", () => {
    const candidates = phoneMentions([
      { kind: "personalAgent", label: "Nova Personal", handle: "personal" },
      { kind: "agent", label: "Nova", handle: "nova", computers: ["Studio"] },
    ]);
    const field = { text: "@no", selectionStart: 3, selectionEnd: 3, sequence: 3, revision: 2 };
    const active = activeMention(field)!;
    const [agent] = mentionMatches(active, candidates);
    const edit = mentionCompletion(field, active, agent!);
    expect(askReplacement(NO_REPLACING, field, edit)).toMatchObject({
      kind: "asked",
      replacing: { request: { expected: "@no", replacement: "@nova " } },
    });
    const store = createDraftStore();
    const open = (target: string) => {
      const drafts = createDraftLanes(store, (lane) => JSON.stringify([target, lane]));
      return {
        ...drafts.composer(
          "chat",
          false,
          async () => ({ kind: "blocked" }),
          () => {},
        ),
        leave: drafts.leave,
      };
    };
    const id = roomGroup(room, [group])!.id;
    const first = open(id);
    first.onText?.(edit.replacement + "Check the booking");
    first.leave();
    expect(open("other").initialText).toBe("");
    expect(chatWrite({ kind: "send", streamId: id }, open(id).initialText!)).toEqual({
      operation: "send",
      args: { streamId: "engine", body: "@nova Check the booking" },
    });
  });
});
