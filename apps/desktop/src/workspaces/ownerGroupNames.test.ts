import type { ChatChannelSummary } from "@dohc/workspace-contracts/engine";
import { expect, it, vi } from "vitest";
import { readOwnerGroupNames } from "./ownerGroupNames";

function channel(id: string, fields: Partial<ChatChannelSummary> = {}): ChatChannelSummary {
  return {
    id,
    workspaceId: "home",
    name: "Team " + id,
    slug: id,
    kind: "channel",
    type: "both",
    purpose: "",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadCount: 0,
    unreadCount: 0,
    ...fields,
  };
}

it("uses listed group wire IDs without per-channel reads", async () => {
  const listChannels = vi.fn(async () =>
    Array.from({ length: 2000 }, (_, i) => channel(String(i), { wireId: "wire-" + i })),
  );
  const getChannelWireId = vi.fn(async () => null);
  const names = await readOwnerGroupNames("home", { listChannels, getChannelWireId });
  expect(listChannels.mock.calls).toEqual([[{ workspaceId: "home" }]]);
  expect(getChannelWireId).not.toHaveBeenCalled();
  expect(names.size).toBe(2000);
  expect(names.get("wire-1999")).toBe("Team 1999");
});

it("only resolves omitted group IDs and keeps the last name in list order", async () => {
  const listChannels = async () => [
    channel("first", { wireId: "a" }),
    channel("legacy-a"),
    channel("unmapped", { wireId: null }),
    channel("dm", { kind: "dm", wireId: "a" }),
    channel("agent", { kind: "agent" }),
    channel("legacy-b"),
    channel("last", { wireId: "b" }),
  ];
  const getChannelWireId = vi.fn(async ({ channelId }: { channelId: string }) =>
    channelId === "legacy-a" ? "a" : "b",
  );
  const names = await readOwnerGroupNames("home", { listChannels, getChannelWireId });
  expect(getChannelWireId.mock.calls).toEqual([
    [{ workspaceId: "home", channelId: "legacy-a" }],
    [{ workspaceId: "home", channelId: "legacy-b" }],
  ]);
  expect([...names]).toEqual([
    ["a", "Team legacy-a"],
    ["b", "Team last"],
  ]);
});

it("propagates failed legacy reads instead of returning partial names", async () => {
  const listChannels = async () => [channel("listed", { wireId: "a" }), channel("legacy")];
  const getChannelWireId = async () => {
    throw new Error("connection dropped");
  };
  await expect(readOwnerGroupNames("home", { listChannels, getChannelWireId })).rejects.toThrow(
    "connection dropped",
  );
});
