import { describe, expect, it, vi } from "vitest";
import { createChatLinksReader } from "./chatLinks";
import type { ChatScope } from "../ipc/chatScope";
import type { RegistryEntry } from "./registryStore";
import { deferred } from "../testing/deferred";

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
  let generation = 1,
    attachment = Symbol();
  const store = {
    listChannels: vi.fn(async () => [{ id: "channel" }]),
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
    reattach: () => {
      attachment = Symbol();
    },
  };
}
describe("chat Links authority", () => {
  it("admits the conversation before reading candidates; unknown and unreadable answer null", async () => {
    const h = harness();
    h.store.listChannels.mockResolvedValue([]);
    expect(await h.read("w", { channelWireId: "missing" })).toBeNull();
    expect(await h.read("w", { channelWireId: "wire" })).toBeNull();
    expect(h.store.linksPage).not.toHaveBeenCalled();
  });
  it.each(["absent"] as const)(
    "a chat grant never grants its %s file; omission has the empty page shape",
    async (status) => {
      const h = harness();
      h.resolveEngineFiles.mockResolvedValue([{ status }] as never);
      const denied = await h.read("w", { channelWireId: "wire" });
      h.store.linksPage.mockResolvedValue({ ...raw(), entries: [] });
      const empty = await h.read("w", { channelWireId: "wire" });
      expect(denied).toEqual(empty);
      expect(denied).toEqual({ ...raw(), entries: [] });
      expect(h.present).not.toHaveBeenCalled();
      expect(JSON.stringify(denied)).not.toMatch(/notes|object|secret|author|omitted|count/);
    },
  );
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
  h.principal();
  await expect(h.read("w", { channelWireId: "wire", cursor: "sealed" })).rejects.toThrow(
    "chat-mention-access-changed",
  );
  h.store.linksPage.mockRejectedValue(Error("chat-conversation-links-changed"));
  await expect(h.read("w", { channelWireId: "wire", cursor: "sealed" })).rejects.toThrow(
    "chat-conversation-links-changed",
  );
});
it.each([".dohc/private.md"])("omits reserved or escaping resolved paths: %s", async (path) => {
  const h = harness();
  h.resolveEngineFiles.mockResolvedValue([{ status: "found", objectId: "object", path }]);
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
