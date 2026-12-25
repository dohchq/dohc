import { describe, expect, it, vi } from "vitest";
import { sharedChannelOperations } from "./shareOperations";
import { registerOperations } from "./operationTable";
import { createSharedChannelsIpc } from "./sharedChannelsIpc";
import { fetchSharedChannelInfo } from "../workspaces/sharedChannelInfo";
import type { ChatChannelSummary } from "@dohc/workspace-contracts/engine";

vi.mock("../workspaces/sharedChannelInfo", () => ({ fetchSharedChannelInfo: vi.fn() }));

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
  let generation = 1;
  const session = { workspaceId, attachmentId, generation: 1, isCurrent: () => true };
  type Event = { sender: string };
  type Workspace = PhysicalWorkspace<RegistryEntry>;
  type Operation = ExactRendererWorkspaceOperation<Workspace, typeof state, typeof session>;
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    string,
    Workspace,
    typeof state,
    typeof session
  >({
    currentSession: () => session,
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
  const mount = vi.fn(async () => undefined);
  const sharesChanged = vi.fn<(workspaceId: string) => void>();
  const reconcileReceivedShares = vi.fn<(listing: unknown) => Promise<void>>(async () => undefined);
  const store = {
    listChannels: vi.fn(async (): Promise<ChatChannelSummary[]> => []),
    getChannelWireId: vi.fn(
      async (_input: { workspaceId: string; channelId: string }): Promise<string | null> => null,
    ),
  };
  const helpers = createSharedChannelsIpc<Workspace, Operation>({
    requireEngineCapture: async (captured) => ({ workspace: captured }),
    assertWritableWorkspace: () => undefined,
    linkedChatStoreFor: () => store,
    remoteForWorkspace: async () => ({ credentials, credentialGeneration: generation }),
    currentCredentialGeneration: () => generation,
    currentCredentials: () => credentials,
    warmCredentialCache: warm,
    relayShareJsonWithCredentials: async <Result>(
      _credentials: CloudCredentials,
      _path: string,
      _init?: RequestInit,
    ) => (await relayListing()) as Result,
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
      assertTrustedSender: () => undefined,
      withActiveWorkspace: (event, id, message, work) =>
        withRendererWorkspaceOperation(event.sender, id, message, work),
    },
    sharedChannelOperations,
    helpers.handlers,
  );
  const invoke = async (channel: string, payload: unknown) =>
    handlers.get(channel)!({ sender: "window" }, payload);
  return {
    invoke,
    workspace,
    other,
    pull,
    notify,
    reconcileReceivedShares,
    rotateCredentials: () => {
      generation += 1;
    },
  };
}

describe("registered shared-channel handlers", () => {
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
