import { testAgent } from "../testing/agentSettings";
import { testRoomHome } from "../workspaces/testRoomHome";
import type { AgentModel } from "../agents/agentToolCatalog";
import type { RecentThreadWork } from "../agents/recentAgentWork";
import { createChatLinksReader } from "../workspaces/chatLinks";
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
import { registerChatsIpcHandlers } from "./chatsIpc";
import { createChatWrites } from "../workspaces/chatWrites";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import type { DesktopLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";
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
  liveRunForWorkspace?: () => { runId: string; threadId: string } | null,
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
      relayUrl: "https://relay.test",
      recipientUserId: "owner",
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
  const roomPostDelivery = vi.fn<
    (workspaceId: string, messageId: string) => "waiting" | "not-sent" | "withheld" | undefined
  >(() => undefined);
  const roomDeliveryChanges = vi.fn<(workspaceId: string) => number>(() => 0);
  const recentAgentWork = vi.fn((_workspaceId: string): RecentThreadWork[] => []);
  const forwardedThreadIds = vi.fn((_workspaceId: string): string[] => []);
  const storeMethods = {
    createThread: vi.fn<DesktopLinkedChatStore["createThread"]>(async () => thread),
    getThread: vi.fn<DesktopLinkedChatStore["getThread"]>(async () => ({
      thread,
      channel: null,
      messageCount: 1,
    })),
    getMessage: vi.fn<DesktopLinkedChatStore["getMessage"]>(async () => message),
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
  const chatWriteListeners = new Set<() => void>();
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
  const syncedHome = {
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
  };
  const chatWrites = createChatWrites({
    readRoomAgents: async () => [
      { id: "nova", ...testAgent({ launch: { tool: "claude", executable: "/bin/claude" } }) },
    ],
    findWorkspace: () => syncedHome,
    roomHome: () => testRoomHome(syncedHome),
    listRoomShares: async () => undefined,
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
    roomHome: () => testRoomHome(workspace),
    roomPostDelivery,
    roomDeliveryChanges,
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
    rememberRunModel,
    liveRunForWorkspace: liveRunForWorkspace ?? (() => null),
    recentAgentWork,
    forwardedThreadIds,
    subscribeChatWrites,
  });
  async function invoke(channel: string, payload: unknown, event: Event = { sender }) {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Missing chat handler: ${channel}`);
    return await handler(event, payload);
  }
  return {
    invoke,
    recentAgentWork,
    forwardedThreadIds,
    roomPostDelivery,
    roomDeliveryChanges,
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
    rememberRunModel,
    pushShareViewChat,
    subscribeChatWrites,
    signalChatWrite: () => {
      for (const listener of [...chatWriteListeners]) listener();
    },
    chatWriteListenerCount: () => chatWriteListeners.size,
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
});

describe("registered chat writes", () => {
  // Each handler must hand its write to chatWrites rather than the store: a
  // share scope reaching a store method would mean one bypassed it. Comment
  // and Edit comment on their files (chatWrites.test.ts).
  for (const kind of ["view", "ended", "damaged"] as const) {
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
});

describe("a file's comments in one read", () => {
  const tick = (messageId: string, authorId: string, emoji = "✅") => ({
    reactionId: `${messageId}-${authorId}-${emoji}`,
    workspaceId: "workspace",
    threadId: "thread",
    messageId,
    emoji,
    author: { authorId, kind: "human" as const, displayName: authorId },
    state: "added" as const,
    atMs: 1,
  });

  for (const kind of ["local", "view"] as const)
    it(`answers ${kind === "local" ? "in a home" : "in a share at View"} with each comment's messages and the ✅ on its latest message`, async () => {
      const test = fixture(kind);
      const first = { ...test.message, id: "first", body: "Too early?" };
      test.storeMethods.listMessages.mockResolvedValue([first, test.message]);
      test.storeMethods.listReactions.mockResolvedValue([
        // A ✅ before the latest reply no longer counts, and a 👍 resolves nothing.
        tick("first", "kai"),
        tick("message", "kai", "👍"),
        // This computer's own ✅ before sign-in reads as the account's.
        tick("message", "local-owner"),
      ]);

      const read = await test.invoke(chatOperations.listFileComments.channel, {
        workspaceId: "workspace",
        path: "notes/a.md",
      });

      expect(read).toMatchObject({
        fileObjectId: "object",
        // View reads them and writes none.
        canComment: kind === "local",
        comments: [
          {
            thread: { id: "thread", title: "Notes" },
            messages: [
              { id: "first", body: "Too early?" },
              { id: "message", body: "A reply" },
            ],
            resolvedMarks: [{ messageId: "message", emoji: "✅", authorId: "verified-owner" }],
            viewerAuthorId: "verified-owner",
          },
        ],
      });
      expect(test.storeMethods.listThreadsForFile).toHaveBeenCalledWith({
        workspaceId: "workspace",
        objectId: "object",
      });
    });

  it("answers a file without a stable id with no comments", async () => {
    const test = fixture();
    test.captureMethods.fileObjectIdForPath.mockResolvedValue(null);

    await expect(
      test.invoke(chatOperations.listFileComments.channel, {
        workspaceId: "workspace",
        path: "notes/a.md",
      }),
    ).resolves.toEqual({ fileObjectId: null, canComment: false, comments: [] });
    expect(test.storeMethods.listThreadsForFile).not.toHaveBeenCalled();
  });
});

describe("registered channels and personal chat projections", () => {
  it("refuses a new Group thread in a path share before writing", async () => {
    const test = fixture("edit");
    await expect(
      test.invoke(chatOperations.startChannelThread.channel, {
        workspaceId: "workspace",
        channelId: "channel",
        body: "First",
      }),
    ).rejects.toThrow("In a shared view you can comment on its files only.");
    for (const method of Object.values(test.storeMethods)) expect(method).not.toHaveBeenCalled();
  });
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
});

describe("listChatChannels repeat cost", () => {
  const group = (id: string) => ({
    id,
    workspaceId: "workspace",
    name: id,
    slug: id,
    kind: "channel" as const,
    type: "posts" as const,
    purpose: "",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadCount: 0,
    unreadCount: 0,
  });
  async function list(h: ReturnType<typeof fixture>) {
    const result = (await h.invoke(chatOperations.listChatChannels.channel, {
      workspaceId: "workspace",
      localOnly: true,
      omitFileThreads: true,
    })) as { channels: { id: string; wireId: string | null }[] };
    return Object.fromEntries(result.channels.map((channel) => [channel.id, channel.wireId]));
  }
  function wiredGroups(h: ReturnType<typeof fixture>, wires: Map<string, string | null>) {
    h.storeMethods.listChannels.mockResolvedValue([...wires.keys()].map(group));
    h.storeMethods.getChannelWireId.mockImplementation(
      async ({ channelId }) => wires.get(channelId) ?? null,
    );
  }

  it("ensures General once per capture session and again after a reopen", async () => {
    const h = fixture();
    await list(h);
    await list(h);
    expect(h.storeMethods.ensureGeneralChannel).toHaveBeenCalledTimes(1);
    // Reopening the workspace gives it a new capture.
    const reopened = { ...h.captureMethods } as unknown as WorkspaceEngineCapture;
    h.requireEngineCapture.mockImplementation(async () => ({
      workspace: h.workspace,
      capture: reopened,
    }));
    await list(h);
    await list(h);
    expect(h.storeMethods.ensureGeneralChannel).toHaveBeenCalledTimes(2);
  });

  it("shares one General run between listings at the same time", async () => {
    const h = fixture();
    let finish: () => void = () => {};
    h.storeMethods.ensureGeneralChannel.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ id: "general" } as never);
        }),
    );
    const listings = Promise.all([list(h), list(h), list(h)]);
    await vi.waitFor(() => expect(h.storeMethods.ensureGeneralChannel).toHaveBeenCalledTimes(1));
    // None of them reads channels before General exists.
    expect(h.storeMethods.listChannels).not.toHaveBeenCalled();
    finish();
    await listings;
    expect(h.storeMethods.ensureGeneralChannel).toHaveBeenCalledTimes(1);
    expect(h.storeMethods.listChannels).toHaveBeenCalledTimes(3);
  });

  it("ensures General again after a chat write or pull, and not before", async () => {
    const h = fixture();
    await list(h);
    await list(h);
    expect(h.storeMethods.ensureGeneralChannel).toHaveBeenCalledTimes(1);
    // A pull can bring an imported General that needs the well-known wire id.
    h.signalChatWrite();
    await list(h);
    await list(h);
    expect(h.storeMethods.ensureGeneralChannel).toHaveBeenCalledTimes(2);
  });

  it("keeps one chat write subscription per workspace across reopens", async () => {
    const h = fixture();
    await list(h);
    await list(h);
    expect(h.subscribeChatWrites).toHaveBeenCalledTimes(1);
    const reopened = { ...h.captureMethods } as unknown as WorkspaceEngineCapture;
    h.requireEngineCapture.mockImplementation(async () => ({
      workspace: h.workspace,
      capture: reopened,
    }));
    await list(h);
    expect(h.subscribeChatWrites).toHaveBeenCalledTimes(2);
    // The first capture's subscription went with it.
    expect(h.chatWriteListenerCount()).toBe(1);
  });

  it("retries ensuring General after a failed attempt", async () => {
    const h = fixture();
    h.storeMethods.ensureGeneralChannel.mockRejectedValueOnce(new Error("engine busy"));
    await expect(list(h)).rejects.toThrow("engine busy");
    await list(h);
    await list(h);
    expect(h.storeMethods.ensureGeneralChannel).toHaveBeenCalledTimes(2);
  });

  it("reads each channel's wire id once, rereads unshared ones, and rereads all after a chat write", async () => {
    const h = fixture();
    const wires = new Map<string, string | null>([
      ["general", "channel_wire_general"],
      ["design", "design"],
      ["drafts", null],
    ]);
    wiredGroups(h, wires);
    expect(await list(h)).toEqual({
      general: "channel_wire_general",
      design: "design",
      drafts: null,
    });
    expect(h.storeMethods.getChannelWireId).toHaveBeenCalledTimes(3);

    // A repeat listing asks only about the channel that had no wire id.
    h.storeMethods.getChannelWireId.mockClear();
    wires.set("drafts", "drafts");
    expect(await list(h)).toEqual({
      general: "channel_wire_general",
      design: "design",
      drafts: "drafts",
    });
    expect(h.storeMethods.getChannelWireId.mock.calls.map(([input]) => input.channelId)).toEqual([
      "drafts",
    ]);
    h.storeMethods.getChannelWireId.mockClear();
    await list(h);
    expect(h.storeMethods.getChannelWireId).not.toHaveBeenCalled();

    // A chat write or pull can map another wire id onto a channel.
    wires.set("general", "channel_wire_agent_v1");
    h.signalChatWrite();
    expect((await list(h)).general).toBe("channel_wire_agent_v1");
    expect(h.storeMethods.getChannelWireId).toHaveBeenCalledTimes(3);
  });

  it("keeps no wire id read while a chat write landed", async () => {
    const h = fixture();
    const wires = new Map<string, string | null>([["design", "design-old"]]);
    wiredGroups(h, wires);
    h.storeMethods.getChannelWireId.mockImplementationOnce(async () => {
      // The pull lands between the read and the listing's answer.
      wires.set("design", "design-new");
      h.signalChatWrite();
      return "design-old";
    });
    expect((await list(h)).design).toBe("design-old");
    expect((await list(h)).design).toBe("design-new");
  });

  it("starts a reopened workspace with no cached wire ids", async () => {
    const h = fixture();
    const wires = new Map<string, string | null>([["design", "design"]]);
    wiredGroups(h, wires);
    await list(h);
    h.storeMethods.getChannelWireId.mockClear();
    const reopened = { ...h.captureMethods } as unknown as WorkspaceEngineCapture;
    h.requireEngineCapture.mockImplementation(async () => ({
      workspace: h.workspace,
      capture: reopened,
    }));
    await list(h);
    expect(h.storeMethods.getChannelWireId).toHaveBeenCalledTimes(1);
  });

  it("uses the wire ids the engine lists and reads only channels listed without one", async () => {
    const h = fixture();
    h.storeMethods.listChannels.mockResolvedValue([
      { ...group("general"), wireId: "channel_wire_general_v1" },
      { ...group("drafts"), wireId: null },
    ]);
    expect(await list(h)).toEqual({ general: "channel_wire_general_v1", drafts: null });
    expect(h.storeMethods.getChannelWireId).not.toHaveBeenCalled();

    // A store that omits the field still gets its answer from getChannelWireId.
    h.storeMethods.listChannels.mockResolvedValue([
      { ...group("general"), wireId: "channel_wire_general_v1" },
      group("design"),
    ]);
    h.storeMethods.getChannelWireId.mockImplementation(async () => "design-wire");
    expect(await list(h)).toEqual({ general: "channel_wire_general_v1", design: "design-wire" });
    expect(h.storeMethods.getChannelWireId.mock.calls.map(([input]) => input.channelId)).toEqual([
      "design",
    ]);
  });
});

describe("listChatChannels Room sharing", () => {
  const FOLDER = "canvas-311cc01e-efad-4dd1-8f21-78ed4ec9492f";
  const room = {
    id: "room",
    workspaceId: "workspace",
    name: "Shop",
    slug: "shop",
    kind: "channel" as const,
    type: "chat" as const,
    folderPath: FOLDER,
    purpose: "",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadCount: 0,
    unreadCount: 0,
    wireId: "channel_wire_shop",
  };
  const pathGrant = (paths: string[]) => ({
    granterUserId: "owner",
    granterEmail: null,
    subjectName: null,
    sharerName: null,
    shareId: "share",
    grantId: "grant",
    generation: 1,
    status: "active",
    recipientUserId: "friend",
    recipientEmail: null,
    selector: { paths, versionId: null },
    access: "edit",
  });
  const roomShared = async (h: ReturnType<typeof fixture>) => {
    const result = (await h.invoke(chatOperations.listChatChannels.channel, {
      workspaceId: "workspace",
      localOnly: true,
      omitFileThreads: true,
    })) as { channels: { id: string; roomShared?: boolean }[] };
    return result.channels.find((channel) => channel.id === "room")?.roomShared;
  };

  it("marks a Room shared while any share reaches its canvas, and not once none does", async () => {
    const h = fixture();
    h.storeMethods.listChannels.mockResolvedValue([room]);
    const listed = (grants: unknown[]) =>
      Object.assign(h.workspace, {
        shareRoster: {
          grants,
          links: [],
          formerGrants: [],
          endedGrants: [],
          version: 1,
          listedAtMs: 1,
        },
      });
    listed([pathGrant([FOLDER])]);
    expect(await roomShared(h)).toBe(true);
    listed([pathGrant(["canvas-other"])]);
    expect(await roomShared(h)).toBeUndefined();
    // A synced home that hasn't listed its shares can't tell, so its Room reads as shared.
    delete (h.workspace as { shareRoster?: unknown }).shareRoster;
    h.workspace.remote = { ownerUserId: "owner", serverUrl: "https://relay.test" };
    expect(await roomShared(h)).toBe(true);
  });
});

describe("what agents did in each Room", () => {
  const row = (id: string) => ({
    id,
    workspaceId: "workspace",
    name: id,
    slug: id,
    kind: "channel" as const,
    type: "both" as const,
    purpose: "",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadCount: 1,
    unreadCount: 0,
  });
  const run = (id: string, endedAtMs: number) => ({ id, finished: true, endedAtMs });
  async function read(kind: ScopeKind, live?: string) {
    const h = fixture(kind, undefined, () => (live ? { runId: "now", threadId: live } : null));
    h.storeMethods.listChannels.mockResolvedValue([row("busy"), row("forwarded"), row("still")]);
    h.storeMethods.findThreadChannelId.mockImplementation(async ({ threadId }) =>
      threadId === "file" ? null : threadId.split("/")[0]!,
    );
    h.recentAgentWork.mockReturnValue([
      { threadId: "busy/a", lastRun: run("new", 20) },
      { threadId: "busy/b", lastRun: run("old", 10), lastPost: { id: "m", atMs: 15 } },
      { threadId: "file", lastPost: { id: "n", atMs: 15 } },
    ]);
    h.forwardedThreadIds.mockReturnValue(["forwarded/a"]);
    const { chats } = (await h.invoke(chatOperations.listChatUnread.channel, {
      workspaceId: "workspace",
    })) as { chats: { channelId: string; agentWork?: unknown }[] };
    return Object.fromEntries(chats.map(({ channelId, agentWork }) => [channelId, agentWork]));
  }

  it("names the newest run and post of a Room's threads, and a forwarded message at work", async () => {
    expect(await read("local")).toEqual({
      busy: { forwarded: false, lastRun: run("new", 20), lastPost: { id: "m", atMs: 15 } },
      forwarded: { forwarded: true },
      still: undefined,
    });
  });

  it("names the run at work, beside what is recent there", async () => {
    const { busy, still } = await read("local", "busy/a");
    expect(busy).toMatchObject({ runId: "now", lastRun: { id: "new" }, lastPost: { id: "m" } });
    expect(still).toBeUndefined();
    expect((await read("local", "still/a")).still).toEqual({ runId: "now", forwarded: false });
  });

  it("says nothing of it in a received share", async () => {
    expect(await read("view", "busy/a")).toEqual({
      busy: undefined,
      forwarded: undefined,
      still: undefined,
    });
  });
});

describe("a received canvas's Room as this person reads it", () => {
  const mine = (id: string) => ({
    id,
    workspaceId: "workspace",
    threadId: "thread",
    author: { kind: "human" as const, displayName: "Ben", userId: "owner" },
    authorUserId: "owner",
    body: `Post ${id}`,
    createdAtMs: 3,
    attachments: [],
  });

  it("shows each of this person's own posts as waiting or not sent until it's sent", async () => {
    const h = fixture("comment");
    h.storeMethods.listMessages.mockResolvedValue([
      mine("waits"),
      mine("failed"),
      mine("sent"),
      { ...mine("theirs"), authorUserId: "someone", author: { kind: "human", displayName: "Kai" } },
    ]);
    const held = new Map([
      ["waits", "waiting"],
      ["failed", "not-sent"],
      ["theirs", "waiting"],
    ] as const);
    h.roomPostDelivery.mockImplementation((_workspaceId, id) => held.get(id as never));
    const { messages } = (await h.invoke(chatOperations.listChatMessages.channel, {
      workspaceId: "workspace",
      threadId: "thread",
    })) as { messages: { id: string; delivery?: string }[] };
    expect(messages.map(({ id, delivery }) => [id, delivery])).toEqual([
      ["waits", "waiting"],
      ["failed", "not-sent"],
      ["sent", undefined],
      // Someone else's post is theirs to send.
      ["theirs", undefined],
    ]);
    expect(h.roomPostDelivery).toHaveBeenCalledWith("workspace", "waits");
  });

  it("moves a thread's revision when one of this person's posts is sent, so the window reads it again", async () => {
    const h = fixture("view");
    const revision = async () =>
      (
        (await h.invoke(chatOperations.getChatThreadRevision.channel, {
          workspaceId: "workspace",
          threadId: "thread",
        })) as { revision: number }
      ).revision;
    const before = await revision();
    // Where a post stands moved, though no message in the store changed.
    h.roomDeliveryChanges.mockReturnValue(1);
    expect(await revision()).not.toBe(before);
    expect(h.roomDeliveryChanges).toHaveBeenCalledWith("workspace");
  });

  it("names the owner's reaction the way it names their post when they have no profile name", async () => {
    const h = fixture("view");
    Object.assign(h.workspace.shareView!, { granterUserId: "granter", sharerName: "Ana" });
    h.storeMethods.listReactions.mockResolvedValue([
      {
        reactionId: "r1",
        threadId: "thread",
        messageId: "message",
        emoji: "👍",
        author: { authorId: "granter", kind: "human", displayName: "You" },
        state: "added",
        atMs: 1,
      },
      {
        reactionId: "r2",
        threadId: "thread",
        messageId: "message",
        emoji: "🎉",
        author: { authorId: "kai", kind: "human", displayName: "Kai" },
        state: "added",
        atMs: 2,
      },
    ]);
    const { reactions } = (await h.invoke(chatOperations.listChatReactions.channel, {
      workspaceId: "workspace",
      threadId: "thread",
    })) as { reactions: { authorDisplayName: string }[] };
    expect(reactions.map(({ authorDisplayName }) => authorDisplayName)).toEqual(["Ana", "Kai"]);
  });
});
