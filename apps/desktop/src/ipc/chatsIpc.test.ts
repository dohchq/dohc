import { createChatLinksReader } from "../workspaces/chatLinks";
import { ownActorPresentation } from "../workspaces/actorPresentation";
import { requestDeclaredTool } from "@dohc/mcp/tools";
import { executeCli } from "@dohc/cli";
import { CLI_PROTOCOL_VERSION, type CliRequestWithoutToken } from "@dohc/cli/protocol";
import {
  handleCliRequestLine,
  type CliServerOptions,
  type CliWorkspaceContext,
} from "../cli/cliServer";
import { CHATS_STOPPED, chatOperations } from "./chatOperations";
import { ChatsLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { createDesktopLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import { createTestScratch, createTestScratchSync } from "../workspaces/testTemp";
import {
  StartChannelThreadResult,
  SendChatMessageResult,
  ListChatMessagesResult,
  ListChatThreadDecisionsResult,
  ResolveChatDecisionResult,
} from "./bridgeContract";
import { workspaceFileRefs } from "../workspaces/workspaceFileReferenceScopes";
import { createEngineFileResolver, workspaceFileRef } from "../workspaces/resolveEngineFiles";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { describe, expect, it, vi } from "vitest";
import type { ChatBookmark, ChatMessage, ChatThread } from "@dohc/workspace-contracts/engine";
import { createChatScopeCapability } from "./chatScope";
const neutralPresentation = { group: "neutral", hue: null, self: false };
import { chatMessageForIpc, registerChatsIpcHandlers } from "./chatsIpc";
import { ChatMessageRecord } from "./bridgeContract";
import { createChatWrites } from "../workspaces/chatWrites";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import type { DesktopLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";
import { deferred } from "../testing/deferred";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";

type ScopeKind = "local" | "view" | "comment" | "edit" | "ended" | "damaged" | "member";
type Event = { sender: { trusted: boolean } };
type Operation = { workspace: RegistryEntry; assertCurrent(): void };

function shown<Result extends object>(result: Result): Exclude<Result, { failure: string }> {
  if ("failure" in result)
    throw new Error(`The send saved but did not finish: ${String(result.failure)}`);
  return result as Exclude<Result, { failure: string }>;
}

function fixture(
  kind: ScopeKind = "local",
  persistedStore?: DesktopLinkedChatStore,
  liveThreadIdForWorkspace?: (workspaceId: string) => string | null,
) {
  const stateDirectory = createTestScratchSync("chats-ipc-settings-");
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath: "/workspace",
    kind: "personal",
    mode: "local-first",
  };
  if (kind === "damaged") Object.assign(workspace, { shareView: null });
  // A joined workspace: a membership at Comment.
  else if (kind === "member")
    workspace.shareView = {
      shareId: "share",
      granterEmail: null,
      genericChatWritable: false,
      relayUrl: "https://relay.test",
      recipientUserId: "owner",
      grantedSelector: { paths: [], versionId: null, access: "comment", wholeWorkspace: true },
    };
  else if (kind !== "local")
    workspace.shareView = {
      shareId: "share",
      granterEmail: "owner@example.test",
      genericChatWritable: true,
      grantedSelector: {
        paths: ["notes"],
        versionId: null,
        access: kind === "ended" ? "edit" : kind,
      },
      ...(kind === "ended" ? { ended: true } : {}),
    };
  const thread: ChatThread = {
    id: "thread",
    workspaceId: workspace.workspaceId,
    title: "Notes",
    createdAtMs: 1,
    updatedAtMs: 2,
    linkedFile: { objectId: "object", pathHint: "notes/a.md", linkedAtMs: 1 },
  };
  const message: ChatMessage = {
    id: "message",
    workspaceId: workspace.workspaceId,
    threadId: thread.id,
    author: { kind: "human", displayName: "Sam" },
    body: "A reply",
    createdAtMs: 3,
    attachments: [],
  };
  const bookmark: ChatBookmark = {
    bookmarkId: "bookmark",
    workspaceId: workspace.workspaceId,
    ownerUserId: "owner",
    targetKind: "thread",
    targetId: thread.id,
    threadId: thread.id,
    mode: "live",
    destinationPath: "Bookmarks/Chats/Notes--thread.md",
    state: "active",
    generation: 1,
    projectedGeneration: 0,
    projectionState: "pending",
    createdAtMs: 1,
    updatedAtMs: 2,
  };
  function storedAttachments(
    attachments: Parameters<DesktopLinkedChatStore["sendMessage"]>[0]["attachments"],
  ): ChatMessage["attachments"] {
    return (attachments ?? []).map((attachment, index) => ({
      ...attachment,
      attachmentId: `attachment-${index}`,
      threadId: thread.id,
      messageId: message.id,
      targetKind: "file",
      createdAtMs: message.createdAtMs,
    }));
  }
  const storeMethods = {
    createThread: vi.fn<DesktopLinkedChatStore["createThread"]>(async () => thread),
    getThread: vi.fn(async () => ({ thread })),
    listMessagesPage: vi.fn(async () => ({ messages: [] })),
    sendMessage: vi.fn<DesktopLinkedChatStore["sendMessage"]>(
      async ({ automation: _automation, authorActorKey, ...input }) => ({
        ...message,
        ...input,
        ...(authorActorKey !== null ? { authorActorKey } : {}),
        attachments: storedAttachments(input.attachments),
      }),
    ),
    resolveChatDecision: vi.fn<DesktopLinkedChatStore["resolveChatDecision"]>(async (input) => ({
      ...input,
      state: "resolved",
      atMs: 4,
    })),
    setReaction: vi.fn<DesktopLinkedChatStore["setReaction"]>(async (input) => ({
      ...input,
      reactionId: "reaction",
      atMs: 4,
    })),
    listReactions: vi.fn<DesktopLinkedChatStore["listReactions"]>(async () => []),
    listThreadDecisions: vi.fn<DesktopLinkedChatStore["listThreadDecisions"]>(async () => [
      {
        workspaceId: workspace.workspaceId,
        threadId: thread.id,
        messageId: "question",
        state: "open",
        atMs: 1,
        options: ["Monday", "Tuesday"],
      },
    ]),
    listThreadAttachments: vi.fn<DesktopLinkedChatStore["listThreadAttachments"]>(async () => []),
    listFollows: vi.fn<DesktopLinkedChatStore["listFollows"]>(async () => []),
    listChannelThreads: vi.fn<DesktopLinkedChatStore["listChannelThreads"]>(async () => []),
    markThreadRead: vi.fn<DesktopLinkedChatStore["markThreadRead"]>(async (input) => ({
      ...input,
      lastReadSequence: input.upToSequence,
      revision: 7,
      updatedAtMs: 5,
    })),
    listMessages: vi.fn<DesktopLinkedChatStore["listMessages"]>(async () => [message]),
    listThreads: vi.fn<DesktopLinkedChatStore["listThreads"]>(async () => [thread]),
    listThreadsForFile: vi.fn<DesktopLinkedChatStore["listThreadsForFile"]>(async () => [thread]),
    linksPage: vi.fn<DesktopLinkedChatStore["linksPage"]>(async () => ({
      versionId: "main",
      subject: { channelWireId: "wire" },
      entries: [],
      unchecked: [],
      complete: true,
      indexBuilding: false,
      mountsCovered: true,
      sharedChannelRowsUncovered: 0,
      nextCursor: "sealed",
    })),
    fileMentionsPage: vi.fn<DesktopLinkedChatStore["fileMentionsPage"]>(async () => ({
      versionId: "main",
      subject: null,
      entries: [],
      unchecked: [],
      complete: true,
      indexBuilding: false,
      mountsCovered: true,
      sharedChannelRowsUncovered: 0,
      nextCursor: null,
    })),
    getThreadRevision: vi.fn<DesktopLinkedChatStore["getThreadRevision"]>(async () => 7),
    listChannels: vi.fn<DesktopLinkedChatStore["listChannels"]>(async () => []),
    ensureGeneralChannel: vi.fn<DesktopLinkedChatStore["ensureGeneralChannel"]>(async () => ({
      id: "general",
      workspaceId: "workspace",
      name: "General",
      slug: "general",
      kind: "channel",
      type: "posts",
      purpose: "",
      createdAtMs: 1,
      updatedAtMs: 1,
    })),
    findThreadChannelId: vi.fn<DesktopLinkedChatStore["findThreadChannelId"]>(
      async () => "channel",
    ),
    getChannelWireId: vi.fn<DesktopLinkedChatStore["getChannelWireId"]>(async () => "wire"),
    createChannel: vi.fn<DesktopLinkedChatStore["createChannel"]>(async (input) => ({
      ...input,
      id: "channel",
      kind: "channel",
      slug: "general",
      type: input.type ?? "posts",
      purpose: input.purpose ?? "",
      ...(input.folderPath ? { folderPath: input.folderPath } : {}),
      createdAtMs: 1,
      updatedAtMs: 1,
    })),
    startChannelThread: vi.fn<DesktopLinkedChatStore["startChannelThread"]>(
      async ({ automation: _automation, authorActorKey, ...input }) => ({
        thread: {
          id: thread.id,
          workspaceId: thread.workspaceId,
          title: thread.title,
          createdAtMs: 1,
          updatedAtMs: 2,
          channelId: input.channelId,
        },
        message: {
          ...message,
          ...input,
          ...(authorActorKey !== null ? { authorActorKey } : {}),
          attachments: storedAttachments(input.attachments),
        },
      }),
    ),
    listBookmarks: vi.fn<DesktopLinkedChatStore["listBookmarks"]>(async () => [bookmark]),
    ensureDefaultChannelFollows: vi.fn<DesktopLinkedChatStore["ensureDefaultChannelFollows"]>(
      async () => undefined,
    ),
    listPersonalFeed: vi.fn<DesktopLinkedChatStore["listPersonalFeed"]>(async () => ({
      items: [],
    })),
    saveBookmark: vi.fn<DesktopLinkedChatStore["saveBookmark"]>(async (input) => ({
      ...bookmark,
      ...input,
    })),
    setFollow: vi.fn<DesktopLinkedChatStore["setFollow"]>(async (input) => ({
      ...input,
      updatedAtMs: 5,
    })),
    markPersonalFeedSeen: vi.fn<DesktopLinkedChatStore["markPersonalFeedSeen"]>(async (input) => ({
      ...input,
      lastSeenCreatedAtMs: 3,
      lastSeenMessageId: "message",
      updatedAtMs: 5,
    })),
  };
  const store =
    persistedStore ??
    (new Proxy(storeMethods, {
      get(target, key) {
        if (key in target) return Reflect.get(target, key);
        throw new Error(`Unexpected chat store method: ${String(key)}`);
      },
    }) as unknown as DesktopLinkedChatStore);
  const captureMethods = {
    fileObjectIdForPath: vi.fn(async (_path: string) => "object" as string | null),
    captureUnreported: vi.fn(async () => {}),
    resolveFileForPath: vi.fn<WorkspaceEngineCapture["resolveFileForPath"]>(async () => ({
      objectId: "object",
      path: "notes/a.md",
    })),
  };
  const capture = captureMethods as unknown as WorkspaceEngineCapture;
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: (id) =>
      id === workspace.workspaceId
        ? workspace
        : id === "other"
          ? { ...workspace, workspaceId: "other", rootPath: "/other" }
          : null,
    canonicalizeRoot: (root) => root,
    createState: () => ({}),
  });
  const canonicalWorkspaceFor = (lease: ReturnType<typeof authorities.acquire>) => {
    lease.assertCurrent();
    return {
      ...workspace,
      rootPath: lease.binding.canonicalRootPath,
      attachmentId: lease.binding.attachmentId,
    };
  };
  const requireEngineCapture = vi.fn(
    async (_workspace: string | RegistryEntry, _feature: "Chats") => {
      if (shareViewIsPresent(workspace.shareView)) throw new Error("A shared view has no capture.");
      return { workspace, capture };
    },
  );
  const linkedChatStoreFor = vi.fn(() => store);
  const openWorkspaceActivity = vi.fn(async (): Promise<void> => undefined);
  const activity = { queueCloudSync: vi.fn() };
  const syncSharedChannelsForChatTarget = vi.fn(async () => 0);
  const pushShareViewChat = vi.fn(async (_workspaceId: string) => undefined);
  const createJoinedWorkspaceGroup = vi.fn(
    async (_view: RegistryEntry["shareView"], _input: { name: string }) => ({
      channelWireId: "channel_wire_joined",
    }),
  );
  const createOwnedWorkspaceGroup = vi.fn(
    async (_workspaceId: string, _input: { name: string }) => ({
      channelWireId: "channel_wire_joined",
    }),
  );
  const chatWriteListeners = new Set<() => void>();
  const pullJoinedWorkspace = vi.fn(async (_workspaceId: string) => undefined);
  const subscribeChatWrites = vi.fn((_workspaceId: string, listener: () => void) => {
    chatWriteListeners.add(listener);
    return () => {
      chatWriteListeners.delete(listener);
    };
  });
  const resolveEngineFiles = vi.fn<
    import("../workspaces/resolveEngineFiles").EngineFileResolver<
      import("@dohc/workspace-engine-client/daemon").EngineWorkspace
    >
  >(async (_workspace, targets) =>
    targets.map((target) =>
      ("path" in target ? target.path === "notes/a.md" : target.target.objectId === "object")
        ? { status: "found", objectId: "object", path: "notes/a.md" }
        : { status: "absent" },
    ),
  );
  const readOwnedWorkspaceText = vi.fn(async () => ({ text: "# Section\n" }));
  const chatScope = createChatScopeCapability({
    workspaceAuthorities: authorities,
    canonicalWorkspaceFor,
    requireEngineCapture,
    linkedChatStoreFor,
    openWorkspaceActivity,
    receivedShareEngine: {
      workspaceFor: (input) => ({
        workspaceId: input.engineWorkspaceId,
        rootPath: input.rootPath,
        attachmentId: input.attachmentId,
      }),
    },
    resolveEngineFiles,
    readOwnedWorkspaceText,
  });
  const warmCredentialCache = vi.fn(async (): Promise<void> => undefined);
  const scanChatDispatch = vi.fn(async () => undefined);
  const projectChatBookmarks = vi.fn();
  const ensureGroupFolder = vi.fn(
    async (_workspace: RegistryEntry, _folderPath: string): Promise<void> => undefined,
  );
  const agentWaitsForTrust = vi.fn(async (_workspaceId: string, _messageId: string) => false);
  const desktopChatBookmarks = {
    materializeChatBookmark: vi.fn(
      async (_workspace: RegistryEntry, _capture: WorkspaceEngineCapture, saved: ChatBookmark) => ({
        ...saved,
        projectionState: "ready" as const,
      }),
    ),
    archiveChatBookmark: vi.fn(async () => ({
      ...bookmark,
      state: "archived" as const,
      generation: 2,
      projectionState: "ready" as const,
    })),
  };
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const chatRelayIdentityFor = vi.fn<
    Parameters<typeof registerChatsIpcHandlers>[0]["chatRelayIdentityFor"]
  >(async (_workspaceId, target) =>
    "threadId" in target && target.threadId === "thread-joined"
      ? { joinedChannel: null, authorUserId: "recipient" }
      : { joinedChannel: null, authorUserId: "verified-owner" },
  );
  let chatCredentials: CloudCredentials | null = {
    serverUrl: "https://cloud.test",
    userId: "verified-owner",
    email: "sam@test.invalid",
    token: "token",
  };
  const chatWrites = createChatWrites({
    findWorkspace: () => ({
      ...workspace,
      remote: { serverUrl: "https://cloud.test", ownerUserId: "verified-owner" },
    }),
    currentPathOf: async () => null,
    warmCredentials: async () => undefined,
    currentCredentials: () => chatCredentials,
    currentCredentialGeneration: () => 0,
    currentSessionKey: () => null,
    sessionChanging: () => false,
    localUserDisplayName: () => "Sam",
    agentDisplayName: async () => "Nova",
    agentIdsToWake: async (_body, dmAgentId) => (dmAgentId === null ? [] : [dmAgentId]),
    localInstallationId: () => "local-owner",
    projectChatBookmarks,
    queueCloudSync: activity.queueCloudSync,
    syncSharedChannelsForChatTarget,
    pushShareViewChat,
    scanChatDispatch,
    betweenDispatchScans: (_workspaceId, write) => write(),
    notifyRenderer: () => undefined,
  });
  let ipcCredentials: CloudCredentials | null = null;
  const sender = { trusted: true };
  const held = authorities.acquire(workspace.workspaceId);
  let sessionCurrent = true;
  const session = {
    workspaceId: workspace.workspaceId,
    attachmentId: held.binding.attachmentId,
    generation: 1,
    isCurrent: () => sessionCurrent,
  };
  held.release();
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner({
    currentSession: (value: Event["sender"]) => (value === sender ? session : undefined),
    withPhysicalOperation: authorities.withOperation.bind(authorities),
  });
  const syncWorkspaceSharedChannels = vi.fn(async (_workspaceId: string) => 0);
  const notifyRenderer = vi.fn();
  const assertTrustedSender = vi.fn((event: Event) => {
    if (!event.sender.trusted) throw new Error("Untrusted sender");
  });
  const chatLinks = createChatLinksReader({
    requireChatScope: chatScope.requireChatScope,
    syncWorkspaceSharedChannels,
    readWorkspace: () => workspace,
    principalGeneration: () => 0,
    currentAttachment: () => authorities.currentBinding(workspace.workspaceId).attachmentId,
    resolveEngineFiles,
    presentationRequest: async () => async () => neutralPresentation,
  });
  registerChatsIpcHandlers<Event["sender"], Event, Operation>({
    registerHandler: (channel, handler) => handlers.set(channel, handler),
    assertTrustedSender,
    chatScope,
    requireEngineCapture,
    linkedChatStoreFor,
    chatWrites,
    chatLinks,
    assertWritableWorkspace: (value) => {
      if (shareViewIsPresent(value.shareView)) throw new Error("Read-only workspace");
    },
    readWorkspace: () => workspace,
    currentCredentialGeneration: () => 0,
    stateDir: () => stateDirectory,
    warmCredentialCache,
    localUserId: () => "owner",
    localInstallationId: () => "local-owner",
    currentCredentials: () => ipcCredentials,
    chatRelayIdentityFor,
    syncWorkspaceSharedChannels,
    syncSharedChannelsForChatTarget,
    syncRendererWorkspaceSharedChannels: async (operation) => {
      const rows = await syncWorkspaceSharedChannels(operation.workspace.workspaceId);
      operation.assertCurrent();
      return rows;
    },
    withRendererWorkspaceOperation,
    resolveEngineFiles,
    activity,
    desktopChatBookmarks,
    notifyRenderer,
    automationCollectionOf: () => () => null,
    ensureGroupFolder,
    agentWaitsForTrust,
    liveThreadIdForWorkspace: liveThreadIdForWorkspace ?? (() => null),
    createJoinedWorkspaceGroup,
    createOwnedWorkspaceGroup,
    subscribeChatWrites,
    pullJoinedWorkspace,
  });
  async function invoke(channel: string, payload: unknown, event: Event = { sender }) {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Missing chat handler: ${channel}`);
    return await handler(event, payload);
  }
  return {
    invoke,
    chatLinks,
    chatWrites,
    workspace,
    thread,
    message,
    bookmark,
    syncWorkspaceSharedChannels,
    storeMethods,
    captureMethods,
    capture,
    ensureGroupFolder,
    authorities,
    chatScope,
    requireEngineCapture,
    linkedChatStoreFor,
    openWorkspaceActivity,
    activity,
    syncSharedChannelsForChatTarget,
    resolveEngineFiles,
    readOwnedWorkspaceText,
    warmCredentialCache,
    chatRelayIdentityFor,
    scanChatDispatch,
    projectChatBookmarks,
    desktopChatBookmarks,
    notifyRenderer,
    agentWaitsForTrust,
    pushShareViewChat,
    createJoinedWorkspaceGroup,
    createOwnedWorkspaceGroup,
    subscribeChatWrites,
    signalChatWrite: () => {
      for (const listener of [...chatWriteListeners]) listener();
    },
    signOutChatWrites: () => {
      chatCredentials = null;
    },
    signInHandlers: (credentials: CloudCredentials) => {
      ipcCredentials = credentials;
    },
    endSession: () => {
      sessionCurrent = false;
    },
  };
}

it("received file chats use tokens after a rename, so clicking the listed path finds the same thread", async () => {
  const h = fixture("view");
  const objectId = "share-object:v1:" + "a".repeat(64);
  h.workspace.shareView!.receivedIdentity = {
    receivedSource: "share-source:v1:" + "b".repeat(64),
    grantId: "grant",
    generation: 2,
  };
  h.thread.linkedFile = { objectId, pathHint: "notes/a.md", linkedAtMs: 1 };
  const engine = new VersionedLoopbackEngine();
  engine.seedTextFile({
    workspace: "workspace",
    path: "notes/renamed.md",
    text: "Shared",
    objectId,
  });
  const adapter = new VersionedLiveAdapter(
    { close() {}, sendRequest: (request) => engine.sendRequest(request) },
    "workspace",
    { workspaceId: "workspace" },
  );
  const resolve = createEngineFileResolver(
    async (_workspace: { workspaceId: string; shareView?: unknown }, work) => work(adapter),
    async () => [
      {
        workspace: h.workspace,
        pin: h.workspace.shareView!.receivedIdentity!,
        selector: { paths: ["notes"], versionId: null, access: "view" as const },
        assertCurrent() {},
      },
    ],
  );
  h.resolveEngineFiles.mockImplementation(resolve);
  await expect(
    h.invoke(chatOperations.listChatChannels.channel, { workspaceId: "workspace" }),
  ).resolves.toMatchObject({ fileThreads: [{ id: "thread", path: "notes/renamed.md" }] });
  expect(h.resolveEngineFiles).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceId: "workspace" }),
    workspaceFileRefs(h.workspace, objectId),
  );
  await expect(
    h.invoke(chatOperations.listFileChats.channel, {
      workspaceId: "workspace",
      path: "notes/renamed.md",
    }),
  ).resolves.toMatchObject({ fileObjectId: objectId, threads: [{ id: "thread" }] });
  expect(h.storeMethods.listThreadsForFile).toHaveBeenCalledWith({
    workspaceId: "workspace",
    objectId,
  });
  expect(h.requireEngineCapture).not.toHaveBeenCalled();
  expect(h.storeMethods.ensureGeneralChannel).not.toHaveBeenCalled();
  h.resolveEngineFiles.mockResolvedValue([{ status: "absent" }]);
  await expect(
    h.invoke(chatOperations.listChatChannels.channel, { workspaceId: "workspace" }),
  ).resolves.toMatchObject({ fileThreads: [{ id: "thread", path: null }] });
});

const mutations = [
  {
    name: "create",
    channel: chatOperations.createFileChat.channel,
    payload: { workspaceId: "workspace", path: "notes/a.md" },
    method: "createThread",
  },
  {
    name: "send",
    channel: chatOperations.sendChatMessage.channel,
    payload: { workspaceId: "workspace", threadId: "thread", body: "Hello" },
    method: "sendMessage",
  },
  {
    name: "answer",
    channel: chatOperations.sendChatMessage.channel,
    payload: {
      workspaceId: "workspace",
      threadId: "thread",
      body: "Monday",
      resolves: [{ messageId: "question", chosenOption: "Monday" }],
    },
    method: "resolveChatDecision",
  },
  {
    name: "reaction",
    channel: chatOperations.setChatReaction.channel,
    payload: {
      workspaceId: "workspace",
      threadId: "thread",
      messageId: "message",
      emoji: "👍",
      state: "added",
    },
    method: "setReaction",
  },
] as const;

describe("chat sender binding", () => {
  it.each(Object.values(chatOperations))(
    "refuses an untrusted sender on $channel before parsing or calling services",
    async (row) => {
      const h = fixture();
      await expect(
        h.invoke(row.channel, undefined, { sender: { trusted: false } }),
      ).rejects.toThrow("Untrusted sender");
      const services = [
        h.requireEngineCapture,
        h.linkedChatStoreFor,
        h.openWorkspaceActivity,
        h.warmCredentialCache,
        h.resolveEngineFiles,
        h.readOwnedWorkspaceText,
        h.chatRelayIdentityFor,
        h.ensureGroupFolder,
        ...Object.values(h.storeMethods),
        ...Object.values(h.captureMethods),
        ...Object.values(h.desktopChatBookmarks),
      ];
      services.forEach((service) => expect(service).not.toHaveBeenCalled());
    },
  );

  it("keeps the chat listing's foreign-workspace refusal text", async () => {
    await expect(
      fixture().invoke(chatOperations.listChatChannels.channel, { workspaceId: "other" }),
    ).rejects.toThrow("Chats stopped because this window changed workspaces.");
  });

  const cases = [
    ...mutations.map(({ channel, payload }) => ({ channel, payload })),
    { channel: chatOperations.listFileChats.channel, payload: { path: "notes/a.md" } },
    {
      channel: chatOperations.chatFileMentionsPage.channel,
      payload: { subject: { path: "notes/a.md" } },
    },
    { channel: chatOperations.chatFileMentionsPage.channel, payload: {} },
    { channel: chatOperations.listChatBookmarks.channel, payload: {} },
    {
      channel: chatOperations.saveChatBookmark.channel,
      payload: { target: { kind: "thread", threadId: "thread" }, mode: "live" },
    },
    { channel: chatOperations.archiveChatBookmark.channel, payload: { bookmarkId: "bookmark" } },
    { channel: chatOperations.listChatMessages.channel, payload: { threadId: "thread" } },
    { channel: chatOperations.getChatThreadRevision.channel, payload: { threadId: "thread" } },
    { channel: chatOperations.listChatThreadDecisions.channel, payload: { threadId: "thread" } },
    { channel: chatOperations.listChatThreadAttachments.channel, payload: { threadId: "thread" } },
    { channel: chatOperations.listChatFollows.channel, payload: {} },
    {
      channel: chatOperations.setChatFollow.channel,
      payload: { target: { kind: "thread", threadId: "thread" }, state: "following" },
    },
    { channel: chatOperations.listPersonalChatFeed.channel, payload: {} },
    { channel: chatOperations.markPersonalChatFeedSeen.channel, payload: { headCursor: "cursor" } },
    { channel: chatOperations.createChatChannel.channel, payload: { name: "General" } },
    { channel: chatOperations.listChannelThreads.channel, payload: { channelId: "channel" } },
    {
      channel: chatOperations.startChannelThread.channel,
      payload: { channelId: "channel", body: "First message" },
    },
    {
      channel: chatOperations.markChatThreadRead.channel,
      payload: { threadId: "thread", upToSequence: 3 },
    },
    { channel: chatOperations.listChatReactions.channel, payload: { threadId: "thread" } },
  ];
  it.each(cases)("binds $channel before calling chat services", async ({ channel, payload }) => {
    const h = fixture();
    await h.invoke(channel, { ...payload, workspaceId: "workspace" });
    const services = [
      h.requireEngineCapture,
      h.linkedChatStoreFor,
      h.openWorkspaceActivity,
      h.warmCredentialCache,
      h.resolveEngineFiles,
      h.readOwnedWorkspaceText,
      h.chatRelayIdentityFor,
      h.ensureGroupFolder,
      ...Object.values(h.storeMethods),
      ...Object.values(h.captureMethods),
      ...Object.values(h.desktopChatBookmarks),
    ];
    services.forEach((service) => service.mockClear());
    const row = Object.values(chatOperations).find((operation) => operation.channel === channel);
    const refusal = row && "inactiveMessage" in row ? row.inactiveMessage : CHATS_STOPPED;
    await expect(h.invoke(channel, { ...payload, workspaceId: "other" })).rejects.toThrow(refusal);
    services.forEach((service) => expect(service).not.toHaveBeenCalled());
  });
});

describe("the personal feed names each item's viewer", () => {
  it("falls back only for the thread whose identity lookup rejects", async () => {
    const test = fixture();
    test.chatRelayIdentityFor.mockRejectedValueOnce(new Error("Identity unavailable"));
    test.storeMethods.listPersonalFeed.mockResolvedValueOnce({
      items: ["thread", "thread-joined"].map((threadId) => ({
        message: { ...test.message, id: `message-${threadId}`, threadId },
        thread: { ...test.thread, id: threadId },
        reactions: [],
        matchedBy: ["thread" as const],
      })),
    });
    const result = (await test.invoke(chatOperations.listPersonalChatFeed.channel, {
      workspaceId: "workspace",
    })) as {
      items: Array<{ viewerAuthorId?: string }>;
    };
    expect(result.items.map((row) => row.viewerAuthorId)).toEqual(["local-owner", "recipient"]);
  });

  it("normalizes each item's reactions to its thread's viewer", async () => {
    const test = fixture();
    const reaction = (threadId: string, messageId: string, authorId: string) => ({
      reactionId: `reaction-${messageId}-${authorId}`,
      threadId,
      messageId,
      emoji: "👍",
      author: { authorId, kind: "human" as const, displayName: "Sam" },
      state: "added" as const,
      atMs: 4,
    });
    const item = (threadId: string, messageId: string, authorId: string) => ({
      message: { ...test.message, id: messageId, threadId },
      thread: { ...test.thread, id: threadId },
      reactions: [reaction(threadId, messageId, authorId)],
      matchedBy: ["thread" as const],
    });
    test.storeMethods.listPersonalFeed.mockResolvedValueOnce({
      items: [
        item("thread", "message-own", "local-owner"),
        item("thread-joined", "message-joined", "local-owner"),
      ],
    });
    const result = (await test.invoke(chatOperations.listPersonalChatFeed.channel, {
      workspaceId: "workspace",
    })) as {
      items: Array<{ viewerAuthorId?: string; reactions: Array<{ authorId: string }> }>;
    };
    expect(result.items.map((row) => row.viewerAuthorId)).toEqual(["verified-owner", "recipient"]);
    expect(result.items.map((row) => row.reactions[0]?.authorId)).toEqual([
      "verified-owner",
      "recipient",
    ]);
  });
});

describe("chat message IPC identity", () => {
  it("preserves an optional author identity through the bridge contract", () => {
    const { message } = fixture();
    expect(
      ChatMessageRecord.parse(
        chatMessageForIpc(
          { ...message, authorUserId: "person-1" },
          () => null,
          neutralPresentation,
        ),
      ),
    ).toMatchObject({ authorUserId: "person-1" });
    expect(
      ChatMessageRecord.parse(chatMessageForIpc(message, () => null, neutralPresentation)),
    ).not.toHaveProperty("authorUserId");
    expect(
      ChatMessageRecord.parse(
        chatMessageForIpc({ ...message, authorAgentId: "codex" }, () => null, neutralPresentation),
      ),
    ).toMatchObject({ authorAgentId: "codex" });
    // A member's personal agent posts through the relay, which names it by its p- id.
    const personal = "p-abcdefghijklmnopqrstuvwxyz";
    expect(
      ChatMessageRecord.parse(
        chatMessageForIpc({ ...message, authorAgentId: personal }, () => null, neutralPresentation),
      ),
    ).toMatchObject({ authorAgentId: personal });
    expect(
      ChatMessageRecord.parse(chatMessageForIpc(message, () => null, neutralPresentation)),
    ).not.toHaveProperty("authorAgentId");
  });

  it("marks an agent that joined with a link, and never bridges its connection", () => {
    const { message } = fixture();
    const link = {
      kind: "link" as const,
      displayName: "Helper",
      grantId: "grant-1",
      principalId: "principal-1",
    };
    const agent = ChatMessageRecord.parse(
      chatMessageForIpc(
        { ...message, author: { ...link, agentConnectionId: "connection-1" } },
        () => null,
        neutralPresentation,
      ),
    );
    expect(agent).toMatchObject({
      authorKind: "link",
      authorDisplayName: "Helper",
      linkAgent: true,
    });
    expect(JSON.stringify(agent)).not.toMatch(/connection-1|grant-1|principal-1/);
    expect(
      ChatMessageRecord.parse(
        chatMessageForIpc({ ...message, author: link }, () => null, neutralPresentation),
      ),
    ).not.toHaveProperty("linkAgent");
  });

  it("carries an automation author, the automation that wrote the message, and where its Collection is now", () => {
    const { message } = fixture();
    const automated = {
      ...message,
      author: { kind: "automation" as const, displayName: "Stamp the finish date" },
      authorOwnerDisplayName: "Ice",
      automation: { automationId: "collection:object-tasks#stamp" },
    };
    const movedTo = (automationId: string) =>
      automationId === "collection:object-tasks#stamp" ? "Voyage/Tasks" : null;
    expect(
      ChatMessageRecord.parse(chatMessageForIpc(automated, movedTo, neutralPresentation)),
    ).toMatchObject({
      authorKind: "automation",
      authorDisplayName: "Stamp the finish date",
      authorOwnerDisplayName: "Ice",
      automation: { automationId: "collection:object-tasks#stamp", collectionPath: "Voyage/Tasks" },
    });
    expect(
      ChatMessageRecord.parse(chatMessageForIpc(automated, () => null, neutralPresentation)),
    ).toMatchObject({
      automation: { automationId: "collection:object-tasks#stamp", collectionPath: null },
    });
    const { automation: _automation, ...remote } = automated;
    expect(
      ChatMessageRecord.parse(chatMessageForIpc(remote, movedTo, neutralPresentation)),
    ).not.toHaveProperty("automation");
  });
});

describe("registered chat writes", () => {
  // Each handler must hand its write to chatWrites rather than the store: a
  // share scope reaching a store method would mean one bypassed it.
  for (const kind of ["view", "comment", "edit", "ended", "damaged"] as const) {
    it.each(mutations)(
      `${kind} scope refuses $name before any chat store operation`,
      async (mutation) => {
        const test = fixture(kind);
        await expect(test.invoke(mutation.channel, mutation.payload)).rejects.toThrow(
          "Chats are read-only in this shared view.",
        );
        for (const method of Object.values(test.storeMethods))
          expect(method).not.toHaveBeenCalled();
        expect(test.captureMethods.fileObjectIdForPath).not.toHaveBeenCalled();
        expect(test.resolveEngineFiles).not.toHaveBeenCalled();
        expect(test.chatRelayIdentityFor).not.toHaveBeenCalled();
        expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
        expect(test.requireEngineCapture).not.toHaveBeenCalled();
      },
    );
  }

  it.each(mutations)("permits a local $name through the registered handler", async (mutation) => {
    const test = fixture();
    await test.invoke(mutation.channel, mutation.payload);
    expect(test.storeMethods[mutation.method]).toHaveBeenCalledOnce();
    expect(test.requireEngineCapture).toHaveBeenCalledWith("workspace", "Chats");
    expect(test.activity.queueCloudSync).toHaveBeenCalledWith("workspace");
  });

  it.each(mutations)("refuses an untrusted $name before resolving authority", async (mutation) => {
    const test = fixture();
    await expect(
      test.invoke(mutation.channel, mutation.payload, { sender: { trusted: false } }),
    ).rejects.toThrow("Untrusted sender");
    expect(test.requireEngineCapture).not.toHaveBeenCalled();
    expect(test.linkedChatStoreFor).not.toHaveBeenCalled();
    expect(test.storeMethods[mutation.method]).not.toHaveBeenCalled();
  });

  it.each(mutations)(
    "rejects a malformed $name payload before resolving authority",
    async (mutation) => {
      const test = fixture();
      await expect(
        test.invoke(mutation.channel, { ...mutation.payload, workspaceId: "../outside" }),
      ).rejects.toThrow();
      expect(test.requireEngineCapture).not.toHaveBeenCalled();
      expect(test.linkedChatStoreFor).not.toHaveBeenCalled();
    },
  );

  it("sends as the local person whatever identity the payload claims", async () => {
    const test = fixture();
    await test.invoke(chatOperations.sendChatMessage.channel, {
      workspaceId: "workspace",
      threadId: "thread",
      body: "Hello",
      authorUserId: "forged",
      authorActorKey: '{"kind":"installation","installationId":"forged"}',
      author: { kind: "agent", displayName: "Forged" },
      fileReferences: [{ path: "notes/a.md" }],
    });
    expect(test.storeMethods.sendMessage).toHaveBeenCalledWith({
      workspaceId: "workspace",
      threadId: "thread",
      body: "Hello",
      author: { kind: "human", displayName: "Sam" },
      authorUserId: "verified-owner",
      authorActorKey: '{"kind":"account","issuer":"https://cloud.test","userId":"verified-owner"}',
      attachments: [{ objectId: "object", pathHint: "notes/a.md" }],
    });
    expect(test.projectChatBookmarks).toHaveBeenCalledWith("workspace");
    expect(test.scanChatDispatch).toHaveBeenCalledWith("workspace");
  });

  it("captures a file saved just before Send that the watcher has not reported", async () => {
    const test = fixture();
    let onDisk = false;
    test.captureMethods.captureUnreported.mockImplementation(async () => {
      onDisk = true;
    });
    test.captureMethods.fileObjectIdForPath.mockImplementation(async (path: string) =>
      path === "team/image.png" && !onDisk ? null : "object",
    );
    await test.invoke(chatOperations.sendChatMessage.channel, {
      workspaceId: "workspace",
      threadId: "thread",
      body: "Look",
      fileReferences: [{ path: "notes/a.md" }, { path: "team/image.png" }, { path: "b.pdf" }],
    });
    expect(test.captureMethods.captureUnreported).toHaveBeenCalledTimes(1);
    expect(test.storeMethods.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          { objectId: "object", pathHint: "notes/a.md" },
          { objectId: "object", pathHint: "team/image.png" },
          { objectId: "object", pathHint: "b.pdf" },
        ],
      }),
    );
  });

  it("says when Restricted Mode holds the agent a sent message asks, and answers a failed trust read with the saved message", async () => {
    const test = fixture();
    const send = { workspaceId: "workspace", threadId: "thread", body: "@Nova plan the day" };
    expect(
      shown(
        SendChatMessageResult.parse(
          await test.invoke(chatOperations.sendChatMessage.channel, send),
        ),
      ).waitsForTrust,
    ).toBeUndefined();
    test.agentWaitsForTrust.mockResolvedValueOnce(true);
    const held = shown(
      SendChatMessageResult.parse(await test.invoke(chatOperations.sendChatMessage.channel, send)),
    );
    expect(held.waitsForTrust).toBe(true);
    expect(test.agentWaitsForTrust).toHaveBeenLastCalledWith("workspace", held.message.id);
    test.agentWaitsForTrust.mockRejectedValueOnce(new Error("trust file unreadable"));
    await expect(test.invoke(chatOperations.sendChatMessage.channel, send)).resolves.toEqual({
      message: { id: "message", threadId: "thread" },
      failure: "Error: trust file unreadable",
    });
    test.agentWaitsForTrust.mockResolvedValueOnce(true);
    const started = shown(
      StartChannelThreadResult.parse(
        await test.invoke(chatOperations.startChannelThread.channel, {
          workspaceId: "workspace",
          channelId: "channel",
          body: "Plan the day",
        }),
      ),
    );
    expect(started.waitsForTrust).toBe(true);
    expect(test.agentWaitsForTrust).toHaveBeenLastCalledWith("workspace", started.message.id);
  });

  const sends = [
    {
      name: "a message",
      channel: chatOperations.sendChatMessage.channel,
      payload: { threadId: "thread", body: "Hello" },
      method: "sendMessage",
    },
    {
      name: "a choice",
      channel: chatOperations.sendChatMessage.channel,
      payload: {
        threadId: "thread",
        body: "Monday",
        resolves: [{ messageId: "question", chosenOption: "Monday" }],
      },
      method: "sendMessage",
    },
    {
      name: "a post",
      channel: chatOperations.startChannelThread.channel,
      payload: { channelId: "channel", body: "Hello" },
      method: "startChannelThread",
    },
  ] as const;
  it.each(sends)(
    "answers $name with its ids when the window changes workspaces after the save",
    async ({ channel, payload, method }) => {
      const test = fixture();
      test.warmCredentialCache.mockImplementationOnce(async () => {
        test.endSession();
      });
      const result = await test.invoke(channel, { workspaceId: "workspace", ...payload });
      expect(test.storeMethods[method]).toHaveBeenCalledOnce();
      expect(result).toEqual({
        message: { id: "message", threadId: "thread" },
        failure: `Error: ${CHATS_STOPPED}`,
      });
    },
  );
  it.each(sends)(
    "answers $name with its ids when the workspace closes after the save",
    async ({ channel, payload, method }) => {
      const test = fixture();
      test.warmCredentialCache.mockImplementationOnce(async () => {
        void test.authorities.invalidate("workspace");
      });
      const result = await test.invoke(channel, { workspaceId: "workspace", ...payload });
      expect(test.storeMethods[method]).toHaveBeenCalledOnce();
      expect(result).toEqual({
        message: { id: "message", threadId: "thread" },
        failure: "Error: This workspace was closed. Open it again.",
      });
    },
  );
  it.each(sends)(
    "sends none of $name's presentation once the window changed workspaces after it was read",
    async ({ channel, payload }) => {
      const test = fixture();
      test.agentWaitsForTrust.mockImplementationOnce(async () => {
        test.endSession();
        return true;
      });
      await expect(test.invoke(channel, { workspaceId: "workspace", ...payload })).resolves.toEqual(
        { message: { id: "message", threadId: "thread" }, failure: `Error: ${CHATS_STOPPED}` },
      );
    },
  );
  it.each(sends)("still refuses $name that saved nothing", async ({ channel, payload, method }) => {
    const test = fixture();
    test.endSession();
    await expect(test.invoke(channel, { workspaceId: "workspace", ...payload })).rejects.toThrow(
      CHATS_STOPPED,
    );
    expect(test.storeMethods[method]).not.toHaveBeenCalled();
    const engine = fixture();
    engine.storeMethods[method].mockRejectedValueOnce(new Error("The workspace engine stopped."));
    await expect(engine.invoke(channel, { workspaceId: "workspace", ...payload })).rejects.toThrow(
      "The workspace engine stopped.",
    );
  });
  it.each(sends)(
    "answers $name with its ids when the work after the write fails",
    async ({ channel, payload, method }) => {
      const test = fixture();
      test.projectChatBookmarks.mockImplementationOnce(() => {
        throw new Error("The bookmark projection stopped.");
      });
      await expect(test.invoke(channel, { workspaceId: "workspace", ...payload })).resolves.toEqual(
        {
          message: { id: "message", threadId: "thread" },
          failure: "Error: The bookmark projection stopped.",
        },
      );
      expect(test.storeMethods[method]).toHaveBeenCalledOnce();
      expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
    },
  );
  it("keeps why an answer failed when the reply saved and a later step failed too", async () => {
    const test = fixture();
    test.storeMethods.resolveChatDecision.mockRejectedValueOnce(
      new Error("Pick one of the poll's choices."),
    );
    test.warmCredentialCache.mockRejectedValueOnce(new Error("The credential store is busy."));
    await expect(
      test.invoke(chatOperations.sendChatMessage.channel, {
        workspaceId: "workspace",
        threadId: "thread",
        body: "Monday",
        resolves: [{ messageId: "question", chosenOption: "Monday" }],
      }),
    ).resolves.toEqual({
      message: { id: "message", threadId: "thread" },
      failure: "Error: The credential store is busy.",
      resolveFailures: [
        { messageId: "question", failure: "Error: Pick one of the poll's choices." },
      ],
    });
  });
  it.each(sends)(
    "answers $name to a window that changed workspaces with its ids and the refusal alone",
    async ({ channel, payload }) => {
      const test = fixture();
      test.storeMethods.resolveChatDecision.mockRejectedValueOnce(
        new Error("Pick one of the poll's choices."),
      );
      test.agentWaitsForTrust.mockImplementationOnce(async () => {
        test.endSession();
        throw new Error("The other workspace's trust file is unreadable.");
      });
      await expect(test.invoke(channel, { workspaceId: "workspace", ...payload })).resolves.toEqual(
        { message: { id: "message", threadId: "thread" }, failure: `Error: ${CHATS_STOPPED}` },
      );
    },
  );

  it("names the reaction's author as the viewer, locally when signed out", async () => {
    const test = fixture();
    test.signOutChatWrites();
    expect(
      await test.invoke(chatOperations.setChatReaction.channel, mutations[3].payload),
    ).toMatchObject({ viewerAuthorId: "local-owner" });
    expect(test.storeMethods.setReaction).toHaveBeenCalledWith({
      workspaceId: "workspace",
      threadId: "thread",
      messageId: "message",
      emoji: "👍",
      state: "added",
      author: { authorId: "local-owner", kind: "human", displayName: "Sam" },
    });
  });
});

describe("registered chat reads and reader-local state", () => {
  it.each(["local", "view", "comment", "edit", "ended", "damaged"] as const)(
    "marks a thread read in %s scope without replication",
    async (kind) => {
      const test = fixture(kind);
      expect(
        await test.invoke(chatOperations.markChatThreadRead.channel, {
          workspaceId: "workspace",
          threadId: "thread",
          upToSequence: 3,
        }),
      ).toEqual({ lastReadSequence: 3, revision: 7 });
      expect(test.storeMethods.markThreadRead).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "workspace",
        threadId: "thread",
        upToSequence: 3,
      });
      expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
      expect(test.syncSharedChannelsForChatTarget).not.toHaveBeenCalled();
    },
  );

  it("journals an account mark on the owner's workspace, and keeps a joined channel's read on this computer", async () => {
    const test = fixture();
    test.workspace.remote = { serverUrl: "https://cloud.test", ownerUserId: "verified-owner" };
    test.signInHandlers({
      serverUrl: "https://cloud.test",
      userId: "verified-owner",
      email: "sam@test.invalid",
      token: "token",
    });
    expect(
      await test.invoke(chatOperations.markChatThreadRead.channel, {
        workspaceId: "workspace",
        threadId: "thread",
        upToSequence: 3,
      }),
    ).toEqual({ lastReadSequence: 3, revision: 7 });
    expect(test.storeMethods.markThreadRead).toHaveBeenLastCalledWith({
      workspaceId: "workspace",
      threadId: "thread",
      upToSequence: 3,
      replicationOwnerUserId: "verified-owner",
    });
    expect(test.activity.queueCloudSync).toHaveBeenCalledExactlyOnceWith("workspace");

    // A joined channel sits in the owner's workspace but is someone else's share.
    test.workspace.sharedChannels = [
      {
        shareId: "share",
        channelWireId: "wire",
        access: "read-write",
        granterEmail: null,
        relayUrl: "https://relay.test",
        recipientUserId: "verified-owner",
      },
    ];
    await test.invoke(chatOperations.markChatThreadRead.channel, {
      workspaceId: "workspace",
      threadId: "thread",
      upToSequence: 3,
    });
    expect(test.storeMethods.markThreadRead).toHaveBeenLastCalledWith({
      workspaceId: "workspace",
      threadId: "thread",
      upToSequence: 3,
    });
    expect(test.activity.queueCloudSync).toHaveBeenCalledOnce();

    test.workspace.sharedChannels = [];
    test.signInHandlers({
      serverUrl: "https://cloud.test",
      userId: "someone-else",
      email: "x@test.invalid",
      token: "token",
    });
    await test.invoke(chatOperations.markChatThreadRead.channel, {
      workspaceId: "workspace",
      threadId: "thread",
      upToSequence: 3,
    });
    expect(test.storeMethods.markThreadRead).toHaveBeenLastCalledWith({
      workspaceId: "workspace",
      threadId: "thread",
      upToSequence: 3,
    });
    expect(test.activity.queueCloudSync).toHaveBeenCalledOnce();
  });

  it("resolves served file chats through the share engine without acquiring capture", async () => {
    const test = fixture("ended");
    expect(
      await test.invoke(chatOperations.listFileChats.channel, {
        workspaceId: "workspace",
        path: "notes/a.md",
      }),
    ).toEqual({
      fileObjectId: "object",
      threads: [{ id: "thread", title: "Notes", createdAtMs: 1, updatedAtMs: 2 }],
    });
    expect(test.storeMethods.listThreadsForFile).toHaveBeenCalledWith({
      workspaceId: "workspace",
      objectId: "object",
    });
    expect(test.resolveEngineFiles).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "workspace", attachmentId: expect.any(Symbol) }),
      [{ path: "notes/a.md" }],
    );
    expect(test.requireEngineCapture).not.toHaveBeenCalled();
  });

  it("does not acquire a store after a held share open retires", async () => {
    const test = fixture("comment");
    const opened = deferred();
    const entered = deferred();
    test.openWorkspaceActivity.mockImplementationOnce(() => {
      entered.resolve();
      return opened.promise;
    });
    const read = test.invoke(chatOperations.listChatMessages.channel, {
      workspaceId: "workspace",
      threadId: "thread",
    });
    const rejected = expect(read).rejects.toThrow("This workspace was closed. Open it again.");
    await entered.promise;
    const retired = test.authorities.invalidate("workspace");
    opened.resolve();
    await Promise.all([rejected, retired]);
    expect(test.linkedChatStoreFor).not.toHaveBeenCalled();
    expect(test.storeMethods.listMessages).not.toHaveBeenCalled();
  });

  it("does not promote a retired share scope to its successor for file reads", async () => {
    const test = fixture("view");
    const scope = await test.chatScope.requireChatScope("workspace");
    await test.authorities.invalidate("workspace");
    const successor = test.authorities.acquire("workspace");
    successor.release();
    await expect(test.chatScope.chatFileObjectId(scope, "notes/a.md")).rejects.toThrow(
      "This workspace changed while this ran. Try again.",
    );
    expect(test.resolveEngineFiles).not.toHaveBeenCalled();
  });

  // A joined workspace lists its Groups as an owned one does, so a Group's
  // threads and their parts read from the view's own store.
  it.each([
    {
      channel: chatOperations.listChannelThreads.channel,
      payload: { channelId: "channel" },
      method: "listChannelThreads",
    },
    {
      channel: chatOperations.listChatThreadDecisions.channel,
      payload: { threadId: "thread" },
      method: "listThreadDecisions",
    },
    {
      channel: chatOperations.listChatThreadAttachments.channel,
      payload: { threadId: "thread" },
      method: "listThreadAttachments",
    },
  ] as const)(
    "reads $method from a share view's own store",
    async ({ channel, payload, method }) => {
      const test = fixture("view");
      await test.invoke(channel, { workspaceId: "workspace", ...payload });
      expect(test.storeMethods[method]).toHaveBeenCalledOnce();
      expect(test.requireEngineCapture).not.toHaveBeenCalled();
    },
  );
});

describe("registered channels and personal chat projections", () => {
  it("creates local channels and their first message through the existing writers", async () => {
    const test = fixture();
    expect(
      await test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "General",
      }),
    ).toMatchObject({
      channel: { id: "channel", wireId: "channel", threadCount: 0, unreadCount: 0 },
    });
    expect(test.storeMethods.createChannel).toHaveBeenCalledWith({
      workspaceId: "workspace",
      name: "General",
      kind: "channel",
      folderPath: "general",
    });
    expect(test.ensureGroupFolder).toHaveBeenCalledWith(test.workspace, "general");
    expect(test.ensureGroupFolder.mock.invocationCallOrder[0]).toBeLessThan(
      test.storeMethods.createChannel.mock.invocationCallOrder[0]!,
    );
    expect(test.notifyRenderer).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace",
      chatChanged: true,
    });
    await test.invoke(chatOperations.startChannelThread.channel, {
      workspaceId: "workspace",
      channelId: "channel",
      body: "First message",
    });
    expect(test.storeMethods.startChannelThread).toHaveBeenCalledWith({
      workspaceId: "workspace",
      channelId: "channel",
      lane: "posts",
      body: "First message",
      author: { kind: "human", displayName: "Sam" },
      authorUserId: "verified-owner",
      authorActorKey: '{"kind":"account","issuer":"https://cloud.test","userId":"verified-owner"}',
    });
    expect(test.projectChatBookmarks).toHaveBeenCalledWith("workspace");
  });

  it("names the group when the engine refuses a taken or malformed name", async () => {
    const test = fixture();
    test.storeMethods.createChannel.mockRejectedValueOnce(new Error("channel-exists"));
    await expect(
      test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "Team",
      }),
    ).rejects.toMatchObject({
      name: "GroupNameTakenError",
      message: "A group with that name already exists.",
    });
    test.storeMethods.createChannel.mockRejectedValueOnce(new Error("invalid-channel-name"));
    await expect(
      test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "Team",
      }),
    ).rejects.toThrow("Use 1 to 80 characters, including at least one letter or number.");
    test.storeMethods.createChannel.mockRejectedValueOnce(new Error("disk full"));
    await expect(
      test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "Team",
      }),
    ).rejects.toThrow("disk full");
  });

  it("requires a usable default folder and creates no channel if the folder fails", async () => {
    const test = fixture();
    await expect(
      test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "💥",
      }),
    ).rejects.toThrow("Give the group a name with a letter or a number, or name its folder.");
    expect(test.ensureGroupFolder).not.toHaveBeenCalled();
    expect(test.storeMethods.createChannel).not.toHaveBeenCalled();
    test.ensureGroupFolder.mockRejectedValueOnce(new Error("disk full"));
    await expect(
      test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "Team",
      }),
    ).rejects.toThrow("disk full");
    expect(test.storeMethods.createChannel).not.toHaveBeenCalled();
    await test.invoke(chatOperations.createChatChannel.channel, {
      workspaceId: "workspace",
      name: "💥",
      folderPath: "team",
    });
    expect(test.storeMethods.createChannel).toHaveBeenCalledWith(
      expect.objectContaining({ folderPath: "team" }),
    );
    await test.invoke(chatOperations.createChatChannel.channel, {
      workspaceId: "workspace",
      name: "会议",
    });
    expect(test.ensureGroupFolder).toHaveBeenLastCalledWith(test.workspace, "会议");
    expect(test.storeMethods.createChannel).toHaveBeenLastCalledWith(
      expect.objectContaining({ folderPath: "会议" }),
    );
  });

  it("saves and archives with the existing bookmark owner after identity warming", async () => {
    const test = fixture();
    const warmed = deferred();
    const entered = deferred();
    test.warmCredentialCache.mockImplementationOnce(() => {
      entered.resolve();
      return warmed.promise;
    });
    const save = test.invoke(chatOperations.saveChatBookmark.channel, {
      workspaceId: "workspace",
      target: { kind: "thread", threadId: "thread" },
      mode: "live",
    });
    await entered.promise;
    expect(test.storeMethods.saveBookmark).not.toHaveBeenCalled();
    warmed.resolve();
    expect(await save).toMatchObject({
      bookmark: { bookmarkId: "bookmark", projectionState: "ready" },
    });
    expect(test.storeMethods.saveBookmark).toHaveBeenCalledWith({
      workspaceId: "workspace",
      ownerUserId: "owner",
      targetKind: "thread",
      targetId: "thread",
      mode: "live",
      destinationPath: "Bookmarks/Chats/Notes--thread.md",
    });
    expect(test.desktopChatBookmarks.materializeChatBookmark).toHaveBeenCalledWith(
      test.workspace,
      test.capture,
      expect.objectContaining({ bookmarkId: "bookmark" }),
    );
    expect(
      await test.invoke(chatOperations.archiveChatBookmark.channel, {
        workspaceId: "workspace",
        bookmarkId: "bookmark",
      }),
    ).toMatchObject({ bookmark: { state: "archived", generation: 2 } });
    expect(test.desktopChatBookmarks.archiveChatBookmark).toHaveBeenCalledWith(
      test.workspace,
      test.capture,
      "owner",
      "bookmark",
    );
  });

  it("refuses to follow an automation as an author", async () => {
    const test = fixture();
    test.storeMethods.listMessages.mockResolvedValueOnce([
      {
        ...test.message,
        author: { kind: "automation", displayName: "Stamp the finish date" },
        authorUserId: "person-1",
      },
    ]);
    await expect(
      test.invoke(chatOperations.setChatFollow.channel, {
        workspaceId: "workspace",
        target: { kind: "author", threadId: test.message.threadId, messageId: test.message.id },
        state: "following",
      }),
    ).rejects.toThrow("An automation cannot be followed. Follow its Group instead.");
    expect(test.storeMethods.setFollow).not.toHaveBeenCalled();
  });

  it("keeps personal follows and feed cursors owned by the warmed local identity", async () => {
    const test = fixture();
    await test.invoke(chatOperations.setChatFollow.channel, {
      workspaceId: "workspace",
      target: { kind: "thread", threadId: "thread" },
      state: "following",
      ownerUserId: "forged",
    });
    expect(test.storeMethods.setFollow).toHaveBeenCalledWith({
      workspaceId: "workspace",
      ownerUserId: "owner",
      targetKind: "thread",
      targetId: "thread",
      state: "following",
    });
    await test.invoke(chatOperations.markPersonalChatFeedSeen.channel, {
      workspaceId: "workspace",
      headCursor: "cursor",
      ownerUserId: "forged",
    });
    expect(test.storeMethods.markPersonalFeedSeen).toHaveBeenCalledWith({
      workspaceId: "workspace",
      ownerUserId: "owner",
      headCursor: "cursor",
    });
    expect(test.warmCredentialCache).toHaveBeenCalledTimes(2);
    expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
  });

  it.each([
    chatOperations.createChatChannel.channel,
    chatOperations.saveChatBookmark.channel,
    chatOperations.archiveChatBookmark.channel,
  ] as const)("keeps workspace-only operation %s behind capture", async (channel) => {
    const test = fixture("edit");
    const payloads = {
      [chatOperations.createChatChannel.channel]: { workspaceId: "workspace", name: "General" },
      [chatOperations.saveChatBookmark.channel]: {
        workspaceId: "workspace",
        target: { kind: "thread", threadId: "thread" },
        mode: "live",
      },
      [chatOperations.archiveChatBookmark.channel]: {
        workspaceId: "workspace",
        bookmarkId: "bookmark",
      },
    };
    await expect(test.invoke(channel, payloads[channel])).rejects.toThrow(
      "A shared view has no capture.",
    );
    expect(test.linkedChatStoreFor).not.toHaveBeenCalled();
    for (const method of Object.values(test.storeMethods)) expect(method).not.toHaveBeenCalled();
    expect(test.desktopChatBookmarks.archiveChatBookmark).not.toHaveBeenCalled();
  });

  it("refuses a new Group thread in a path share before writing", async () => {
    const test = fixture("edit");
    await expect(
      test.invoke(chatOperations.startChannelThread.channel, {
        workspaceId: "workspace",
        channelId: "channel",
        body: "First",
      }),
    ).rejects.toThrow("Chats are read-only in this shared view.");
    for (const method of Object.values(test.storeMethods)) expect(method).not.toHaveBeenCalled();
  });

  it.each(["edit", "member"] as const)(
    "keeps a %s view's follows and feed mark in its own store, never sent anywhere",
    async (kind) => {
      const test = fixture(kind);
      await test.invoke(chatOperations.setChatFollow.channel, {
        workspaceId: "workspace",
        target: { kind: "thread", threadId: "thread" },
        state: "following",
      });
      expect(test.storeMethods.setFollow).toHaveBeenCalledWith({
        workspaceId: "workspace",
        ownerUserId: "owner",
        targetKind: "thread",
        targetId: "thread",
        state: "following",
      });
      await test.invoke(chatOperations.markPersonalChatFeedSeen.channel, {
        workspaceId: "workspace",
        headCursor: "cursor",
      });
      expect(test.storeMethods.markPersonalFeedSeen).toHaveBeenCalledWith({
        workspaceId: "workspace",
        ownerUserId: "owner",
        headCursor: "cursor",
      });
      expect(test.requireEngineCapture).not.toHaveBeenCalled();
      expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
    },
  );
});

describe("a joined workspace", () => {
  it("lists Home from the view's own store without syncing the owner's channels", async () => {
    const test = fixture("member");
    test.storeMethods.listPersonalFeed.mockResolvedValueOnce({
      items: [
        {
          message: test.message,
          thread: test.thread,
          reactions: [],
          matchedBy: ["thread" as const],
        },
      ],
    });
    const result = (await test.invoke(chatOperations.listPersonalChatFeed.channel, {
      workspaceId: "workspace",
    })) as { items: unknown[] };
    expect(result.items).toHaveLength(1);
    expect(test.storeMethods.listPersonalFeed).toHaveBeenCalledOnce();
    expect(test.syncWorkspaceSharedChannels).not.toHaveBeenCalled();
    expect(test.requireEngineCapture).not.toHaveBeenCalled();
  });

  it("names the viewer's own messages You and everyone else by name", async () => {
    const test = fixture("member");
    const own = {
      ...test.message,
      author: { kind: "human" as const, displayName: "Sam Rivera" },
      authorUserId: "owner",
      authorActorKey: '{"kind":"installation","installationId":"local-owner"}',
    };
    const other = {
      ...test.message,
      id: "other",
      author: { kind: "human" as const, displayName: "Alice Chen" },
      authorUserId: "alice",
    };
    test.storeMethods.listMessages.mockResolvedValueOnce([own, other]);
    const listed = (await test.invoke(chatOperations.listChatMessages.channel, {
      workspaceId: "workspace",
      threadId: "thread",
    })) as { messages: ChatMessageRecord[] };
    expect(listed.messages.map((message) => message.authorDisplayName)).toEqual([
      "You",
      "Alice Chen",
    ]);
  });

  // A rebuilt copy pulls the viewer's posts back from the relay, which names
  // each author by account and serves no key this computer wrote.
  it("names the viewer's own message You after the copy was rebuilt", async () => {
    const test = fixture("member");
    const pulled = {
      ...test.message,
      author: { kind: "human" as const, displayName: "Sam Rivera" },
      authorUserId: "owner",
    };
    const other = {
      ...test.message,
      id: "other",
      author: { kind: "human" as const, displayName: "Alice Chen" },
      authorUserId: "alice",
    };
    test.storeMethods.listMessages.mockResolvedValueOnce([pulled, other]);
    const listed = (await test.invoke(chatOperations.listChatMessages.channel, {
      workspaceId: "workspace",
      threadId: "thread",
    })) as { messages: ChatMessageRecord[] };
    expect(listed.messages.map((message) => message.authorDisplayName)).toEqual([
      "You",
      "Alice Chen",
    ]);
    // "You" wears the viewer's own colour, not the colour of the account key it was pulled under.
    const own = ownActorPresentation("local-owner", null);
    expect(listed.messages[0]!.presentation).toMatchObject({ self: true, hue: own.hue });
    expect(listed.messages[1]!.presentation?.self).toBe(false);
  });

  it("keeps your own name in your own workspace", async () => {
    const test = fixture();
    const own = {
      ...test.message,
      authorActorKey: '{"kind":"installation","installationId":"local-owner"}',
    };
    test.storeMethods.listMessages.mockResolvedValueOnce([own]);
    const listed = (await test.invoke(chatOperations.listChatMessages.channel, {
      workspaceId: "workspace",
      threadId: "thread",
    })) as { messages: ChatMessageRecord[] };
    expect(listed.messages[0]!.authorDisplayName).toBe("Sam");
  });

  const arrived = {
    id: "channel_wire_joined",
    workspaceId: "workspace",
    name: "Team",
    slug: "team",
    kind: "channel" as const,
    type: "both" as const,
    purpose: "",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadCount: 0,
    unreadCount: 0,
  };

  it("creates an admin's Group through the relay and returns it once the pull brings it", async () => {
    const test = fixture("member");
    test.storeMethods.listChannels.mockResolvedValueOnce([]);
    const created = test.invoke(chatOperations.createChatChannel.channel, {
      workspaceId: "workspace",
      name: "Team",
      type: "both",
    });
    await vi.waitFor(() => expect(test.storeMethods.listChannels).toHaveBeenCalledOnce());
    test.storeMethods.listChannels.mockResolvedValue([arrived]);
    test.signalChatWrite();
    await expect(created).resolves.toMatchObject({
      channel: { id: "channel_wire_joined", name: "Team", wireId: "channel_wire_joined" },
    });
    expect(test.createJoinedWorkspaceGroup).toHaveBeenCalledWith(test.workspace.shareView, {
      name: "Team",
      type: "both",
    });
    expect(test.storeMethods.createChannel).not.toHaveBeenCalled();
    expect(test.ensureGroupFolder).not.toHaveBeenCalled();
    expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
    expect(test.requireEngineCapture).not.toHaveBeenCalled();
    expect(test.notifyRenderer).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace",
      chatChanged: true,
      paths: [],
    });
  });

  it("creates the owner's Group with a level through the relay, and syncs to bring it", async () => {
    const test = fixture();
    test.storeMethods.listChannels.mockResolvedValueOnce([]);
    const created = test.invoke(chatOperations.createChatChannel.channel, {
      workspaceId: "workspace",
      name: "Team",
      type: "both",
      level: "none",
    });
    await vi.waitFor(() => expect(test.storeMethods.listChannels).toHaveBeenCalledOnce());
    expect(test.activity.queueCloudSync).toHaveBeenCalledWith("workspace");
    test.storeMethods.listChannels.mockResolvedValue([arrived]);
    test.signalChatWrite();
    await expect(created).resolves.toMatchObject({
      channel: { id: "channel_wire_joined", name: "Team", wireId: "channel_wire_joined" },
    });
    expect(test.createOwnedWorkspaceGroup).toHaveBeenCalledWith("workspace", {
      name: "Team",
      type: "both",
      level: "none",
    });
    expect(test.createJoinedWorkspaceGroup).not.toHaveBeenCalled();
    expect(test.storeMethods.createChannel).not.toHaveBeenCalled();
    expect(test.ensureGroupFolder).not.toHaveBeenCalled();
    expect(test.notifyRenderer).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace",
      chatChanged: true,
      paths: [],
    });
  });

  it("passes an admin's chosen level to the relay", async () => {
    const test = fixture("member");
    test.storeMethods.listChannels.mockResolvedValue([arrived]);
    await test.invoke(chatOperations.createChatChannel.channel, {
      workspaceId: "workspace",
      name: "Team",
      level: "view",
    });
    expect(test.createJoinedWorkspaceGroup).toHaveBeenCalledWith(test.workspace.shareView, {
      name: "Team",
      level: "view",
    });
    expect(test.createOwnedWorkspaceGroup).not.toHaveBeenCalled();
  });

  it("refuses a folder for a joined workspace's Group before asking the relay", async () => {
    const test = fixture("member");
    await expect(
      test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "Team",
        folderPath: "Team",
      }),
    ).rejects.toThrow("A joined workspace's Groups have no folder of their own.");
    expect(test.createJoinedWorkspaceGroup).not.toHaveBeenCalled();
  });

  it("shows the relay's refusal of a member's New group", async () => {
    const test = fixture("member");
    test.createJoinedWorkspaceGroup.mockRejectedValueOnce(
      new Error("dohc could not create Team because only admins create Groups here."),
    );
    await expect(
      test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "Team",
      }),
    ).rejects.toThrow("only admins create Groups here");
    expect(test.storeMethods.listChannels).not.toHaveBeenCalled();
    expect(test.notifyRenderer).not.toHaveBeenCalled();
  });
});

describe("targeted file resolution", () => {
  it.each(["resolution failure", "deleted file"])(
    "retains the file-chat hint after %s",
    async (outcome) => {
      const test = fixture();
      if (outcome === "resolution failure")
        test.resolveEngineFiles.mockRejectedValue(new Error("Engine unavailable"));
      else test.resolveEngineFiles.mockResolvedValue([{ status: "absent" }]);
      expect(
        await test.invoke(chatOperations.listChatChannels.channel, { workspaceId: "workspace" }),
      ).toMatchObject({
        fileThreads: [{ id: "thread", path: "notes/a.md" }],
      });
    },
  );

  it("reads one all-files page and syncs once without resolving drawn paths", async () => {
    const test = fixture();
    const result = await test.invoke(chatOperations.chatFileMentionsPage.channel, {
      workspaceId: "workspace",
    });
    expect(result).toMatchObject({ entries: [], nextCursor: null });
    expect(test.storeMethods.fileMentionsPage).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace",
      scope: expect.any(String),
      sharedChannelRowsUncovered: 0,
    });
    expect(test.syncWorkspaceSharedChannels).toHaveBeenCalledOnce();
    expect(test.resolveEngineFiles).not.toHaveBeenCalled();
  });
  it("passes the optional subject and cursor through without draining", async () => {
    const test = fixture();
    await test.invoke(chatOperations.chatFileMentionsPage.channel, {
      workspaceId: "workspace",
      subject: { path: "notes/a.md" },
      cursor: "sealed",
    });
    expect(test.storeMethods.fileMentionsPage).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace",
      subject: { path: "notes/a.md" },
      cursor: "sealed",
      scope: expect.any(String),
      sharedChannelRowsUncovered: 0,
    });
  });
  it("resolves distinct linked file ids and retains display hints for absent objects", async () => {
    const test = fixture();
    test.storeMethods.listThreads.mockResolvedValue([
      test.thread,
      { ...test.thread, id: "duplicate" },
      {
        ...test.thread,
        id: "gone",
        linkedFile: { objectId: "gone", pathHint: "../legacy display hint", linkedAtMs: 1 },
      },
    ]);
    test.resolveEngineFiles.mockResolvedValue([
      { status: "found", objectId: "object", path: "moved.md" },
      { status: "absent" },
    ]);
    expect(
      await test.invoke(chatOperations.listChatChannels.channel, { workspaceId: "workspace" }),
    ).toMatchObject({
      fileThreads: [
        { id: "thread", path: "moved.md" },
        { id: "duplicate", path: "moved.md" },
        { id: "gone", path: "../legacy display hint" },
      ],
    });
    expect(test.resolveEngineFiles).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "workspace" }),
      [workspaceFileRef("workspace", "object"), workspaceFileRef("workspace", "gone")],
    );
  });

  it("skips the joined-channel relay sync when listChatChannels passes localOnly", async () => {
    const test = fixture();
    await expect(
      test.invoke(chatOperations.listChatChannels.channel, {
        workspaceId: "workspace",
        localOnly: true,
      }),
    ).resolves.toMatchObject({ channels: [], fileThreads: [{ id: "thread" }] });
    expect(test.syncWorkspaceSharedChannels).not.toHaveBeenCalled();

    await expect(
      test.invoke(chatOperations.listChatChannels.channel, { workspaceId: "workspace" }),
    ).resolves.toMatchObject({ channels: [], fileThreads: [{ id: "thread" }] });
    expect(test.syncWorkspaceSharedChannels).toHaveBeenCalledOnce();
  });
});

it("gives the feed opening the same token as its thread without bridging a stored key", async () => {
  const h = fixture();
  const row = {
    ...h.message,
    authorActorKey: '{"kind":"installation","installationId":"local-owner"}',
    origin: "cli" as const,
  };
  h.storeMethods.listMessages.mockResolvedValueOnce([row]);
  h.storeMethods.listChannelThreads.mockResolvedValueOnce([
    {
      thread: { ...h.thread, channelId: "channel" },
      messageCount: 1,
      lastReadSequence: 0,
      unreadCount: 1,
      openDecisionCount: 0,
      openingMessage: { ...row, bodySnippet: row.body, reactions: [] },
    },
  ]);
  const listed = (await h.invoke(chatOperations.listChatMessages.channel, {
    workspaceId: "workspace",
    threadId: "thread",
  })) as { messages: ChatMessageRecord[] };
  const feed = (await h.invoke(chatOperations.listChannelThreads.channel, {
    workspaceId: "workspace",
    channelId: "channel",
  })) as { threads: { openingMessage: { presentation: ChatMessageRecord["presentation"] } }[] };
  expect(feed.threads[0]!.openingMessage.presentation).toEqual(listed.messages[0]!.presentation);
  expect(listed.messages[0]!.presentation.self).toBe(true);
  expect(JSON.stringify(listed)).not.toContain("authorActorKey");
  expect(JSON.stringify(feed)).not.toContain("authorActorKey");
});

it("names your agent's run in its post's token, in the message list and the feed opening", async () => {
  const h = fixture();
  const row = {
    ...h.message,
    author: { kind: "agent" as const, displayName: "Codex" },
    authorAgentId: "codex",
    origin: "cli" as const,
    authorActorKey:
      '{"kind":"agent","ownerKey":{"kind":"installation","installationId":"local-owner"},"claimedName":"Codex"}',
  };
  h.storeMethods.listMessages.mockResolvedValueOnce([row]);
  h.storeMethods.listChannelThreads.mockResolvedValueOnce([
    {
      thread: { ...h.thread, channelId: "channel" },
      messageCount: 1,
      lastReadSequence: 0,
      unreadCount: 1,
      openDecisionCount: 0,
      openingMessage: { ...row, bodySnippet: row.body, reactions: [] },
    },
  ]);
  const listed = (await h.invoke(chatOperations.listChatMessages.channel, {
    workspaceId: "workspace",
    threadId: "thread",
  })) as { messages: ChatMessageRecord[] };
  const feed = (await h.invoke(chatOperations.listChannelThreads.channel, {
    workspaceId: "workspace",
    channelId: "channel",
  })) as { threads: { openingMessage: { presentation: ChatMessageRecord["presentation"] } }[] };
  expect(listed.messages[0]!.presentation).toMatchObject({ self: true, agentId: "codex" });
  expect(feed.threads[0]!.openingMessage.presentation).toEqual(listed.messages[0]!.presentation);
});

it("keeps two unknown authors distinct in a received share view", async () => {
  const h = fixture("view");
  const alice = {
    ...h.message,
    author: { kind: "human" as const, displayName: "Alice" },
    authorUserId: "alice",
  };
  const bob = {
    ...alice,
    id: "bob",
    author: { kind: "human" as const, displayName: "Bob" },
    authorUserId: "bob",
  };
  h.storeMethods.listMessages.mockResolvedValueOnce([alice, bob, { ...alice, id: "alice-again" }]);
  const result = (await h.invoke(chatOperations.listChatMessages.channel, {
    workspaceId: "workspace",
    threadId: "thread",
  })) as { messages: ChatMessageRecord[] };
  const tokens = result.messages.map((row) => row.presentation);
  expect(tokens[0]).toMatchObject({ hue: null, self: false });
  expect(tokens[1]!.group).not.toBe(tokens[0]!.group);
  expect(tokens[2]!.group).toBe(tokens[0]!.group);
});

describe("poll IPC writes", () => {
  const doors = [
    {
      name: "send",
      channel: chatOperations.sendChatMessage.channel,
      target: { threadId: "thread" },
      method: "sendMessage",
    },
    {
      name: "start",
      channel: chatOperations.startChannelThread.channel,
      target: { channelId: "channel" },
      method: "startChannelThread",
    },
  ] as const;
  it.each(doors)(
    "passes a poll through chatWrites on $name",
    async ({ channel, target, method }) => {
      const test = fixture();
      const poll = { needsDecision: true, options: [" Monday ", "Tuesday"] };
      await test.invoke(channel, { workspaceId: "workspace", ...target, body: "When?", ...poll });
      expect(test.storeMethods[method]).toHaveBeenCalledWith(expect.objectContaining(poll));
    },
  );
  it.each(doors)(
    "passes choices without a decision flag on $name",
    async ({ channel, target, method }) => {
      const test = fixture();
      await test.invoke(channel, {
        workspaceId: "workspace",
        ...target,
        body: "When?",
        options: ["Monday", "Tuesday"],
      });
      const input = test.storeMethods[method].mock.calls[0]![0];
      expect(input).toMatchObject({ options: ["Monday", "Tuesday"] });
      expect(input).not.toHaveProperty("needsDecision");
    },
  );
  it.each([
    { name: "a decision flag", poll: { needsDecision: true }, count: 1 },
    { name: "choices alone", poll: { options: ["Monday", "Tuesday"] }, count: 1 },
    {
      name: "choices with a false decision flag",
      poll: { needsDecision: false, options: ["Monday", "Tuesday"] },
      count: 1,
    },
    {
      name: "a decision flag with no choices",
      poll: { needsDecision: true, options: [] },
      count: 1,
    },
    { name: "a plain message", poll: {}, count: 0 },
    { name: "no decision and no choices", poll: { needsDecision: false, options: [] }, count: 0 },
  ])("returns the opening decision count for $name", async ({ poll, count }) => {
    const test = fixture();
    const result = shown(
      StartChannelThreadResult.parse(
        await test.invoke(chatOperations.startChannelThread.channel, {
          workspaceId: "workspace",
          channelId: "channel",
          body: "When?",
          ...poll,
        }),
      ),
    );
    expect(result.thread.openDecisionCount).toBe(count);
  });
  it.each(doors)(
    "returns no decision and reads none for a plain message on $name",
    async ({ channel, target }) => {
      const test = fixture();
      const result = (await test.invoke(channel, {
        workspaceId: "workspace",
        ...target,
        body: "Hello",
      })) as { decision?: unknown };
      expect(result).not.toHaveProperty("decision");
      expect(test.storeMethods.listThreadDecisions).not.toHaveBeenCalled();
    },
  );
  it.each(doors)(
    "answers a written poll whose decision cannot be read back with its ids and why on $name",
    async ({ channel, target, method }) => {
      const test = fixture();
      test.storeMethods.listThreadDecisions.mockRejectedValueOnce(new Error("engine busy"));
      await expect(
        test.invoke(channel, {
          workspaceId: "workspace",
          ...target,
          body: "When?",
          options: ["Monday", "Tuesday"],
        }),
      ).resolves.toEqual({
        message: { id: "message", threadId: "thread" },
        failure: "Error: engine busy",
      });
      expect(test.storeMethods[method]).toHaveBeenCalledOnce();
    },
  );
  it.each(doors)(
    "answers a message whose trust read fails with its ids and why on $name",
    async ({ channel, target }) => {
      const test = fixture();
      test.agentWaitsForTrust.mockRejectedValueOnce(new Error("trust file unreadable"));
      await expect(
        test.invoke(channel, { workspaceId: "workspace", ...target, body: "@Nova plan the day" }),
      ).resolves.toEqual({
        message: { id: "message", threadId: "thread" },
        failure: "Error: trust file unreadable",
      });
    },
  );
  it.each(doors)(
    "refuses a poll in a share view on $name before persistence",
    async ({ channel, target }) => {
      const test = fixture("view");
      await expect(
        test.invoke(channel, {
          workspaceId: "workspace",
          ...target,
          body: "When?",
          needsDecision: true,
          options: ["Monday", "Tuesday"],
        }),
      ).rejects.toThrow("Chats are read-only in this shared view.");
      for (const method of Object.values(test.storeMethods)) expect(method).not.toHaveBeenCalled();
      expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
    },
  );
  const answer = {
    workspaceId: "workspace",
    threadId: "thread",
    body: "Monday",
    resolves: [{ messageId: "question", chosenOption: "Monday" }],
  };
  it("resolves the question a reply answers in the same send", async () => {
    const test = fixture();
    const result = shown(
      SendChatMessageResult.parse(
        await test.invoke(chatOperations.sendChatMessage.channel, answer),
      ),
    );
    expect(test.storeMethods.resolveChatDecision).toHaveBeenCalledWith({
      workspaceId: "workspace",
      threadId: "thread",
      messageId: "question",
      resolvedByMessageId: result.message.id,
      chosenOption: "Monday",
    });
    expect(result.resolved).toMatchObject([
      {
        messageId: "question",
        state: "resolved",
        chosenOption: "Monday",
      },
    ]);
    expect(result).not.toHaveProperty("resolveFailures");
  });
  it("resolves multiple questions in one send and reports partial failures per target", async () => {
    const test = fixture();
    test.storeMethods.listThreadDecisions.mockResolvedValue([
      {
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "q1",
        state: "open",
        atMs: 1,
        options: ["Monday", "Tuesday"],
      },
      {
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "q2",
        state: "open",
        atMs: 2,
        options: ["Home", "Office"],
      },
    ]);
    test.storeMethods.resolveChatDecision
      .mockResolvedValueOnce({
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "q1",
        state: "resolved",
        resolvedByMessageId: "message",
        chosenOption: "Monday",
        atMs: 3,
      })
      .mockRejectedValueOnce(new Error("Engine busy"));
    const result = shown(
      SendChatMessageResult.parse(
        await test.invoke(chatOperations.sendChatMessage.channel, {
          workspaceId: "workspace",
          threadId: "thread",
          body: "1. Monday\n2. Coffee shop",
          resolves: [{ messageId: "q1", chosenOption: "Monday" }, { messageId: "q2" }],
        }),
      ),
    );
    expect(test.storeMethods.sendMessage).toHaveBeenCalledOnce();
    expect(result.resolved).toMatchObject([
      { messageId: "q1", state: "resolved", chosenOption: "Monday" },
    ]);
    expect(result.resolveFailures).toEqual([{ messageId: "q2", failure: "Error: Engine busy" }]);
  });
  it("refuses a choice the poll lacks before the reply", async () => {
    const test = fixture();
    await expect(
      test.invoke(chatOperations.sendChatMessage.channel, {
        ...answer,
        resolves: [{ messageId: "question", chosenOption: "Friday" }],
      }),
    ).rejects.toThrow("Pick one of the poll's choices.");
    expect(test.storeMethods.sendMessage).not.toHaveBeenCalled();
    expect(test.storeMethods.resolveChatDecision).not.toHaveBeenCalled();
  });
  it("returns the landed reply and why its answer failed", async () => {
    const test = fixture();
    test.storeMethods.resolveChatDecision.mockRejectedValueOnce(
      new Error("Pick one of the poll's choices."),
    );
    const result = shown(
      SendChatMessageResult.parse(
        await test.invoke(chatOperations.sendChatMessage.channel, answer),
      ),
    );
    expect(result.message.body).toBe("Monday");
    expect(result).not.toHaveProperty("resolved");
    expect(result.resolveFailures).toEqual([
      { messageId: "question", failure: "Error: Pick one of the poll's choices." },
    ]);
  });
});

it("sends into a Group's chat lane and a DM through the shared send, each in its running conversation", async () => {
  const workspace = {
    workspaceId: "workspace",
    rootPath: await createTestScratch("dohc-ipc-send-"),
  };
  const engine = new ChatsLoopbackEngine();
  const client = {
    close() {},
    async sendRequest(
      request: import("@dohc/workspace-engine-client").Request,
    ): Promise<import("@dohc/workspace-engine-client").Response> {
      if (request.method === "workspace.open")
        return { id: request.id, result: { workspace: workspace.workspaceId } };
      if (request.method === "workspace.close") return { id: request.id, result: { closed: true } };
      return engine.sendRequest(request);
    },
  };
  const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
  const store = createDesktopLinkedChatStore(workspace, { sessions });
  try {
    const group = await store.createChannel({
      workspaceId: workspace.workspaceId,
      name: "Trip",
      kind: "channel",
      type: "both",
    });
    const dm = await store.createChannel({
      workspaceId: workspace.workspaceId,
      name: "Ada",
      kind: "dm",
    });
    const test = fixture("local", store);
    for (const channel of [group, dm]) {
      const send = async (body: string) =>
        shown(
          StartChannelThreadResult.parse(
            await test.invoke(chatOperations.startChannelThread.channel, {
              workspaceId: workspace.workspaceId,
              channelId: channel.id,
              lane: "chat",
              body,
            }),
          ),
        );
      const opened = await send("Who drives?");
      const joined = await send("I can.");
      expect(joined.thread.id).toBe(opened.thread.id);
      expect(joined.message.threadId).toBe(opened.thread.id);
      expect(
        (
          await store.listMessages({
            workspaceId: workspace.workspaceId,
            threadId: opened.thread.id,
          })
        ).map((message) => message.body),
      ).toEqual(["Who drives?", "I can."]);
    }
    const post = shown(
      StartChannelThreadResult.parse(
        await test.invoke(chatOperations.startChannelThread.channel, {
          workspaceId: workspace.workspaceId,
          channelId: group.id,
          body: "Plan the trip",
        }),
      ),
    );
    expect(
      (
        await store.listChannelThreads({
          workspaceId: workspace.workspaceId,
          channelId: group.id,
          lane: "posts",
        })
      ).map((entry) => entry.thread.id),
    ).toEqual([post.thread.id]);
  } finally {
    await sessions.closeWorkspace(workspace);
  }
});

it("reads both IPC polls back with their decisions from the live chat store", async () => {
  const workspace = {
    workspaceId: "workspace",
    rootPath: await createTestScratch("dohc-ipc-poll-"),
  };
  const engine = new ChatsLoopbackEngine();
  const client = {
    close() {},
    async sendRequest(
      request: import("@dohc/workspace-engine-client").Request,
    ): Promise<import("@dohc/workspace-engine-client").Response> {
      if (request.method === "workspace.open")
        return { id: request.id, result: { workspace: workspace.workspaceId } };
      if (request.method === "workspace.close") return { id: request.id, result: { closed: true } };
      return engine.sendRequest(request);
    },
  };
  const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
  const store = createDesktopLinkedChatStore(workspace, { sessions });
  try {
    const channel = await store.ensureGeneralChannel({ workspaceId: workspace.workspaceId });
    const test = fixture("local", store);
    const first = shown(
      StartChannelThreadResult.parse(
        await test.invoke(chatOperations.startChannelThread.channel, {
          workspaceId: workspace.workspaceId,
          channelId: channel.id,
          body: "Which day?",
          needsDecision: true,
          options: [" Monday ", "Tuesday"],
        }),
      ),
    );
    const second = shown(
      SendChatMessageResult.parse(
        await test.invoke(chatOperations.sendChatMessage.channel, {
          workspaceId: workspace.workspaceId,
          threadId: first.thread.id,
          body: "Which time?",
          options: ["Morning", "Afternoon"],
        }),
      ),
    );
    expect(first.decision).toMatchObject({
      messageId: first.message.id,
      state: "open",
      options: ["Monday", "Tuesday"],
    });
    expect(second.decision).toMatchObject({
      messageId: second.message.id,
      state: "open",
      options: ["Morning", "Afternoon"],
    });
    const messages = ListChatMessagesResult.parse(
      await test.invoke(chatOperations.listChatMessages.channel, {
        workspaceId: workspace.workspaceId,
        threadId: first.thread.id,
      }),
    );
    expect(messages.messages.map((message) => message.id)).toEqual([
      first.message.id,
      second.message.id,
    ]);
    const decisions = ListChatThreadDecisionsResult.parse(
      await test.invoke(chatOperations.listChatThreadDecisions.channel, {
        workspaceId: workspace.workspaceId,
        threadId: first.thread.id,
      }),
    );
    expect(decisions.decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          messageId: first.message.id,
          state: "open",
          options: ["Monday", "Tuesday"],
        }),
        expect.objectContaining({
          messageId: second.message.id,
          state: "open",
          options: ["Morning", "Afternoon"],
        }),
      ]),
    );
    expect(decisions.decisions).toHaveLength(2);
  } finally {
    await sessions.closeWorkspace(workspace);
  }
});

describe("marking a question answered with a reply that saved", () => {
  async function withPoll(
    run: (chats: {
      test: ReturnType<typeof fixture>;
      store: DesktopLinkedChatStore;
      channelId: string;
      threadId: string;
      questionId: string;
      replyId: string;
      resolve(input: { threadId?: string; resolvedByMessageId: string }): Promise<unknown>;
      reply(threadId: string, body: string): Promise<string>;
      messageIds(threadId: string): Promise<string[]>;
      decision(): Promise<unknown>;
    }) => Promise<void>,
  ) {
    const workspace = {
      workspaceId: "workspace",
      rootPath: await createTestScratch("dohc-ipc-answer-"),
    };
    const engine = new ChatsLoopbackEngine();
    const client = {
      close() {},
      async sendRequest(
        request: import("@dohc/workspace-engine-client").Request,
      ): Promise<import("@dohc/workspace-engine-client").Response> {
        if (request.method === "workspace.open")
          return { id: request.id, result: { workspace: workspace.workspaceId } };
        if (request.method === "workspace.close")
          return { id: request.id, result: { closed: true } };
        return engine.sendRequest(request);
      },
    };
    const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
    const store = createDesktopLinkedChatStore(workspace, { sessions });
    try {
      const { id: channelId } = await store.ensureGeneralChannel({
        workspaceId: workspace.workspaceId,
      });
      const test = fixture("local", store);
      const asked = shown(
        StartChannelThreadResult.parse(
          await test.invoke(chatOperations.startChannelThread.channel, {
            workspaceId: workspace.workspaceId,
            channelId,
            body: "Which day?",
            options: ["Monday", "Tuesday"],
          }),
        ),
      );
      const threadId = asked.thread.id;
      const reply = async (thread: string, body: string) =>
        shown(
          SendChatMessageResult.parse(
            await test.invoke(chatOperations.sendChatMessage.channel, {
              workspaceId: workspace.workspaceId,
              threadId: thread,
              body,
            }),
          ),
        ).message.id;
      const replyId = await reply(threadId, "Monday");
      await run({
        test,
        store,
        channelId,
        threadId,
        questionId: asked.message.id,
        replyId,
        reply,
        resolve: async (input) =>
          await test.invoke(chatOperations.resolveChatDecision.channel, {
            workspaceId: workspace.workspaceId,
            threadId: input.threadId ?? threadId,
            messageId: asked.message.id,
            resolvedByMessageId: input.resolvedByMessageId,
            chosenOption: "Monday",
          }),
        messageIds: async (thread) =>
          (await store.listMessages({ workspaceId: workspace.workspaceId, threadId: thread })).map(
            (message) => message.id,
          ),
        decision: async () =>
          (await store.listThreadDecisions(workspace.workspaceId, threadId)).find(
            (decision) => decision.messageId === asked.message.id,
          ),
      });
    } finally {
      await sessions.closeWorkspace(workspace);
    }
  }

  it("marks the question answered with the window's own reply and posts nothing", async () => {
    await withPoll(
      async ({ test, threadId, questionId, replyId, resolve, messageIds, decision }) => {
        test.activity.queueCloudSync.mockClear();
        const resolved = ResolveChatDecisionResult.parse(
          await resolve({ resolvedByMessageId: replyId }),
        );
        expect(resolved).toEqual({
          resolved: expect.objectContaining({
            threadId,
            messageId: questionId,
            state: "resolved",
            resolvedByMessageId: replyId,
            chosenOption: "Monday",
          }),
        });
        expect(await decision()).toMatchObject({ state: "resolved", resolvedByMessageId: replyId });
        expect(await messageIds(threadId)).toEqual([questionId, replyId]);
        expect(test.activity.queueCloudSync).toHaveBeenCalledWith("workspace");
      },
    );
  });

  it("refuses a reply in another thread", async () => {
    await withPoll(
      async ({ test, channelId, threadId, questionId, replyId, resolve, messageIds, decision }) => {
        const other = shown(
          StartChannelThreadResult.parse(
            await test.invoke(chatOperations.startChannelThread.channel, {
              workspaceId: "workspace",
              channelId,
              body: "Another plan",
            }),
          ),
        );
        await expect(resolve({ resolvedByMessageId: other.message.id })).rejects.toThrow(
          "Only your own reply in this thread can answer its question.",
        );
        await expect(
          resolve({ threadId: other.thread.id, resolvedByMessageId: other.message.id }),
        ).rejects.toThrow();
        expect(await decision()).toMatchObject({ state: "open" });
        expect(await messageIds(threadId)).toEqual([questionId, replyId]);
      },
    );
  });

  it("refuses a reply by another author", async () => {
    await withPoll(
      async ({ store, threadId, questionId, replyId, resolve, messageIds, decision }) => {
        const theirs = await store.sendMessage({
          workspaceId: "workspace",
          threadId,
          author: { kind: "human", displayName: "Ada" },
          authorUserId: "ada",
          authorActorKey: null,
          body: "Tuesday",
        });
        await expect(resolve({ resolvedByMessageId: theirs.id })).rejects.toThrow(
          "Only your own reply in this thread can answer its question.",
        );
        expect(await decision()).toMatchObject({ state: "open" });
        expect(await messageIds(threadId)).toEqual([questionId, replyId, theirs.id]);
      },
    );
  });

  it("keeps a new answer's reply when another reply answered first", async () => {
    await withPoll(
      async ({ test, threadId, questionId, replyId, resolve, messageIds, decision }) => {
        ResolveChatDecisionResult.parse(await resolve({ resolvedByMessageId: replyId }));
        const late = shown(
          SendChatMessageResult.parse(
            await test.invoke(chatOperations.sendChatMessage.channel, {
              workspaceId: "workspace",
              threadId,
              body: "Tuesday",
              resolves: [{ messageId: questionId, chosenOption: "Tuesday" }],
            }),
          ),
        );
        expect(late.resolved).toMatchObject([
          {
            state: "resolved",
            resolvedByMessageId: replyId,
            chosenOption: "Monday",
          },
        ]);
        expect(late).not.toHaveProperty("resolveFailures");
        expect(await decision()).toMatchObject({ state: "resolved", resolvedByMessageId: replyId });
        expect(await messageIds(threadId)).toEqual([questionId, replyId, late.message.id]);
      },
    );
  });

  it("refuses a question another reply already answered, which keeps that answer", async () => {
    await withPoll(
      async ({ threadId, questionId, replyId, reply, resolve, messageIds, decision }) => {
        ResolveChatDecisionResult.parse(await resolve({ resolvedByMessageId: replyId }));
        const later = await reply(threadId, "Monday, to be sure");
        await expect(resolve({ resolvedByMessageId: later })).rejects.toThrow(
          "Another reply already answered this question.",
        );
        expect(await decision()).toMatchObject({ state: "resolved", resolvedByMessageId: replyId });
        expect(await messageIds(threadId)).toEqual([questionId, replyId, later]);
      },
    );
  });

  it("is refused for a window that changed workspaces, as a send is", async () => {
    await withPoll(
      async ({ test, threadId, questionId, replyId, resolve, messageIds, decision }) => {
        test.endSession();
        await expect(resolve({ resolvedByMessageId: replyId })).rejects.toThrow(CHATS_STOPPED);
        await expect(
          test.invoke(chatOperations.sendChatMessage.channel, {
            workspaceId: "workspace",
            threadId,
            body: "Hi",
          }),
        ).rejects.toThrow(CHATS_STOPPED);
        expect(await decision()).toMatchObject({ state: "open" });
        expect(await messageIds(threadId)).toEqual([questionId, replyId]);
      },
    );
  });
});

it("refuses marking a question answered for another workspace before calling chat services", async () => {
  const h = fixture();
  await expect(
    h.invoke(chatOperations.resolveChatDecision.channel, {
      workspaceId: "other",
      threadId: "thread",
      messageId: "question",
      resolvedByMessageId: "message",
    }),
  ).rejects.toThrow(CHATS_STOPPED);
  const services = [
    h.requireEngineCapture,
    h.linkedChatStoreFor,
    h.openWorkspaceActivity,
    h.warmCredentialCache,
    h.resolveEngineFiles,
    h.readOwnedWorkspaceText,
    h.chatRelayIdentityFor,
    h.ensureGroupFolder,
    ...Object.values(h.storeMethods),
    ...Object.values(h.captureMethods),
    ...Object.values(h.desktopChatBookmarks),
  ];
  services.forEach((service) => expect(service).not.toHaveBeenCalled());
});

describe("registered chat channel and read-state boundaries", () => {
  it("refuses channel creation before writing or syncing a read-only workspace", async () => {
    const test = fixture();
    test.workspace.shareView = fixture("view").workspace.shareView;
    // Let capture resolve so this test reaches the separate workspace write gate.
    test.requireEngineCapture.mockResolvedValueOnce({
      workspace: test.workspace,
      capture: test.capture,
    });
    await expect(
      test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "Team",
      }),
    ).rejects.toThrow("Read-only workspace");
    expect(test.ensureGroupFolder).not.toHaveBeenCalled();
    expect(test.linkedChatStoreFor).not.toHaveBeenCalled();
    expect(test.storeMethods.createChannel).not.toHaveBeenCalled();
    expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
  });

  it("queues cloud sync only after channel creation finishes", async () => {
    const test = fixture();
    const entered = deferred();
    const written = deferred();
    const create = test.storeMethods.createChannel.getMockImplementation()!;
    test.storeMethods.createChannel.mockImplementationOnce(async (input) => {
      entered.resolve();
      await written.promise;
      return create(input);
    });
    const creating = test.invoke(chatOperations.createChatChannel.channel, {
      workspaceId: "workspace",
      name: "Team",
    });
    await entered.promise;
    expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
    written.resolve();
    await expect(creating).resolves.toMatchObject({ channel: { id: "channel" } });
    expect(test.activity.queueCloudSync).toHaveBeenCalledExactlyOnceWith("workspace");
  });

  it("does not queue cloud sync when channel creation fails", async () => {
    const test = fixture();
    test.storeMethods.createChannel.mockRejectedValueOnce(new Error("disk full"));
    await expect(
      test.invoke(chatOperations.createChatChannel.channel, {
        workspaceId: "workspace",
        name: "Team",
      }),
    ).rejects.toThrow("disk full");
    expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "untrusted sender",
      payload: { workspaceId: "workspace", threadId: "thread", upToSequence: 4 },
      untrusted: true,
      error: "Untrusted sender",
    },
    {
      name: "invalid payload",
      payload: { workspaceId: "workspace" },
      untrusted: false,
      error: /Invalid input/u,
    },
    {
      name: "missing workspace",
      payload: { workspaceId: "missing-workspace", threadId: "thread", upToSequence: 4 },
      untrusted: false,
      error: "This workspace is not open. Open it again.",
    },
  ])(
    "refuses reader-local state for $name before accessing chat scope",
    async ({ payload, untrusted, error }) => {
      const test = fixture("view");
      const result = untrusted
        ? test.invoke(chatOperations.markChatThreadRead.channel, payload, {
            sender: { trusted: false },
          })
        : test.invoke(chatOperations.markChatThreadRead.channel, payload);
      await expect(result).rejects.toThrow(error);
      expect(test.openWorkspaceActivity).not.toHaveBeenCalled();
      expect(test.requireEngineCapture).not.toHaveBeenCalled();
      expect(test.linkedChatStoreFor).not.toHaveBeenCalled();
      expect(test.storeMethods.markThreadRead).not.toHaveBeenCalled();
      expect(test.activity.queueCloudSync).not.toHaveBeenCalled();
    },
  );
});

it("tells a Group's composer which files its messages may link, by the shares its send checks", async () => {
  const h = fixture();
  h.storeMethods.listChannels.mockResolvedValue([
    {
      id: "channel",
      workspaceId: "workspace",
      name: "Trip",
      slug: "trip",
      kind: "channel",
      type: "posts",
      purpose: "",
      createdAtMs: 1,
      updatedAtMs: 1,
      threadCount: 0,
      unreadCount: 0,
    },
  ]);
  const list = () =>
    h.invoke(chatOperations.listChatChannels.channel, { workspaceId: "workspace" });
  await expect(list()).resolves.toMatchObject({
    channels: [{ id: "channel", fileLinks: { kind: "any" } }],
  });
  // Only a link shares the Group, so the relay's grant listing names nobody.
  h.workspace.shareRoster = {
    grants: [],
    links: [
      {
        grant: {
          granterUserId: "user-1",
          granterEmail: null,
          subjectName: null,
          sharerName: null,
          shareId: "share-trip",
          grantId: "grant-link",
          generation: 1,
          status: "active",
          recipientUserId: null,
          recipientEmail: null,
          selector: { kind: "group", channelWireId: "wire", paths: ["Trip"], versionId: null },
          access: "read-write",
          fileScope: "served",
        },
        ended: false,
        automationsGeneration: null,
      },
    ],
    formerGrants: [],
    endedGrants: [],
    version: 1,
    listedAtMs: 1,
  };
  await expect(list()).resolves.toMatchObject({
    channels: [{ id: "channel", fileLinks: { kind: "shared", shares: [["Trip"]] } }],
  });
});

it("IPC, CLI and MCP share Links, cursors, omissions and conversation admission", async () => {
  const h = fixture(),
    root = createTestScratchSync("chat-links-doors-");
  h.storeMethods.listChannels.mockResolvedValue([
    {
      id: "channel",
      workspaceId: "workspace",
      name: "Group",
      slug: "group",
      kind: "channel",
      type: "posts",
      purpose: "",
      createdAtMs: 1,
      updatedAtMs: 1,
      threadCount: 1,
      unreadCount: 0,
    },
  ]);
  h.storeMethods.linksPage.mockResolvedValue({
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
          authorDisplayName: "Sam",
          authorUserId: "secret",
          authorActorKey: "secret",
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
  const options: CliServerOptions = {
    chatWrites: h.chatWrites,
    localUserDisplayName: () => "Sam",
    localPersonId: () => "local",
    agentRunDepth: () => 0,
    dispatchedAgent: () => null,
    dispatchedRunId: () => null,
    dispatchedRunSecret: () => null,
    agentWriteRunId: () => null,
    anyAgentRun: () => false,
    agentRunWorkspace: () => undefined,
    connectedAgent: async () => null,
    stateDir: root,
    listWorkspaces: () => [{ workspaceId: "workspace", rootPath: root, readOnly: true }],
    reads: { chatLinks: (workspace, input) => h.chatLinks(workspace.workspaceId, input) },
    openWorkspace: async () => {
      throw Error("CLI Links must use the shared reader");
    },
  };
  const request = async (value: CliRequestWithoutToken, serverOptions = options) => {
    const token = "a".repeat(64);
    const response = JSON.parse(
      await handleCliRequestLine(JSON.stringify({ ...value, token }), token, serverOptions),
    );
    if (!response.ok) throw Error(response.error);
    return response.result;
  };
  const ipc = await h.invoke("desktop:chat-links", {
    workspaceId: "workspace",
    channelWireId: "wire",
  });
  const cliPage = await request({
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb: "chatLinks",
    args: { cwd: root, actor: "agent", channelWireId: "wire", cursor: "sealed" },
  });
  // Resolving a group needs a chat context; wire-ID reads must bypass it.
  const cli = await executeCli({
    argv: ["chat", "links", "Group", "--cursor", "sealed", "--json"],
    cwd: root,
    env: {},
    request: (value) =>
      request(value, {
        ...options,
        openWorkspace: async () =>
          ({
            workspaceId: "workspace",
            rootPath: root,
            readOnly: true,
            store: h.storeMethods,
          }) as unknown as CliWorkspaceContext,
      }),
  });
  expect(cli.exitCode).toBe(0);
  const { schemaVersion: _, ...groupPage } = JSON.parse(cli.stdout);
  expect(groupPage).toEqual(ipc);
  const mcp = await requestDeclaredTool(
    { root, home: root, shareAccess: "view", request: (value) => request(value) },
    "dohc_chat_links",
    { channelWireId: "wire", cursor: "sealed" },
  );
  expect(cliPage).toEqual(ipc);
  expect(mcp).toEqual(ipc);
  const calls = h.storeMethods.linksPage.mock.calls.map(([input]) => input);
  expect(calls).toHaveLength(4);
  for (const call of calls.slice(1))
    expect(call).toMatchObject({ cursor: "sealed", scope: calls[0]!.scope });
  expect(JSON.stringify(ipc)).not.toMatch(/secret|authorUserId|authorActorKey/);
  h.resolveEngineFiles.mockResolvedValue([{ status: "absent" }]);
  const denied = await h.invoke("desktop:chat-links", {
    workspaceId: "workspace",
    channelWireId: "wire",
  });
  expect(
    await requestDeclaredTool(
      { root, home: root, request: (value) => request(value) },
      "dohc_chat_links",
      { channelWireId: "wire" },
    ),
  ).toEqual(denied);
  h.storeMethods.listChannels.mockResolvedValue([]);
  expect(
    await h.invoke("desktop:chat-links", { workspaceId: "workspace", channelWireId: "wire" }),
  ).toBeNull();
  expect(
    await request({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "chatLinks",
      args: { cwd: root, actor: "agent", channelWireId: "wire" },
    }),
  ).toBeNull();
  await expect(
    h.invoke("desktop:chat-links", { workspaceId: "other", channelWireId: "wire" }),
  ).rejects.toThrow();
});

it.each([false, true])(
  "listChatUnread returns chat titles with a live run: %s",
  async (running) => {
    const liveThreadIdForWorkspace = vi.fn(() => "running-thread");
    const h = fixture("local", undefined, running ? liveThreadIdForWorkspace : undefined);
    h.storeMethods.findThreadChannelId.mockResolvedValue("agent-1");
    h.storeMethods.listChannels.mockResolvedValue([
      {
        id: "group-1",
        workspaceId: "workspace",
        name: "General",
        slug: "general",
        kind: "channel",
        type: "posts",
        purpose: "",
        createdAtMs: 1,
        updatedAtMs: 1,
        threadCount: 1,
        unreadCount: 2,
      },
      {
        id: "agent-1",
        workspaceId: "workspace",
        name: "Nova",
        slug: "agent-nova",
        kind: "agent",
        agentId: "nova",
        type: "chat",
        purpose: "",
        createdAtMs: 2,
        updatedAtMs: 2,
        threadCount: 1,
        unreadCount: 3,
      },
      {
        id: "legacy-dm",
        workspaceId: "workspace",
        name: "Alice",
        slug: "dm-alice",
        kind: "dm",
        type: "chat",
        purpose: "",
        createdAtMs: 3,
        updatedAtMs: 3,
        threadCount: 1,
        unreadCount: 7,
      },
    ]);

    await expect(
      h.invoke(chatOperations.listChatUnread.channel, { workspaceId: "workspace" }),
    ).resolves.toEqual({
      chats: [
        { channelId: "group-1", kind: "channel", title: "General", unreadCount: 2 },
        {
          channelId: "agent-1",
          kind: "agent",
          agentId: "nova",
          title: "Nova",
          unreadCount: 3,
          ...(running ? { activeRun: true } : {}),
        },
      ],
    });
    if (running) {
      expect(liveThreadIdForWorkspace).toHaveBeenCalledWith("workspace");
      expect(h.storeMethods.findThreadChannelId).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "workspace",
        threadId: "running-thread",
      });
    } else {
      expect(h.storeMethods.findThreadChannelId).not.toHaveBeenCalled();
    }
  },
);
