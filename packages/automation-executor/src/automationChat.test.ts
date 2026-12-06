import { describe, expect, it, vi } from "vitest";
import type { LinkedChatStore } from "@dohc/workspace-contracts/engine";
import {
  chatDirectoryOf,
  readChatDirectory,
  hasChatMessage,
  type ChatDirectoryChannel,
} from "./automationChat";

describe("where automations write", () => {
  it("finds a Group by its slug first, then by a name only one Group has, and names a missing or doubled one", () => {
    const group = (id: string, name: string, slug = name.toLowerCase()): ChatDirectoryChannel => ({
      id,
      name,
      slug,
      kind: "channel",
      type: "both",
      wireId: id,
    });
    const directory = chatDirectoryOf(
      [
        group("trip", "Trip"),
        group("a", "Plans", "plans"),
        group("b", "Plans", "plans-2"),
        group("named", "ops", "ops-team"),
        group("slugged", "Ops", "ops"),
        { ...group("board", "Board"), readOnly: true, ended: true },
        { id: "dm", name: "Dm", slug: "dm", kind: "dm", type: "chat", wireId: "dm" },
      ],
      { kind: "owner", ownerUserId: null, grants: [] },
    );
    expect(directory.group("Trip")).toEqual({
      channelId: "trip",
      wireId: "trip",
      name: "Trip",
      lane: "posts",
      readOnly: false,
      ended: false,
    });
    expect(directory.group("trip")).toMatchObject({ channelId: "trip" });
    expect(directory.group("Plans")).toEqual({
      problem:
        "More than one Group is called Plans. Name one by its slug instead: plans or plans-2.",
    });
    expect(directory.group("plans-2")).toMatchObject({ channelId: "b" });
    expect(directory.group("ops")).toMatchObject({ channelId: "slugged" });
    expect(directory.group("ops-team")).toMatchObject({ channelId: "named" });
    expect(directory.group("Board")).toMatchObject({ readOnly: true, ended: true });
    expect(directory.group("Dm")).toEqual({ problem: "dohc cannot find the Group Dm." });
  });

  it("names this computer's person by its own id for them only on a roster that proves nobody else had a part", () => {
    const proved = chatDirectoryOf([], {
      kind: "owner",
      ownerUserId: null,
      localPersonId: "install-here",
      grants: [],
    });
    expect(proved.person("install-here")).toBe("you");
    expect(proved.noticeRecipient("install-here")).toEqual({ name: "you" });
    expect(proved.noticeRecipient("install-elsewhere")).toHaveProperty("problem");
    const unproved = chatDirectoryOf([], { kind: "owner", ownerUserId: null, grants: [] });
    expect(unproved.person("install-here")).toBe("that person");
    expect(unproved.noticeRecipient("install-here")).toHaveProperty("problem");
  });
});

describe("reading where automations write", () => {
  it("reads only the Groups the automations name", async () => {
    const channel = (id: string, kind: "channel" | "dm", name = id) => ({
      id,
      workspaceId: "ws",
      name,
      slug: name.toLowerCase(),
      kind,
      type: "posts" as const,
      purpose: "",
      createdAtMs: 1,
      updatedAtMs: 1,
      threadCount: 1,
      unreadCount: 0,
    });
    const store = {
      listChannels: vi.fn<LinkedChatStore["listChannels"]>(async () => [
        channel("trip", "channel", "Trip"),
        channel("other", "channel", "Other"),
        channel("dm-ana", "dm"),
      ]),
      getChannelWireId: vi.fn<LinkedChatStore["getChannelWireId"]>(
        async ({ channelId }) => channelId,
      ),
    };
    const directory = await readChatDirectory(
      store,
      "ws",
      { kind: "owner", ownerUserId: "user-owner", grants: [] },
      { groups: new Set(["Trip"]) },
    );

    expect(store.getChannelWireId.mock.calls.map(([input]) => input.channelId)).toEqual(["trip"]);
    expect(directory.group("Trip")).toMatchObject({ channelId: "trip" });
  });
});

it("distinguishes an absent saved message from an unavailable engine", async () => {
  const getMessage = vi.fn<LinkedChatStore["getMessage"]>();
  getMessage.mockRejectedValueOnce(new Error("message-not-found"));
  expect(await hasChatMessage({ getMessage }, "workspace", "message")).toBe(false);
  getMessage.mockRejectedValueOnce(new Error("engine disconnected"));
  await expect(hasChatMessage({ getMessage }, "workspace", "message")).rejects.toThrow(
    "engine disconnected",
  );
  expect(getMessage).toHaveBeenCalledWith({ workspaceId: "workspace", messageId: "message" });
});
