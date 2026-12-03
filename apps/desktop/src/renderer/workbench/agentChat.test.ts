import { describe, expect, it } from "vitest";
import type { ChatChannelRecord } from "../../ipc/bridgeContract";
import { agentChatIdentity, listedChannel, orderAgentChats, type SettingsAgent } from "./agentChat";
import { goneAgentPresentation } from "./actorPresentation";

const AGENTS: SettingsAgent[] = [
  { id: "default", name: "Nova", hue: "olive" },
  { id: "scout", name: "Scout", hue: "teal" },
];
const chat = (agentId: string, name: string) => ({
  id: `${agentId}-chat`,
  kind: "agent" as const,
  agentId,
  name,
});

describe("agentChatIdentity", () => {
  it("names a Settings agent's chat after it, in its hue", () => {
    expect(agentChatIdentity(chat("scout", "Scout"), AGENTS)).toEqual({
      label: "Scout",
      presentation: { group: "", hue: "teal", self: false },
    });
    expect(agentChatIdentity(chat("default", "My agent"), AGENTS)).toEqual({
      label: "Nova",
      presentation: { group: "", hue: null, self: false },
    });
  });

  it("shows a renamed agent's current name, not the one its chat stored", () => {
    expect(
      agentChatIdentity(chat("scout", "Scout"), [{ id: "scout", name: "Ranger", hue: "plum" }]),
    ).toEqual({
      label: "Ranger",
      presentation: { group: "", hue: "plum", self: false },
    });
  });

  it("keeps a removed agent's stored name, with a mark that has no hue", () => {
    expect(agentChatIdentity(chat("helper", "Helper"), AGENTS)).toEqual({
      label: "Helper",
      presentation: goneAgentPresentation,
    });
  });

  it("calls the removed default agent's chat Your agent", () => {
    expect(agentChatIdentity(chat("default", "My agent"), [])).toEqual({
      label: "Your agent",
      presentation: goneAgentPresentation,
    });
  });

  // Dispatch wakes no agent for a chat without an agent id, so it isn't the default agent's.
  it("keeps the stored name of a chat that names no agent", () => {
    expect(agentChatIdentity({ name: "Scout" }, AGENTS)).toEqual({
      label: "Scout",
      presentation: goneAgentPresentation,
    });
  });
});

describe("orderAgentChats", () => {
  it("lists chats in Settings order, then removed agents' chats as listed", () => {
    const channels = [
      chat("gone", "Gone"),
      { id: "general", kind: "channel" as const, name: "general" },
      chat("scout", "Scout"),
      chat("default", "My agent"),
      chat("older", "Older"),
    ];
    expect(orderAgentChats(channels, AGENTS).map((channel) => channel.id)).toEqual([
      "default-chat",
      "scout-chat",
      "gone-chat",
      "older-chat",
    ]);
  });
});

describe("listedChannel", () => {
  const listed = (
    id: string,
    kind: ChatChannelRecord["kind"],
    extra?: Partial<ChatChannelRecord>,
  ): ChatChannelRecord => ({
    id,
    name: id,
    slug: id,
    kind,
    createdAtMs: 0,
    updatedAtMs: 0,
    threadCount: 0,
    unreadCount: 0,
    ...extra,
  });
  const channels = [
    listed("nova-chat", "agent", { agentId: "default" }),
    listed("planning", "channel", { type: "both", purpose: "Trips" }),
  ];

  it("hydrates agent chats and groups from the channel list", () => {
    expect(
      listedChannel({ id: "nova-chat", kind: "agent" as const, name: "My agent" }, channels),
    ).toBe(channels[0]);
    expect(listedChannel({ id: "planning", kind: "channel" as const }, channels)).toBe(channels[1]);
  });

  it("returns the input when the channel is not listed", () => {
    const unlisted = { id: "elsewhere", kind: "agent" as const };
    expect(listedChannel(unlisted, channels)).toBe(unlisted);
  });
});
