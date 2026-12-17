import { testAgent } from "../testing/agentSettings";
import type { AgentModel } from "../agents/agentToolCatalog";
import { createChatLinksReader } from "../workspaces/chatLinks";
import { requestDeclaredTool } from "@dohc/mcp/tools";
import { executeCli } from "@dohc/cli";
import { CLI_PROTOCOL_VERSION, type CliRequestWithoutToken } from "@dohc/cli/protocol";
import {
  handleCliRequestLine,
  type CliServerOptions,
  type CliWorkspaceContext,
} from "../cli/cliServer";
import { CHATS_STOPPED, chatOperations } from "./chatOperations";
import { ChatsLoopbackEngine, ScriptedTransport } from "@dohc/workspace-engine-client/testing";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { createDesktopLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import { createTestScratch, createTestScratchSync } from "../workspaces/testTemp";
import { StartChannelThreadResult, SendChatMessageResult } from "./bridgeContract";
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
    getThread: vi.fn<DesktopLinkedChatStore["getThread"]>(async () => ({
      thread,
      channel: null,
      messageCount: 1,
    })),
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
  const rememberRunModel = vi.fn(
    async (
      _workspaceId: string,
      _messageId: string,
      _model: AgentModel,
      _agentId: string,
    ): Promise<void> => undefined,
  );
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
    readRoomAgents: async () => [
      { id: "nova", ...testAgent({ launch: { tool: "claude", executable: "/bin/claude" } }) },
    ],
    findWorkspace: () => ({
      ...workspace,
      shareRoster: {
        grants: [],
        links: [],
        formerGrants: [],
        endedGrants: [],
        version: 1,
        listedAtMs: 1,
      },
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
    rememberRunModel,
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
    rememberRunModel,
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

describe("chat message IPC identity", () => {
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

  it("only sends the selected agent to local routing, for both room entry points", async () => {
    const test = fixture();
    const channel = await test.storeMethods.createChannel({
      workspaceId: "workspace",
      name: "Shop",
      type: "chat",
      folderPath: "canvas-a001a995-86fb-43bc-acf1-9e58b6054c8e",
    });
    test.storeMethods.listChannels.mockResolvedValue([
      { ...channel, threadCount: 1, unreadCount: 0 },
    ]);
    const ask = {
      workspaceId: "workspace",
      body: "Hello",
      targetAgentId: "nova",
      agentModel: { tool: "claude", id: "opus" },
      messageId: "message-00000000-0000-4000-8000-000000000001",
    };
    await test.invoke(chatOperations.startChannelThread.channel, {
      ...ask,
      channelId: "channel",
      lane: "chat",
    });
    const first = test.storeMethods.startChannelThread.mock.calls[0]![0];
    expect(first.wakeAgentIds).toEqual(["nova"]);
    expect(first).not.toHaveProperty("targetAgentId");
    expect(first).not.toHaveProperty("agentModel");
    const existing = await test.storeMethods.getThread({
      workspaceId: "workspace",
      threadId: "thread",
    });
    test.storeMethods.getThread.mockResolvedValue({
      ...existing,
      channel,
      thread: { ...existing.thread, lane: "chat" },
    });
    await test.invoke(chatOperations.sendChatMessage.channel, {
      ...ask,
      threadId: "thread",
      messageId: "message-00000000-0000-4000-8000-000000000002",
    });
    expect(test.storeMethods.sendMessage.mock.calls[0]![0].wakeAgentIds).toEqual(["nova"]);
    expect(test.rememberRunModel.mock.calls.map((args) => args[3])).toEqual(["nova", "nova"]);
  });

  it("keeps a picked model on this computer, before the message, and out of the chat", async () => {
    const test = fixture();
    const messageId = "message-00000000-0000-4000-8000-000000000001";
    const send = () =>
      test.invoke(chatOperations.sendChatMessage.channel, {
        workspaceId: "workspace",
        threadId: "thread",
        messageId,
        body: "Hello",
        agentModel: { tool: "claude", id: "opus" },
      });
    await expect(send()).rejects.toThrow("agent chat");
    expect(test.storeMethods.sendMessage).not.toHaveBeenCalled();
    expect(test.rememberRunModel).not.toHaveBeenCalled();
    test.storeMethods.getChannelWireId.mockResolvedValue("channel_wire_agent_v1_nova");
    await send();
    expect(test.rememberRunModel.mock.calls).toEqual([
      ["workspace", messageId, { tool: "claude", id: "opus" }, "nova"],
    ]);
    const [remembered] = test.rememberRunModel.mock.invocationCallOrder;
    const [sent] = test.storeMethods.sendMessage.mock.invocationCallOrder;
    expect(remembered).toBeLessThan(sent!);
    expect(test.storeMethods.sendMessage.mock.calls[0]![0]).not.toHaveProperty("agentModel");
    await expect(
      test.invoke(chatOperations.sendChatMessage.channel, {
        workspaceId: "workspace",
        threadId: "thread",
        messageId: "message-00000000-0000-4000-8000-000000000002",
        body: "Hello",
        agentModel: { tool: "claude", id: "--dangerously-skip-permissions" },
      }),
    ).rejects.toThrow();
    expect(test.rememberRunModel).toHaveBeenCalledTimes(1);
  });
});

describe("registered chat reads and reader-local state", () => {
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
});

describe("registered channels and personal chat projections", () => {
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
    const client = new ScriptedTransport(engine, { openWorkspaces: true });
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
    agentRunSlot: () => null,
    anyAgentRun: () => false,
    agentRunWorkspace: () => undefined,
    agentRunBySecret: () => null,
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

it("skips listing file threads when listChatChannels sets omitFileThreads", async () => {
  const h = fixture();
  const res = (await h.invoke(chatOperations.listChatChannels.channel, {
    workspaceId: "workspace",
    localOnly: true,
    omitFileThreads: true,
  })) as { channels: unknown[]; fileThreads: unknown[] };
  expect(res.fileThreads).toEqual([]);
  expect(h.storeMethods.listChannels).toHaveBeenCalledTimes(1);
  expect(h.storeMethods.listThreads).not.toHaveBeenCalled();
  expect(h.resolveEngineFiles).not.toHaveBeenCalled();
});
