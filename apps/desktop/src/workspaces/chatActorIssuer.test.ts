import { describe, expect, it, vi } from "vitest";
import { resolveThreadActorSource, type ChatRelayIdentityStore } from "./chatRelayIdentity";
import type { RegistryEntry, JoinedSharedChannel } from "./registryStore";
import { join } from "node:path";
import { createRegistryStore } from "./registryStore";
import { createTestScratch } from "./testTemp";
import { deferred } from "../testing/deferred";

function fixture() {
  const channels: JoinedSharedChannel[] = [
    {
      shareId: "a",
      channelWireId: "wire-a",
      access: "read-write",
      granterEmail: null,
      relayUrl: "https://relay-a.test",
      serverUrl: "HTTPS://ACCOUNTS-A.TEST:443/base/",
      recipientUserId: "same-id",
    },
    {
      shareId: "b",
      channelWireId: "wire-b",
      access: "read-only",
      granterEmail: null,
      relayUrl: "https://relay-b.test",
      serverUrl: "https://accounts-b.test",
      recipientUserId: "same-id",
    },
  ];
  const workspace: Pick<RegistryEntry, "workspaceId" | "remote" | "sharedChannels" | "shareView"> =
    {
      workspaceId: "workspace",
      remote: { serverUrl: "https://owner.test", ownerUserId: "owner" },
      sharedChannels: channels,
    };
  const store: ChatRelayIdentityStore = {
    findThreadChannelId: vi.fn(async ({ threadId }) => threadId),
    getChannelWireId: vi.fn(async ({ channelId }) => `wire-${channelId}`),
  };
  return {
    workspace,
    channels,
    store,
    resolve: (threadId: string) =>
      resolveThreadActorSource({ readWorkspace: () => workspace, store, threadId }),
  };
}

describe("thread ActorIssuer", () => {
  it("keeps joined Groups from two account servers separate from their relays and workspace owner", async () => {
    const test = fixture();
    expect(await test.resolve("a")).toEqual({
      issuer: "https://accounts-a.test/base",
      shared: true,
    });
    expect(await test.resolve("b")).toEqual({ issuer: "https://accounts-b.test", shared: true });
    expect(await test.resolve("local")).toEqual({ issuer: "https://owner.test", shared: false });
  });

  it("does not infer received-share provenance from the mounting workspace, and marks its threads shared", async () => {
    const test = fixture();
    test.workspace.shareView = {
      shareId: "received",
      granterEmail: null,
      genericChatWritable: false,
      grantedSelector: { paths: ["notes"], versionId: null, access: "view" },
    };
    expect(await test.resolve("local")).toEqual({ issuer: null, shared: true });
  });

  it.each(["wire"])("discards a registry binding changed during the %s await", async () => {
    const test = fixture();
    const entered = deferred();
    const release = deferred();
    test.store.getChannelWireId = async () => {
      entered.resolve();
      await release.promise;
      return "wire-a";
    };
    const registry = createRegistryStore(
      join(await createTestScratch("chat-issuer-"), "registry.json"),
    );
    registry.register({
      ...test.workspace,
      rootPath: "/workspace",
      kind: "personal",
      mode: "local-first",
    });
    const pending = resolveThreadActorSource({
      store: test.store,
      threadId: "a",
      readWorkspace: () => registry.find("workspace"),
    });
    await entered.promise;
    // The old entry stays untouched: the registry publishes a replacement.
    registry.setSharedChannels("workspace", []);
    release.resolve();
    expect(await pending).toEqual({ issuer: null, shared: false });
  });
});
