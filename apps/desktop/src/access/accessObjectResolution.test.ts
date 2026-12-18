import { expect, it, vi } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import {
  accessChatKind,
  resolveAccessFileObject,
  resolveAccessObject,
} from "./accessObjectResolution";
import type { RegistryEntry } from "../workspaces/registryStore";
import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";

it("bounds chat resolution to 100 wire lookups and does not claim absence beyond its page", async () => {
  const store = {
    listChannelsPage: vi.fn(
      async () =>
        ({
          channels: Array.from({ length: 100 }, (_, n) => ({ id: `local-${n}`, kind: "channel" })),
          nextCursor: "more",
        }) as never,
    ),
    getChannelWireId: vi.fn(
      async (_input: { workspaceId: string; channelId: string }) => "other-wire",
    ),
  };
  await expect(accessChatKind("w", "not-in-page", store)).rejects.toThrow("more than one page");
  expect(store.listChannelsPage).toHaveBeenCalledExactlyOnceWith({ workspaceId: "w", limit: 100 });
  expect(store.getChannelWireId).toHaveBeenCalledTimes(100);
  store.getChannelWireId.mockImplementation(async (input) =>
    input.channelId === "local-99" ? "origin-wire" : "other-wire",
  );
  expect(await accessChatKind("w", "origin-wire", store)).toBe("channel");
});
it("resolves an Access file through its own workspace and operation signal with the returned version", async () => {
  const workspace = { workspaceId: "owned-workspace" };
  const objectId = "file-object";
  const signal = new AbortController().signal;
  const resolveFiles = vi.fn<VersionedLiveAdapter["resolveFiles"]>().mockResolvedValue({
    versionId: "engine-draft",
    results: [{ status: "found", objectId, path: "Documents/file.md" }],
  });
  expect(
    await resolveAccessFileObject(workspace, objectId, (work) => work({ resolveFiles }), signal),
  ).toEqual({ path: "Documents/file.md", versionId: "engine-draft" });
  expect(resolveFiles).toHaveBeenCalledExactlyOnceWith({
    workspaceId: workspace.workspaceId,
    targets: [{ objectId }],
    signal,
  });
  expect(resolveFiles.mock.calls[0]?.[0].signal).toBe(signal);
});

it("marks only an ordinary Group of this workspace as reached by its members", async () => {
  const workspace = {
    workspaceId: "w",
    rootPath: "/w",
    sharedChannels: [
      {
        shareId: "joined",
        channelWireId: "joined-wire",
        relayUrl: "https://relay.test",
        recipientUserId: "me",
        ended: false,
      },
    ],
  } as unknown as RegistryEntry;
  const kinds: Record<string, "channel" | "dm" | "agent"> = {
    "group-wire": "channel",
    [GENERAL_CHANNEL_WIRE_ID]: "channel",
    "dm-wire": "dm",
    "agent-wire": "agent",
    "joined-wire": "channel",
  };
  const ports = {
    filePathForObjectId: async () => null,
    locatePath: async () => null,
    chatKind: async (wire: string) => kinds[wire] ?? null,
  };
  const members = async (channelWireId: string) =>
    (await resolveAccessObject(workspace, { kind: "chat", channelWireId }, ports)).members;
  expect(await members("group-wire")).toBe(true);
  for (const wire of [GENERAL_CHANNEL_WIRE_ID, "dm-wire", "agent-wire", "joined-wire"])
    expect(await members(wire)).toBeUndefined();
});
