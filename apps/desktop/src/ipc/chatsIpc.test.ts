import { testAgent } from "../testing/agentSettings";
import { testRoomHome } from "../workspaces/testRoomHome";
import type { AgentModel } from "../agents/agentToolCatalog";
import type { RecentThreadWork } from "../agents/recentAgentWork";
import { createChatLinksReader } from "../workspaces/chatLinks";
import { chatOperations } from "./chatOperations";
import { createTestScratchSync } from "../workspaces/testTemp";
import { describe, expect, it, vi } from "vitest";
import type { ChatBookmark, ChatMessage, ChatThread } from "@dohc/workspace-contracts/engine";
import { createChatScopeCapability } from "./chatScope";
const neutralPresentation = { group: "neutral", hue: null, self: false };
import { createChatFileMentionsReader } from "../workspaces/chatFileMentions";
import { registerChatsIpcHandlers } from "./chatsIpc";
import { createChatWrites } from "../workspaces/chatWrites";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import type { DesktopLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";

type ScopeKind = "local" | "view" | "comment" | "edit" | "ended";
type Event = { sender: { trusted: boolean } };
type Operation = { workspace: RegistryEntry; assertCurrent(): void };

function fixture(
  kind: ScopeKind = "local",
  liveRunForWorkspace: () => { runId: string; threadId: string } | null = () => null,
) {
  const stateDirectory = createTestScratchSync("chats-ipc-settings-");
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath: "/workspace",
    kind: "personal",
    mode: "local-first",
  };
  if (kind !== "local")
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
  const ownerOnlyThreads = vi.fn(async () => new Set(["thread"]));
  const roomPostDelivery = vi.fn<
    (workspaceId: string, messageId: string) => "waiting" | "not-sent" | "withheld" | undefined
  >(() => undefined);
  const recentAgentWork = vi.fn((_workspaceId: string): RecentThreadWork[] => []);
  const forwardedThreadIds = vi.fn((_workspaceId: string): string[] => []);
  const waitingThreadIds = vi.fn((_workspaceId: string): string[] => []);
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
    listOpenQuestions: vi.fn<DesktopLinkedChatStore["listOpenQuestions"]>(
      async ({ workspaceId }) => ({
        questions: [
          {
            workspaceId,
            threadId: thread.id,
            messageId: "question",
            askedAtMs: 1,
            channelId: null,
            lane: "posts",
          },
        ],
        truncated: false,
      }),
    ),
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
  const store = new Proxy(storeMethods, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key);
      throw new Error(`Unexpected chat store method: ${String(key)}`);
    },
  }) as unknown as DesktopLinkedChatStore;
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
  const chatCredentials: CloudCredentials = {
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
  const sender = { trusted: true };
  const held = authorities.acquire(workspace.workspaceId);
  const session = {
    workspaceId: workspace.workspaceId,
    attachmentId: held.binding.attachmentId,
    generation: 1,
    isCurrent: () => true,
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
    roomDeliveryChanges: () => 0,
    readFileMentions: createChatFileMentionsReader({
      requireChatScope: chatScope.requireChatScope,
      syncWorkspaceSharedChannels,
      readWorkspace: () => workspace,
      principalGeneration: () => 0,
    }),
    stateDir: () => stateDirectory,
    warmCredentialCache,
    localUserId: () => "owner",
    localInstallationId: () => "local-owner",
    currentCredentials: () => null,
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
    liveRunForWorkspace,
    recentAgentWork,
    forwardedThreadIds,
    waitingThreadIds,
    subscribeChatWrites: () => () => undefined,
    ownerOnlyThreads,
  });
  async function invoke(channel: string, payload: unknown, event: Event = { sender }) {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Missing chat handler: ${channel}`);
    return await handler(event, payload);
  }
  return {
    invoke,
    ownerOnlyThreads,
    recentAgentWork,
    forwardedThreadIds,
    waitingThreadIds,
    roomPostDelivery,
    workspace,
    message,
    storeMethods,
    captureMethods,
    capture,
    ensureGroupFolder,
    requireEngineCapture,
    linkedChatStoreFor,
    activity,
    resolveEngineFiles,
    chatRelayIdentityFor,
    scanChatDispatch,
    projectChatBookmarks,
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

it("reads once which comments on a file only the owner reads, and doesn't know for a file without an id", async () => {
  const h = fixture();
  const ask = () =>
    h.invoke(chatOperations.listOwnerOnlyComments.channel, {
      workspaceId: "workspace",
      path: "notes/a.md",
    });
  expect(await ask()).toEqual({ threadIds: ["thread"] });
  expect(h.ownerOnlyThreads.mock.calls).toEqual([["workspace", "object"]]);
  h.captureMethods.fileObjectIdForPath.mockResolvedValue(null);
  expect(await ask()).toEqual({ threadIds: null });
  expect(h.ownerOnlyThreads).toHaveBeenCalledOnce();
});

describe("registered chat writes", () => {
  // Each handler must hand its write to chatWrites rather than the store: a
  // share scope reaching a store method would mean one bypassed it. Comment
  // and Edit comment on their files (chatWrites.test.ts).
  for (const kind of ["view", "ended"] as const) {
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

  it("returns a saved question when its decision cannot be read back", async () => {
    const test = fixture();
    test.storeMethods.listThreadDecisions.mockRejectedValueOnce(new Error("read unavailable"));
    await expect(
      test.invoke(chatOperations.sendChatMessage.channel, {
        workspaceId: "workspace",
        threadId: "thread",
        body: "Ready?",
        needsDecision: true,
      }),
    ).resolves.toHaveProperty("message");
    expect(test.storeMethods.sendMessage).toHaveBeenCalledOnce();
    expect(test.storeMethods.listThreadDecisions).toHaveBeenCalledOnce();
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

  it("answers with each comment's messages and the ✅ on its latest message", async () => {
    const test = fixture();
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
      canComment: true,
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
});

describe("a home's open questions", () => {
  const list = (test: ReturnType<typeof fixture>, payload: object = {}) =>
    test.invoke(chatOperations.listOpenQuestions.channel, { workspaceId: "workspace", ...payload });
  const remote = { serverUrl: "https://cloud.test", ownerUserId: "owner" };

  it.each([
    ["never synced", {}, null],
    ["syncs", { remote }, "owner"],
    ["paused its sync", { pausedRemote: remote }, "owner"],
  ])("reads a home that %s as the account it records", async (_name, entry, ownerUserId) => {
    const test = fixture();
    Object.assign(test.workspace, entry);
    expect(await list(test, { ownerUserId: "forged" })).toEqual({
      questions: [
        {
          workspaceId: "workspace",
          threadId: "thread",
          messageId: "question",
          askedAtMs: 1,
          channelId: null,
          lane: "posts",
        },
      ],
      truncated: false,
    });
    expect(test.storeMethods.listOpenQuestions).toHaveBeenCalledWith({
      workspaceId: "workspace",
      ownerUserId,
    });
  });

  it("passes on that the list was cut short", async () => {
    const test = fixture();
    test.storeMethods.listOpenQuestions.mockResolvedValue({ questions: [], truncated: true });
    expect(await list(test)).toEqual({ questions: [], truncated: true });
  });

  it.each(["view", "comment", "edit", "ended"] as const)(
    "refuses a received share at %s access before reading it",
    async (kind) => {
      const test = fixture(kind);
      await expect(list(test)).rejects.toThrow(
        "Open questions are listed only in your own workspaces.",
      );
      expect(test.storeMethods.listOpenQuestions).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "a joined workspace",
      { shareId: "share", recipientUserId: "owner", grantedSelector: { wholeWorkspace: true } },
    ],
    ["a share whose record is damaged", null],
  ])("refuses %s before reading it", async (_name, shareView) => {
    const test = fixture();
    Object.assign(test.workspace, { remote, shareView });
    await expect(list(test)).rejects.toThrow();
    expect(test.storeMethods.listOpenQuestions).not.toHaveBeenCalled();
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
  async function list(h: ReturnType<typeof fixture>) {
    const result = (await h.invoke(chatOperations.listChatChannels.channel, {
      workspaceId: "workspace",
      localOnly: true,
      omitFileThreads: true,
    })) as { channels: { id: string; wireId: string | null }[] };
    return Object.fromEntries(result.channels.map((channel) => [channel.id, channel.wireId]));
  }

  it("retries ensuring General after a failed attempt", async () => {
    const h = fixture();
    h.storeMethods.ensureGeneralChannel.mockRejectedValueOnce(new Error("engine busy"));
    await expect(list(h)).rejects.toThrow("engine busy");
    await list(h);
    await list(h);
    expect(h.storeMethods.ensureGeneralChannel).toHaveBeenCalledTimes(2);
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
    const h = fixture(kind, () => (live ? { runId: "now", threadId: live } : null));
    h.storeMethods.listChannels.mockResolvedValue([
      row("busy"),
      row("forwarded"),
      row("waiting"),
      row("still"),
    ]);
    h.storeMethods.findThreadChannelId.mockImplementation(async ({ threadId }) =>
      threadId === "file" ? null : threadId.split("/")[0]!,
    );
    h.recentAgentWork.mockReturnValue([
      { threadId: "busy/a", lastRun: run("new", 20) },
      { threadId: "busy/b", lastRun: run("old", 10), lastPost: { id: "m", atMs: 15 } },
      { threadId: "file", lastPost: { id: "n", atMs: 15 } },
    ]);
    h.forwardedThreadIds.mockReturnValue(["forwarded/a"]);
    h.waitingThreadIds.mockReturnValue(["waiting/a"]);
    const { chats } = (await h.invoke(chatOperations.listChatUnread.channel, {
      workspaceId: "workspace",
    })) as { chats: { channelId: string; agentWork?: unknown }[] };
    return Object.fromEntries(chats.map(({ channelId, agentWork }) => [channelId, agentWork]));
  }

  it("names the newest run and post of a Room's threads, and a forwarded message at work or waiting", async () => {
    expect(await read("local")).toEqual({
      busy: { forwarded: false, lastRun: run("new", 20), lastPost: { id: "m", atMs: 15 } },
      forwarded: { forwarded: true },
      waiting: { forwarded: false, waiting: true },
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
      waiting: undefined,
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
});
