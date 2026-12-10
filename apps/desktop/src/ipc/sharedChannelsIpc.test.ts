import { describe, expect, it, vi } from "vitest";
import { sharedChannelOperations } from "./shareOperations";
import { registerOperations } from "./operationTable";
import { createSharedChannelsIpc } from "./sharedChannelsIpc";
import { fetchSharedChannelInfo } from "../workspaces/sharedChannelInfo";
import type { ChatChannelSummary } from "@dohc/workspace-contracts/engine";

vi.mock("../workspaces/sharedChannelInfo", () => ({ fetchSharedChannelInfo: vi.fn() }));

function channel(overrides: Partial<ChatChannelSummary>): ChatChannelSummary {
  return {
    id: "chan",
    workspaceId: "workspace",
    name: "Team",
    slug: "team",
    kind: "channel",
    type: "both",
    purpose: "",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadCount: 0,
    unreadCount: 0,
    ...overrides,
  };
}
import {
  createWorkspaceAuthorityOwner,
  type PhysicalWorkspace,
} from "../workspaces/workspaceAuthorityOwner";
import {
  createRendererWorkspaceOperationRunner,
  type ExactRendererWorkspaceOperation,
} from "../window/rendererWorkspaceOperation";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import { type JoinedSharedChannel, type RegistryEntry } from "../workspaces/registryStore";
import { deferred } from "../testing/deferred";

const credentials: CloudCredentials = {
  serverUrl: "https://account.test",
  relayUrl: "https://relay.test",
  token: "token",
  userId: "member",
  email: "member@example.test",
};

function joined(id: string): JoinedSharedChannel {
  return {
    shareId: id,
    channelWireId: `wire-${id}`,
    access: "read-only",
    granterEmail: "owner@example.test",
    relayUrl: credentials.relayUrl!,
    recipientUserId: credentials.userId,
  };
}

async function harness(workspaceId = "workspace") {
  const workspace: RegistryEntry = {
    workspaceId,
    rootPath: "/workspace",
    kind: "personal",
    mode: "local-first",
    sharedChannels: [joined("shown"), joined("history")],
  };
  const other: RegistryEntry = {
    ...workspace,
    workspaceId: "other",
    rootPath: "/other",
    sharedChannels: [joined("elsewhere")],
  };
  const state = { operationLanes: new Map<string, Promise<void>>() };
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: (id: string) =>
      id === workspace.workspaceId ? workspace : id === other.workspaceId ? other : null,
    canonicalizeRoot: (root: string) => root,
    createState: () => state,
  });
  const attachmentId = await authorities.withOperation(
    workspaceId,
    (operation) => operation.workspace.attachmentId,
  );
  const otherAttachmentId = await authorities.withOperation(
    "other",
    (operation) => operation.workspace.attachmentId,
  );
  let rendererCurrent = true;
  let generation = 1;
  const session = { workspaceId, attachmentId, generation: 1, isCurrent: () => rendererCurrent };
  const otherSession = {
    workspaceId: "other",
    attachmentId: otherAttachmentId,
    generation: 1,
    isCurrent: () => true,
  };
  type Event = { sender: string; trusted: boolean };
  type Workspace = PhysicalWorkspace<RegistryEntry>;
  type Operation = ExactRendererWorkspaceOperation<Workspace, typeof state, typeof session>;
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    string,
    Workspace,
    typeof state,
    typeof session
  >({
    currentSession: (sender) => (sender === "other-window" ? otherSession : session),
    withPhysicalOperation: (workspaceId, work) => authorities.withOperation(workspaceId, work),
  });
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const relayListing = vi.fn(async (): Promise<unknown> => ({ granted: [], received: [] }));
  const warm = vi.fn(async () => undefined);
  const write = vi.fn(
    async (
      workspaceId: string,
      update: (channels: readonly JoinedSharedChannel[]) => readonly JoinedSharedChannel[],
    ) => {
      expect(workspaceId).toBe("workspace");
      workspace.sharedChannels = [...update(workspace.sharedChannels ?? [])];
    },
  );
  const pull = vi.fn(async () => ({ fetched: 0, applied: 0, skipped: 0, nextCursor: 0 }));
  const notify = vi.fn();
  const acknowledge = vi.fn();
  const unmount = vi.fn<() => Promise<{ folderLeft?: true }>>(async () => ({}));
  const push = vi.fn(async () => undefined);
  const claim = vi.fn(async () => undefined);
  const rotateAfterLookup = { value: false };
  const mount = vi.fn(async () => undefined);
  const sharesChanged = vi.fn<(workspaceId: string) => void>();
  const reconcileReceivedShares = vi.fn<(listing: unknown) => Promise<void>>(async () => undefined);
  const store = {
    listChannels: vi.fn(async (): Promise<ChatChannelSummary[]> => []),
    getChannelWireId: vi.fn(
      async (_input: { workspaceId: string; channelId: string }): Promise<string | null> => null,
    ),
  };
  const relayCalls: Array<{ path: string; init?: RequestInit }> = [];
  const helpers = createSharedChannelsIpc<Workspace, Operation>({
    requireEngineCapture: async (captured) => ({ workspace: captured }),
    assertWritableWorkspace: () => undefined,
    linkedChatStoreFor: () => store,
    remoteForWorkspace: async () => {
      // A rotation that lands after the lookup resolves and before the
      // handler resumes: the captured generation is already stale.
      const captured = generation;
      if (rotateAfterLookup.value) generation += 1;
      return { credentials, credentialGeneration: captured };
    },
    currentCredentialGeneration: () => generation,
    currentCredentials: () => credentials,
    warmCredentialCache: warm,
    relayShareJsonWithCredentials: async <Result>(
      _credentials: CloudCredentials,
      path: string,
      init?: RequestInit,
    ) => {
      relayCalls.push({ path, init });
      return (await relayListing()) as Result;
    },
    listWorkspaces: () => [workspace, other],
    updateWorkspaceSharedChannels: write,
    relayClientForWorkspace: () => ({ pullSharedChannel: pull, push, claim }),
    projectPendingChatBookmarksAfterPull: async () => undefined,
    normalizeServerUrl: (url) => url,
    acknowledgeWorkspaceShareSkips: acknowledge,
    notifyRenderer: notify,
    mountShareFolder: mount,
    unmountShareFolder: unmount,
    sharesChanged,
    reconcileReceivedShares,
  });
  registerOperations<typeof sharedChannelOperations, Event, Operation>(
    {
      handle: (channel, handler) => {
        expect(handlers.has(channel)).toBe(false);
        handlers.set(channel, handler);
      },
      assertTrustedSender: (event: Event) => {
        if (!event.trusted) throw new Error("untrusted");
      },
      withActiveWorkspace: (event, id, message, work) =>
        withRendererWorkspaceOperation(event.sender, id, message, work),
    },
    sharedChannelOperations,
    helpers.handlers,
  );
  const invoke = async (channel: string, payload: unknown, trusted = true, sender = "window") =>
    handlers.get(channel)!({ sender, trusted }, payload);
  return {
    handlers,
    invoke,
    workspace,
    other,
    authorities,
    helpers,
    relayListing,
    warm,
    write,
    pull,
    notify,
    acknowledge,
    mount,
    unmount,
    push,
    claim,
    rotateAfterLookup,
    store,
    relayCalls,
    sharesChanged,
    reconcileReceivedShares,
    work: [
      warm,
      relayListing,
      write,
      pull,
      notify,
      acknowledge,
      mount,
      unmount,
      push,
      claim,
      sharesChanged,
      reconcileReceivedShares,
    ],
    rotateCredentials: () => {
      generation += 1;
    },
    retireRenderer: () => {
      rendererCurrent = false;
    },
  };
}

describe("registered shared-channel handlers", () => {
  it.each(Object.values(sharedChannelOperations))(
    "rejects an untrusted sender on $channel before parsing or work",
    async (row) => {
      const h = await harness();
      await expect(h.invoke(row.channel, null, false)).rejects.toThrow("untrusted");
      for (const fn of h.work) expect(fn).not.toHaveBeenCalled();
    },
  );

  it.each(Object.values(sharedChannelOperations))(
    "rejects another open workspace on $channel before work",
    async (row) => {
      const h = await harness();
      const payload = row.payload.parse({
        workspaceId: "workspace",
        proposalId: "proposal",
        opIndex: 0,
        decision: "accept",
        channelId: "chan",
        recipientEmail: "peer@example.test",
        channelWireIds: [],
        shareId: "share",
        generation: 1,
      });
      await expect(h.invoke(row.channel, payload, true, "other-window")).rejects.toThrow(
        row.inactiveMessage,
      );
      for (const fn of h.work) expect(fn).not.toHaveBeenCalled();
    },
  );

  it("answers only requested local channels without waiting for credentials or the relay", async () => {
    const h = await harness();
    await expect(
      h.invoke(sharedChannelOperations.listJoinedSharedChannels.channel, {
        workspaceId: "workspace",
        channelWireIds: ["wire-shown", "missing", "wire-shown"],
      }),
    ).resolves.toEqual({
      joined: [
        {
          channelWireId: "wire-shown",
          joined: {
            shareId: "shown",
            channelWireId: "wire-shown",
            access: "read-only",
            granterEmail: "owner@example.test",
            ended: false,
          },
        },
        { channelWireId: "missing", joined: null },
      ],
    });
    expect(h.warm).not.toHaveBeenCalled();
    expect(h.relayListing).not.toHaveBeenCalled();
    await expect(
      h.invoke(sharedChannelOperations.listJoinedSharedChannels.channel, {
        workspaceId: "workspace",
      }),
    ).rejects.toThrow();
  });

  it("leaves a local tombstone and rejects a request for another window's workspace", async () => {
    const h = await harness();
    await h.invoke(sharedChannelOperations.leaveSharedChannel.channel, {
      workspaceId: "workspace",
      shareId: "shown",
    });
    expect(h.workspace.sharedChannels).toEqual([
      { ...joined("shown"), ended: true, left: true },
      joined("history"),
    ]);
    expect(h.other.sharedChannels).toEqual([joined("elsewhere")]);
    await expect(
      h.invoke(sharedChannelOperations.leaveSharedChannel.channel, {
        workspaceId: "other",
        shareId: "elsewhere",
      }),
    ).rejects.toThrow("changed workspaces");
    expect(h.write).toHaveBeenCalledOnce();
    expect(h.relayListing).not.toHaveBeenCalled();
  });

  it("unmounts a group on leave, leaves plain channels alone, and preserves leave on failure", async () => {
    const h = await harness();
    h.workspace.shareMounts = [
      {
        shareId: "shown",
        label: "team",
        granterEmail: "owner@example.test",
        relayUrl: credentials.relayUrl!,
        grantedSelector: { paths: ["team"], versionId: null, access: "view" },
      },
    ];
    await h.invoke(sharedChannelOperations.leaveSharedChannel.channel, {
      workspaceId: "workspace",
      shareId: "shown",
    });
    expect(h.unmount).toHaveBeenCalledWith({
      workspace: expect.objectContaining({ workspaceId: "workspace" }),
      shareId: "shown",
      assertCurrent: expect.any(Function),
    });
    await h.invoke(sharedChannelOperations.leaveSharedChannel.channel, {
      workspaceId: "workspace",
      shareId: "history",
    });
    expect(h.unmount).toHaveBeenCalledOnce();
    h.notify.mockClear();
    h.unmount.mockRejectedValueOnce(new Error("disk busy"));
    await expect(
      h.invoke(sharedChannelOperations.leaveSharedChannel.channel, {
        workspaceId: "workspace",
        shareId: "shown",
      }),
    ).rejects.toThrow("Left the Group, but its folder could not be removed. disk busy");
    expect(h.workspace.sharedChannels?.find((row) => row.shareId === "shown")?.ended).toBe(true);
    expect(h.notify).toHaveBeenCalledWith({ workspaceId: "workspace", chatChanged: true });
    h.unmount.mockResolvedValueOnce({ folderLeft: true });
    await expect(
      h.invoke(sharedChannelOperations.leaveSharedChannel.channel, {
        workspaceId: "workspace",
        shareId: "shown",
      }),
    ).rejects.toThrow("Left the Group. Its folder is still in shared-with-me/");
  });

  it("refuses joined answers when credentials change during reconciliation", async () => {
    const h = await harness(),
      started = deferred(),
      reconciled = deferred();
    h.reconcileReceivedShares.mockImplementation(() => {
      started.resolve();
      return reconciled.promise;
    });
    const pending = h.invoke(sharedChannelOperations.listChatChannelShares.channel, {
      workspaceId: "workspace",
      channelWireIds: ["wire-shown"],
    });
    await started.promise;
    h.rotateCredentials();
    reconciled.resolve();
    await expect(pending).rejects.toThrow("session changed");
  });

  it("shares a channel's folder with it, as one group grant", async () => {
    const h = await harness();
    h.store.listChannels.mockResolvedValue([
      channel({ folderPath: "team" }),
      channel({ id: "bare", name: "Bare", slug: "bare" }),
    ]);
    h.store.getChannelWireId.mockImplementation(async ({ channelId }) =>
      channelId === "chan" ? "wire-team" : "wire-bare",
    );
    h.relayListing.mockResolvedValue({ shareId: "share-team" });
    await expect(
      h.invoke(sharedChannelOperations.shareChatChannel.channel, {
        workspaceId: "workspace",
        channelId: "chan",
        recipientEmail: "ana@example.test",
        access: "read-only",
      }),
    ).resolves.toEqual({ shareId: "share-team" });
    await h.invoke(sharedChannelOperations.shareChatChannel.channel, {
      workspaceId: "workspace",
      channelId: "bare",
      recipientEmail: "ana@example.test",
    });
    expect(h.relayCalls.map((call) => JSON.parse(String(call.init?.body)))).toEqual([
      {
        recipientEmail: "ana@example.test",
        channelWireId: "wire-team",
        paths: ["team"],
        access: "read-only",
      },
      { recipientEmail: "ana@example.test", channelWireId: "wire-bare" },
    ]);
    // The group's channel must already be on the relay, so the share pushes
    // first; a chat-only share leaves that to the next sync pass.
    expect(h.push).toHaveBeenCalledOnce();
    expect(h.sharesChanged.mock.calls).toEqual([["workspace"], ["workspace"]]);
  });

  it("joining a group joins its channel and then mounts its folder", async () => {
    const h = await harness();
    const info = {
      shareId: "share-g",
      granterUserId: "owner",
      granterEmail: "owner@example.test",
      channelWireId: "wire-g",
      access: "read-write" as const,
      createdAtMs: 1,
    };
    vi.mocked(fetchSharedChannelInfo).mockResolvedValueOnce({ ...info, kind: "group" });
    h.store.listChannels.mockResolvedValue([channel({ id: "wire-g", name: "Launch team" })]);
    await expect(
      h.invoke(sharedChannelOperations.joinSharedChannel.channel, {
        workspaceId: "workspace",
        shareId: "share-g",
      }),
    ).resolves.toEqual({
      joined: {
        shareId: "share-g",
        channelWireId: "wire-g",
        access: "read-write",
        granterEmail: "owner@example.test",
        ended: false,
      },
    });
    expect(h.write).toHaveBeenCalledOnce();
    // The window reloads the workspace's summary, which lists the new mount.
    expect(h.notify.mock.calls).toEqual([[{ workspaceId: "workspace", summaryChanged: true }]]);
    expect(h.mount).toHaveBeenCalledWith({
      workspace: expect.objectContaining({ workspaceId: "workspace" }),
      shareId: "share-g",
      relayUrl: "https://relay.test",
      labelHint: "Launch team",
      assertCurrent: expect.any(Function),
    });
    vi.mocked(fetchSharedChannelInfo).mockResolvedValueOnce({
      ...info,
      shareId: "share-c",
      channelWireId: "wire-c",
      kind: "chat",
    });
    await h.invoke(sharedChannelOperations.joinSharedChannel.channel, {
      workspaceId: "workspace",
      shareId: "share-c",
    });
    expect(h.mount).toHaveBeenCalledOnce();
    vi.mocked(fetchSharedChannelInfo).mockResolvedValueOnce({
      ...info,
      shareId: "share-h",
      channelWireId: "wire-h",
      kind: "group",
    });
    h.mount.mockRejectedValueOnce(new Error("disk full"));
    await expect(
      h.invoke(sharedChannelOperations.joinSharedChannel.channel, {
        workspaceId: "workspace",
        shareId: "share-h",
      }),
    ).rejects.toThrow("Joined the group's chat, but its folder could not be added. disk full");
    expect(h.workspace.sharedChannels?.some((row) => row.shareId === "share-h")).toBe(true);
  });

  it("refuses to join a re-granted group that another workspace still holds, until that row ends", async () => {
    const h = await harness();
    // A new grant, under a new share id, for the channel the other workspace holds.
    const regrant = {
      shareId: "new-grant",
      granterUserId: "owner",
      granterEmail: "owner@example.test",
      channelWireId: "wire-elsewhere",
      access: "read-write" as const,
      createdAtMs: 1,
      kind: "chat" as const,
    };
    const before = h.workspace.sharedChannels;
    vi.mocked(fetchSharedChannelInfo).mockResolvedValueOnce(regrant);
    await expect(
      h.invoke(sharedChannelOperations.joinSharedChannel.channel, {
        workspaceId: "workspace",
        shareId: "new-grant",
      }),
    ).rejects.toThrow("already lives in other");
    expect(h.workspace.sharedChannels).toBe(before);
    expect(h.pull).not.toHaveBeenCalled();
    h.other.sharedChannels = [{ ...joined("elsewhere"), ended: true }];
    h.notify.mockClear();
    h.pull.mockResolvedValueOnce({ fetched: 2, applied: 2, skipped: 0, nextCursor: 2 });
    vi.mocked(fetchSharedChannelInfo).mockResolvedValueOnce(regrant);
    await h.invoke(sharedChannelOperations.joinSharedChannel.channel, {
      workspaceId: "workspace",
      shareId: "new-grant",
    });
    expect(h.workspace.sharedChannels?.some((row) => row.shareId === "new-grant")).toBe(true);
    expect(h.notify).toHaveBeenCalledWith({ workspaceId: "workspace", chatChanged: true });
  });
});
