import { describe, expect, it, vi } from "vitest";
import type { ChatChannelSummary } from "@dohc/workspace-contracts/engine";
import { createChatLinksReader } from "./chatLinks";
import type { ChatScope } from "../ipc/chatScope";
import type { RegistryEntry } from "./registryStore";
import { deferred } from "../testing/deferred";

type ListedChannel = Pick<ChatChannelSummary, "id" | "wireId">;

const raw = () => ({
  versionId: "main",
  subject: { channelWireId: "wire" },
  entries: [
    {
      file: { objectId: "object", path: "notes/a.md", folder: "notes" },
      attachmentId: "attachment",
      threadId: "thread",
      messageId: "message",
      mentionedAtMs: 1,
      author: {
        authorKind: "human",
        authorDisplayName: "Ada",
        authorUserId: "secret-user",
        authorActorKey: "secret-key",
      },
    },
  ],
  unchecked: [],
  complete: true,
  indexBuilding: false,
  mountsCovered: true,
  sharedChannelRowsUncovered: 0,
  nextCursor: "sealed",
});
function harness(share = false) {
  let workspace = {
    workspaceId: "w",
    rootPath: "/w",
    ...(share
      ? {
          shareView: {
            shareId: "s",
            recipientUserId: "u",
            grantedSelector: { paths: ["notes"], versionId: null, access: "view" },
          },
        }
      : {}),
  } as RegistryEntry;
  let generation = 1;
  const attachment = Symbol();
  const store = {
    listChannels: vi.fn(async (): Promise<ListedChannel[]> => [{ id: "channel", wireId: "wire" }]),
    getChannelWireId: vi.fn(async (_input: { workspaceId: string; channelId: string }) => "wire"),
    linksPage: vi.fn(async (_input: unknown) => raw()),
  };
  const withAuthority = vi.fn(async (work: () => Promise<unknown>) => work());
  const requireChatScope = vi.fn(
    async () =>
      ({
        kind: share ? "share" : "workspace",
        workspace,
        store,
        access: "view",
        withAuthority,
      }) as unknown as ChatScope,
  );
  const resolveEngineFiles = vi.fn(async (_workspace: unknown, _targets: unknown) => [
    { status: "found" as const, objectId: "object", path: "notes/a.md" },
  ]);
  const present = vi.fn(async () => ({ group: "opaque", hue: null, self: false }));
  const sync = vi.fn(async () => 0);
  const read = createChatLinksReader({
    requireChatScope,
    readWorkspace: () => workspace,
    principalGeneration: () => generation,
    currentAttachment: () => attachment,
    syncWorkspaceSharedChannels: sync,
    resolveEngineFiles,
    presentationRequest: async () => present,
  });
  return {
    read,
    store,
    requireChatScope,
    resolveEngineFiles,
    present,
    sync,
    withAuthority,
    change: (patch: Partial<RegistryEntry>) => {
      workspace = { ...workspace, ...patch };
    },
    principal: () => {
      generation++;
    },
  };
}
describe("chat Links authority", () => {
  it("returns null for an unknown conversation before reading candidates", async () => {
    const h = harness();
    h.store.listChannels.mockResolvedValue([]);
    expect(await h.read("w", { channelWireId: "missing" })).toBeNull();
    expect(h.store.linksPage).not.toHaveBeenCalled();
  });
  it("uses a listed wire ID without looking up any channels, even in a mixed list", async () => {
    const h = harness();
    h.store.listChannels.mockResolvedValue([
      { id: "legacy" },
      { id: "other", wireId: "other-wire" },
      { id: "channel", wireId: "wire" },
    ]);
    expect(await h.read("w", { channelWireId: "wire" })).toMatchObject({ nextCursor: "sealed" });
    expect(h.store.getChannelWireId).not.toHaveBeenCalled();
  });
  it("never matches a local ID or retries an explicitly unmapped channel", async () => {
    const h = harness();
    h.store.listChannels.mockResolvedValue([
      { id: "wire", wireId: null },
      { id: "other", wireId: "other-wire" },
    ]);
    expect(await h.read("w", { channelWireId: "wire" })).toBeNull();
    expect(h.store.getChannelWireId).not.toHaveBeenCalled();
    expect(h.store.linksPage).not.toHaveBeenCalled();
  });
  it("looks up only omitted wire IDs and treats failed lookups as misses", async () => {
    const h = harness();
    h.store.listChannels.mockResolvedValue([
      { id: "unmapped", wireId: null },
      { id: "other", wireId: "other-wire" },
      { id: "legacy" },
    ]);
    h.store.getChannelWireId.mockRejectedValueOnce(Error("unavailable"));
    expect(await h.read("w", { channelWireId: "wire" })).toBeNull();
    expect(h.store.linksPage).not.toHaveBeenCalled();
    expect(await h.read("w", { channelWireId: "wire" })).toMatchObject({ nextCursor: "sealed" });
    expect(h.store.getChannelWireId.mock.calls).toEqual([
      [{ workspaceId: "w", channelId: "legacy" }],
      [{ workspaceId: "w", channelId: "legacy" }],
    ]);
  });
  it("checks authority again after a fallback lookup", async () => {
    const h = harness();
    h.store.listChannels.mockResolvedValue([{ id: "legacy" }]);
    h.store.getChannelWireId.mockImplementation(async () => {
      h.principal();
      return "wire";
    });
    await expect(h.read("w", { channelWireId: "wire" })).rejects.toThrow(
      "chat-mention-access-changed",
    );
    expect(h.store.linksPage).not.toHaveBeenCalled();
  });
  it("omitting an absent file gives the same page as an empty conversation", async () => {
    const h = harness();
    h.resolveEngineFiles.mockResolvedValue([{ status: "absent" }] as never);
    const denied = await h.read("w", { channelWireId: "wire" });
    h.store.linksPage.mockResolvedValue({ ...raw(), entries: [] });
    const empty = await h.read("w", { channelWireId: "wire" });
    expect(denied).toEqual(empty);
    expect(denied).toEqual({ ...raw(), entries: [] });
    expect(h.present).not.toHaveBeenCalled();
    expect(JSON.stringify(denied)).not.toMatch(/notes|object|secret|author|omitted|count/);
  });
  it("refuses unknown authority instead of returning a partial success", async () => {
    const h = harness();
    h.requireChatScope.mockRejectedValue(new Error("unknown authority"));
    await expect(h.read("w", { channelWireId: "wire" })).rejects.toThrow("unknown authority");
    expect(h.store.linksPage).not.toHaveBeenCalled();
    const f = harness();
    f.resolveEngineFiles.mockRejectedValue(new Error("unknown file authority"));
    await expect(f.read("w", { channelWireId: "wire" })).rejects.toThrow("unknown file authority");
  });

  it("marks a narrower share scope incomplete and never borrows native file authority", async () => {
    const h = harness(true);
    const result = await h.read("w", { channelWireId: "wire" });
    expect(result).toMatchObject({ entries: [], complete: false });
    expect(h.resolveEngineFiles).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.withAuthority).toHaveBeenCalledOnce();
    expect(h.store.getChannelWireId).not.toHaveBeenCalled();
  });
  it("drops a response after principal authority changes", async () => {
    const h = harness(),
      pending = deferred<ReturnType<typeof raw>>();
    h.store.linksPage.mockReturnValue(pending.promise);
    const result = h.read("w", { channelWireId: "wire" });
    await vi.waitFor(() => expect(h.store.linksPage).toHaveBeenCalled());
    h.principal();
    pending.resolve(raw());
    await expect(result).rejects.toThrow("chat-mention-access-changed");
  });
});

it("binds continuation scope to authority between pages and preserves engine refusals", async () => {
  const h = harness();
  let original = "";
  h.store.linksPage.mockImplementation(async (input) => {
    const value = input as { scope: string; cursor?: string };
    if (value.cursor && value.scope !== original) throw Error("chat-mention-access-changed");
    original = value.scope;
    return raw();
  });
  await h.read("w", { channelWireId: "wire" });
  await h.read("w", { channelWireId: "wire", cursor: "sealed" });
  expect(h.sync).toHaveBeenCalledOnce();
  expect(h.store.listChannels).toHaveBeenCalledTimes(2);
  expect(h.store.getChannelWireId).not.toHaveBeenCalled();
  h.principal();
  await expect(h.read("w", { channelWireId: "wire", cursor: "sealed" })).rejects.toThrow(
    "chat-mention-access-changed",
  );
  h.store.linksPage.mockRejectedValue(Error("chat-conversation-links-changed"));
  await expect(h.read("w", { channelWireId: "wire", cursor: "sealed" })).rejects.toThrow(
    "chat-conversation-links-changed",
  );
});

it("omits reserved resolved paths", async () => {
  const h = harness();
  h.resolveEngineFiles.mockResolvedValue([
    { status: "found", objectId: "object", path: ".dohc/private.md" },
  ]);
  expect(await h.read("w", { channelWireId: "wire" })).toMatchObject({ entries: [] });
  expect(h.present).not.toHaveBeenCalled();
});
it("refuses damaged share authority without trying the owned file boundary", async () => {
  const h = harness(true);
  h.change({ shareView: { shareId: "s", grantedSelector: null } as never });
  await expect(h.read("w", { channelWireId: "wire" })).rejects.toThrow(
    "chat-mention-access-changed",
  );
  expect(h.store.linksPage).not.toHaveBeenCalled();
  expect(h.resolveEngineFiles).not.toHaveBeenCalled();
});
