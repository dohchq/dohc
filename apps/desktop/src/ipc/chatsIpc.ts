import type { AgentModel } from "../agents/agentToolCatalog";
import { othersAuthorName } from "../workspaces/shareAuthorName";
import type { createChatLinksReader } from "../workspaces/chatLinks";
import { createJoinedGroup, type JoinedGroupInput } from "../workspaces/joinedGroupCreate";
import { agentColorsForPresentation } from "../settings/userSettingsStore";
import { CHATS_STOPPED, chatOperations } from "./chatOperations";
import { isReceivedObject } from "@dohc/workspace-contracts/workspace-ref";
import { workspaceFileRefs } from "../workspaces/workspaceFileReferenceScopes";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";
import { recordedShareSelector } from "../workspaces/shareViewRecords";
import {
  createActorPresentationRequest,
  ownActorPresentation,
} from "../workspaces/actorPresentation";
import type {
  ActorPresentation,
  ChatDecisionRecord,
  ChatReactionRecord,
  ChatThreadWorkRecord,
} from "./bridgeContract";
import type { RoomPostDelivery } from "../workspaces/linkedRoomPosts";
import { type EngineFileResolver } from "../workspaces/resolveEngineFiles";
import { createGroup } from "../workspaces/groupCreate";
import {
  CreateFileChatResult,
  ListChatMessagesResult,
  GetChatThreadRevisionResult,
  SendChatMessageResult,
  ResolveChatDecisionResult,
  ListChatThreadDecisionsResult,
  ListChatThreadAttachmentsResult,
  ListChatChannelsResult,
  ListChatUnreadResult,
  ListChatFollowsResult,
  SetChatFollowResult,
  ListPersonalChatFeedResult,
  CreateChatChannelResult,
  ListChannelThreadsResult,
  StartChannelThreadResult,
  MarkChatThreadReadResult,
  ListChatReactionsResult,
  ListFileChatsResponse,
  ListFileCommentsResponse,
  SetChatReactionResult,
  ChatThreadRecord,
  ChatMessageRecord,
  ListChatBookmarksResult,
  SaveChatBookmarkResult,
  ArchiveChatBookmarkResult,
} from "./bridgeContract";
import { chatFileLinkScope } from "../workspaces/chatFileLinkScope";
import { roomChannel, roomOf, roomSharing, type RoomWorkspace } from "../workspaces/room";
import { registerOperations, type OperationHandlers } from "./operationTable";
import { ipcWireError } from "./errorWords";
import { fileChatsReadForIpc } from "./fileChatsIpc";
import type { RegistryEntry } from "../workspaces/registryStore";
import {
  accountReadReplicationOwner,
  resolveWorkspaceRelayAuthorId,
  type ChatRelayIdentityTarget,
  type ResolvedChatRelayIdentity,
} from "../workspaces/chatRelayIdentity";
import type {
  ChatSavedNotice,
  ChatWrites,
  CommentAdmission,
  PersonWriter,
} from "../workspaces/chatWrites";
import {
  answerDecisions,
  answerWithReply,
  postToGroup,
  reactToMessage,
  replyInThread,
  sendToStream,
} from "@dohc/workspace-operations/chat-writes";
import { readFileComments } from "@dohc/workspace-operations/chats";
import { chatViewerAuthorId, reactionsForViewer } from "../mainChatIpcHandlers";
import type {
  ChannelThreadSummary,
  ChatThreadWork,
  ChatChannelSummary,
  ChatMessage,
  ChatBookmark,
  ChatReaction,
  ChatThread,
} from "@dohc/workspace-contracts/engine";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";
import type { EngineWorkspace } from "@dohc/workspace-engine-client/daemon";
import type { DesktopLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import { createChatFileMentionsReader } from "../workspaces/chatFileMentions";
import { chatBookmarkDestination, isMissingChatError } from "../workspaces/desktopChatBookmarks";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import type { ChatScope, createChatScopeCapability } from "./chatScope";

// The renderer always writes as the local person, never as an agent.
const RENDERER: PersonWriter = { via: "renderer" };

function chatWritePlace(scope: ChatScope) {
  return { workspaceId: scope.workspace.workspaceId, store: scope.store };
}

function chatAttachmentForIpc(attachment: ChatMessage["attachments"][number]) {
  return {
    attachmentId: attachment.attachmentId,
    threadId: attachment.threadId,
    messageId: attachment.messageId,
    targetKind: attachment.targetKind,
    ...(attachment.objectId ? { objectId: attachment.objectId } : {}),
    ...(attachment.pathHint ? { pathHint: attachment.pathHint } : {}),
    ...(attachment.headingText ? { headingText: attachment.headingText } : {}),
    ...(attachment.headingAnchor ? { headingAnchor: attachment.headingAnchor } : {}),
    ...(attachment.headingOccurrence !== undefined
      ? { headingOccurrence: attachment.headingOccurrence }
      : {}),
    createdAtMs: attachment.createdAtMs,
  };
}

/** Where the automation with this id keeps its Collection now, or null when this computer has none. */
export type AutomationCollectionOf = (automationId: string) => string | null;

function automationForIpc(
  automation: NonNullable<ChatMessage["automation"]>,
  collectionOf: AutomationCollectionOf,
) {
  return {
    automationId: automation.automationId,
    collectionPath: collectionOf(automation.automationId),
  };
}

function linkAgentForIpc(author: ChatMessage["author"]): { linkAgent?: true } {
  return author.kind === "link" && author.agentConnectionId ? { linkAgent: true } : {};
}

// A canvas Room that anyone else may read, by any share that reaches it.
function sharedRoom(
  workspace: RoomWorkspace | null,
  channel: Parameters<typeof roomChannel>[0]["channel"],
  wireId: string | null,
): boolean {
  const room = roomOf(roomChannel({ thread: { lane: "chat" }, channel }), wireId);
  return room !== null && roomSharing(workspace, room) !== "private";
}

export function chatThreadWorkForIpc(work: ChatThreadWork): ChatThreadWorkRecord {
  return {
    status: work.status,
    ...(work.url === undefined ? {} : { url: work.url }),
    messageId: work.messageId,
    authorDisplayName: work.author.displayName,
    ...(work.authorOwnerDisplayName ? { authorOwnerDisplayName: work.authorOwnerDisplayName } : {}),
    reportedAtMs: work.reportedAtMs,
  };
}

export function chatMessageForIpc(
  message: ChatMessage,
  collectionOf: AutomationCollectionOf,
  presentation: ActorPresentation,
): ChatMessageRecord {
  return {
    presentation,
    id: message.id,
    threadId: message.threadId,
    authorKind: message.author.kind,
    ...linkAgentForIpc(message.author),
    authorDisplayName: message.author.displayName,
    ...(message.authorOwnerDisplayName
      ? { authorOwnerDisplayName: message.authorOwnerDisplayName }
      : {}),
    ...(message.authorUserId ? { authorUserId: message.authorUserId } : {}),
    ...(message.authorReported ? { authorReported: message.authorReported } : {}),
    ...(message.work ? { work: message.work } : {}),
    ...(message.authorAgentId ? { authorAgentId: message.authorAgentId } : {}),
    ...(message.parentMessageId ? { parentMessageId: message.parentMessageId } : {}),
    ...(message.origin ? { origin: message.origin } : {}),
    body: message.body,
    createdAtMs: message.createdAtMs,
    ...(message.automation
      ? { automation: automationForIpc(message.automation, collectionOf) }
      : {}),
    attachments: message.attachments.map(chatAttachmentForIpc),
    ...(message.deletedAtMs === undefined ? {} : { deletedAtMs: message.deletedAtMs }),
  };
}

type StoreDecision = Awaited<ReturnType<DesktopLinkedChatStore["listThreadDecisions"]>>[number];

function chatDecisionForIpc(decision: StoreDecision): ChatDecisionRecord {
  return {
    threadId: decision.threadId,
    messageId: decision.messageId,
    state: decision.state,
    ...(decision.resolvedByMessageId ? { resolvedByMessageId: decision.resolvedByMessageId } : {}),
    ...(decision.options && decision.options.length > 0 ? { options: [...decision.options] } : {}),
    ...(decision.optionDetails && decision.optionDetails.length > 0
      ? { optionDetails: [...decision.optionDetails] }
      : {}),
    ...(decision.chosenOption ? { chosenOption: decision.chosenOption } : {}),
    atMs: decision.atMs,
  };
}

// The question or poll a write asked, read back from the engine, which
// normalizes its choices, so the renderer adds it with the message. A failed
// read leaves it out instead of failing a send that already landed; the
// thread's next refresh shows it.
async function askedDecision(
  store: Pick<DesktopLinkedChatStore, "listThreadDecisions">,
  workspaceId: string,
  asked: { needsDecision?: boolean; options?: string[] },
  message: ChatMessage,
): Promise<{ decision?: ChatDecisionRecord }> {
  if (!asked.needsDecision && (asked.options?.length ?? 0) === 0) return {};
  const decision = (await store.listThreadDecisions(workspaceId, message.threadId)).find(
    (entry) => entry.messageId === message.id,
  );
  return decision ? { decision: chatDecisionForIpc(decision) } : {};
}

export function registerChatsIpcHandlers<
  Sender,
  Event extends { sender: Sender },
  Operation extends { workspace: RegistryEntry; assertCurrent(): void },
>(dependencies: {
  registerHandler(channel: string, handler: (event: Event, payload: unknown) => unknown): void;
  assertTrustedSender(event: Event): void;
  chatScope: ReturnType<typeof createChatScopeCapability>;
  requireEngineCapture(
    workspace: string | RegistryEntry,
    feature: "Chats",
  ): Promise<{ workspace: RegistryEntry; capture: WorkspaceEngineCapture }>;
  linkedChatStoreFor(workspace: RegistryEntry): DesktopLinkedChatStore;
  chatWrites: ChatWrites;
  assertWritableWorkspace(workspace: RegistryEntry): void;
  stateDir(): string;
  warmCredentialCache(): Promise<void>;
  localUserId(): string;
  localInstallationId(): string;
  readWorkspace(workspaceId: string): RegistryEntry | null;
  // A home as its Rooms are checked, with what this computer knows of its shares now.
  roomHome(workspaceId: string): RoomWorkspace | null;
  // Where this person's own post in a received canvas's Room stands, until it's sent.
  roomPostDelivery?(workspaceId: string, messageId: string): RoomPostDelivery | undefined;
  // How many times where those posts stand has changed, which no thread revision counts.
  roomDeliveryChanges?(workspaceId: string): number;
  currentCredentials(): CloudCredentials | null;
  currentCredentialGeneration(): number;
  chatRelayIdentityFor(
    workspaceId: string,
    target: ChatRelayIdentityTarget,
    store: DesktopLinkedChatStore,
  ): Promise<ResolvedChatRelayIdentity>;
  syncWorkspaceSharedChannels(workspaceId: string): Promise<number>;
  syncSharedChannelsForChatTarget(
    workspaceId: string,
    target: ChatRelayIdentityTarget,
  ): Promise<unknown>;
  syncRendererWorkspaceSharedChannels(operation: Operation): Promise<number>;
  withRendererWorkspaceOperation<Result>(
    sender: Sender,
    workspaceId: string,
    message: string,
    work: (operation: Operation) => Result | Promise<Result>,
  ): Promise<Result>;
  chatLinks: ReturnType<typeof createChatLinksReader>;
  resolveEngineFiles: EngineFileResolver<EngineWorkspace>;
  activity: { queueCloudSync(workspaceId: string): void };
  desktopChatBookmarks: {
    materializeChatBookmark(
      workspace: RegistryEntry,
      capture: WorkspaceEngineCapture,
      bookmark: ChatBookmark,
    ): Promise<ChatBookmark>;
    archiveChatBookmark(
      workspace: RegistryEntry,
      capture: WorkspaceEngineCapture,
      ownerUserId: string,
      bookmarkId: string,
    ): Promise<ChatBookmark>;
  };
  notifyRenderer(input: { workspaceId: string; chatChanged?: true; paths?: string[] }): void;
  /** Where each automation that wrote a message in this workspace keeps its Collection now. */
  automationCollectionOf(workspaceId: string): AutomationCollectionOf;
  // A group is a folder. Main creates it when the group is created.
  ensureGroupFolder(workspace: RegistryEntry, folderPath: string): Promise<void>;
  // An admin's New group in a joined workspace: the relay creates it in the
  // owner's workspace and decides the role.
  createJoinedWorkspaceGroup(
    view: RegistryEntry["shareView"],
    input: JoinedGroupInput,
  ): Promise<{ channelWireId: string }>;
  // The owner's New group with a level: the relay creates it with its rule.
  createOwnedWorkspaceGroup(
    workspaceId: string,
    input: JoinedGroupInput,
  ): Promise<{ channelWireId: string }>;
  // Calls back after each write or pull that changed this workspace's chats.
  subscribeChatWrites(workspaceId: string, listener: () => void): () => void;
  // One pull of a joined workspace, which brings a Group the relay created.
  pullJoinedWorkspace(workspaceId: string): Promise<unknown>;
  // Keeps the model picked for the run a message starts, on this computer only.
  rememberRunModel(
    workspaceId: string,
    messageId: string,
    model: AgentModel,
    agentId: string,
  ): Promise<void>;
  liveThreadIdForWorkspace(workspaceId: string): string | null;
}) {
  const {
    registerHandler,
    assertTrustedSender,
    requireEngineCapture,
    linkedChatStoreFor,
    chatWrites,
    assertWritableWorkspace,
    warmCredentialCache,
    localUserId,
    localInstallationId,
    currentCredentials,
    chatRelayIdentityFor,
    syncWorkspaceSharedChannels,
    syncSharedChannelsForChatTarget,
    syncRendererWorkspaceSharedChannels,
    withRendererWorkspaceOperation,
    resolveEngineFiles,
    activity,
    desktopChatBookmarks,
    notifyRenderer,
    ensureGroupFolder,
    automationCollectionOf,
    rememberRunModel,
    liveThreadIdForWorkspace,
    createJoinedWorkspaceGroup,
    createOwnedWorkspaceGroup,
    subscribeChatWrites,
    pullJoinedWorkspace,
  } = dependencies;
  const { requireChatScope, chatFileObjectId, resolveChatFileReferences } = dependencies.chatScope;
  const { materializeChatBookmark } = desktopChatBookmarks;
  // In a share every other person shows their account name, so the
  // viewer's own messages say "You", whatever name this computer wrote them under.
  // A rebuilt copy pulls them back without the key this computer wrote, so the
  // account that opened the copy also marks them, and gives them this person's colour.
  // The relay names every pulled author by that same account id.
  function namedForViewer<
    Record extends {
      id?: string;
      authorKind: string;
      authorDisplayName: string;
      authorUserId?: string;
      presentation: ActorPresentation | null;
    },
  >(scope: Pick<ChatScope, "kind" | "workspace">, record: Record): Record {
    if (scope.kind !== "share" || record.authorKind !== "human") return record;
    const delivery =
      record.id === undefined
        ? undefined
        : dependencies.roomPostDelivery?.(scope.workspace.workspaceId, record.id);
    const own = { authorDisplayName: "You", ...(delivery ? { delivery } : {}) };
    if (record.presentation?.self === true) return { ...record, ...own };
    const view = scope.workspace.shareView;
    const viewer = view?.recipientUserId;
    if (viewer === undefined || record.authorUserId !== viewer)
      return view ? { ...record, authorDisplayName: othersAuthorName(record, view) } : record;
    const mine = ownActorPresentation(localInstallationId(), currentCredentials());
    return {
      ...record,
      ...own,
      presentation: record.presentation
        ? { ...record.presentation, hue: mine.hue, self: true }
        : mine,
    };
  }
  // Someone else's reaction in a share names them as their posts do.
  function reactionsNamedForViewer<Reaction extends ChatReactionRecord>(
    scope: Pick<ChatScope, "kind" | "workspace">,
    reactions: Reaction[],
    viewerAuthorId: string,
  ): Reaction[] {
    const view = scope.kind === "share" ? scope.workspace.shareView : undefined;
    if (!view) return reactions;
    return reactions.map((reaction) =>
      reaction.authorKind !== "human" || reaction.authorId === viewerAuthorId
        ? reaction
        : {
            ...reaction,
            authorDisplayName: othersAuthorName(
              { authorDisplayName: reaction.authorDisplayName, authorUserId: reaction.authorId },
              view,
            ),
          },
    );
  }
  const readFileMentions = createChatFileMentionsReader({
    requireChatScope,
    syncWorkspaceSharedChannels,
    readWorkspace: dependencies.readWorkspace,
    principalGeneration: dependencies.currentCredentialGeneration,
  });
  type ChatHandler<Name extends keyof typeof chatOperations> = OperationHandlers<
    typeof chatOperations,
    Event,
    Operation
  >[Name];

  async function presentationRequest(
    workspace: RegistryEntry,
    store: DesktopLinkedChatStore,
    assertCurrent: () => void,
  ) {
    await warmCredentialCache();
    assertCurrent();
    const agentColors = await agentColorsForPresentation(dependencies.stateDir());
    assertCurrent();
    return createActorPresentationRequest({
      agentColors,
      readWorkspace: () => dependencies.readWorkspace(workspace.workspaceId),
      store,
      assertCurrent,
      installationId: localInstallationId(),
      credentials: currentCredentials(),
    });
  }
  function chatThreadForIpc(thread: ChatThread): ChatThreadRecord {
    return {
      id: thread.id,
      title: thread.title,
      createdAtMs: thread.createdAtMs,
      updatedAtMs: thread.updatedAtMs,
    };
  }

  function chatBookmarkForIpc(bookmark: ChatBookmark) {
    return {
      bookmarkId: bookmark.bookmarkId,
      targetKind: bookmark.targetKind,
      targetId: bookmark.targetId,
      threadId: bookmark.threadId,
      ...(bookmark.messageId ? { messageId: bookmark.messageId } : {}),
      mode: bookmark.mode,
      destinationPath: bookmark.destinationPath,
      state: bookmark.state,
      projectionState: bookmark.projectionState,
      generation: bookmark.generation,
      createdAtMs: bookmark.createdAtMs,
      updatedAtMs: bookmark.updatedAtMs,
    };
  }

  const listFileChats: ChatHandler<"listFileChats"> = async (input) => {
    // Reachable from a share view at every level. The file it names
    // is one the share already served, and an out-of-selector thread was
    // never served by the relay nor applied by the engine boundary — there is
    // no superset here to filter.
    return fileChatsReadForIpc(ListFileChatsResponse, async () => {
      const scope = await requireChatScope(input.workspaceId);
      const { workspace, store } = scope;
      const fileObjectId = await chatFileObjectId(scope, input.path);
      const threads = fileObjectId
        ? await store.listThreadsForFile({
            workspaceId: workspace.workspaceId,
            objectId: fileObjectId,
          })
        : [];
      return {
        fileObjectId,
        threads: threads.map((thread) => ({
          ...chatThreadForIpc(thread),
          ...(thread.quote ? { quote: thread.quote } : {}),
        })),
      };
    });
  };

  // The comments column's read: every comment on the file with its messages
  // and the ✅ on its latest message, through the reader agents use.
  const listFileComments: ChatHandler<"listFileComments"> = async (input, { operation }) =>
    // Reachable from a share view at every level, as listFileChats,
    // listChatMessages and listChatReactions are.
    fileChatsReadForIpc(ListFileCommentsResponse, async () => {
      const scope = await requireChatScope(input.workspaceId);
      const { workspace, store } = scope;
      const fileObjectId = await chatFileObjectId(scope, input.path);
      const noFile: CommentAdmission = { canComment: false };
      const [comments, admission] = await Promise.all([
        readFileComments(store, workspace.workspaceId, fileObjectId),
        fileObjectId === null ? noFile : chatWrites.mayComment(chatWritePlace(scope), fileObjectId),
      ]);
      const commenting = {
        canComment: admission.canComment,
        ...(admission.blockedBy ? { commentBlockedBy: admission.blockedBy } : {}),
      };
      if (comments.length === 0) return { fileObjectId, ...commenting, comments: [] };
      const presentation = await presentationRequest(workspace, store, operation.assertCurrent);
      return {
        fileObjectId,
        ...commenting,
        comments: await Promise.all(
          comments.map(async ({ thread, messages, resolvedMarks }) => {
            const viewerAuthorId = await viewerAuthorIdFor(workspace, thread.id, store);
            return {
              thread: {
                ...chatThreadForIpc(thread),
                ...(thread.quote ? { quote: thread.quote } : {}),
              },
              messages: await Promise.all(
                messages.map(async (message) =>
                  namedForViewer(
                    scope,
                    chatMessageForIpc(
                      message,
                      automationCollectionOf(workspace.workspaceId),
                      await presentation(message, message.threadId),
                    ),
                  ),
                ),
              ),
              resolvedMarks: reactionsForViewer(resolvedMarks.map(chatReactionForIpc), {
                viewerAuthorId,
                localFallbackAuthorId: localInstallationId(),
              }),
              viewerAuthorId,
            };
          }),
        ),
      };
    });

  const chatFileMentionsPage: ChatHandler<"chatFileMentionsPage"> = async (
    { workspaceId, ...input },
    { operation },
  ) => readFileMentions(workspaceId, input, operation.assertCurrent);
  const listChatBookmarks: ChatHandler<"listChatBookmarks"> = async (input) => {
    const { workspace } = await requireEngineCapture(input.workspaceId, "Chats");
    await warmCredentialCache();
    const bookmarks = await linkedChatStoreFor(workspace).listBookmarks({
      workspaceId: workspace.workspaceId,
      ownerUserId: localUserId(),
    });
    return ListChatBookmarksResult.parse({
      bookmarks: bookmarks.map(chatBookmarkForIpc),
    });
  };

  const saveChatBookmark: ChatHandler<"saveChatBookmark"> = async (input) => {
    const { workspace, capture } = await requireEngineCapture(input.workspaceId, "Chats");
    assertWritableWorkspace(workspace);
    await warmCredentialCache();
    const store = linkedChatStoreFor(workspace);
    let thread: Awaited<ReturnType<DesktopLinkedChatStore["getThread"]>>["thread"];
    try {
      ({ thread } = await store.getThread({
        workspaceId: workspace.workspaceId,
        threadId: input.target.threadId,
      }));
    } catch (error) {
      if (isMissingChatError(error, "thread-not-found")) {
        throw new Error("That chat is no longer available.");
      }
      throw error;
    }
    if (input.target.kind === "message") {
      const messageId = input.target.messageId;
      let found: Awaited<ReturnType<DesktopLinkedChatStore["getMessage"]>>;
      try {
        found = await store.getMessage({
          workspaceId: workspace.workspaceId,
          messageId,
        });
      } catch (error) {
        if (isMissingChatError(error, "message-not-found")) {
          throw new Error("That message is no longer available.");
        }
        throw error;
      }
      if (found.threadId !== input.target.threadId) {
        throw new Error("That message is no longer available.");
      }
    }
    const targetId =
      input.target.kind === "message" ? input.target.messageId : input.target.threadId;
    const saved = await store.saveBookmark({
      workspaceId: workspace.workspaceId,
      ownerUserId: localUserId(),
      targetKind: input.target.kind,
      targetId,
      mode: input.mode,
      destinationPath: chatBookmarkDestination(thread.title, targetId),
    });
    const bookmark = await materializeChatBookmark(workspace, capture, saved);
    notifyRenderer({ workspaceId: workspace.workspaceId });
    return SaveChatBookmarkResult.parse({
      bookmark: chatBookmarkForIpc(bookmark),
    });
  };

  const archiveChatBookmark: ChatHandler<"archiveChatBookmark"> = async (input) => {
    const { workspace, capture } = await requireEngineCapture(input.workspaceId, "Chats");
    assertWritableWorkspace(workspace);
    await warmCredentialCache();
    const ownerUserId = localUserId();
    const projected = await desktopChatBookmarks.archiveChatBookmark(
      workspace,
      capture,
      ownerUserId,
      input.bookmarkId,
    );
    notifyRenderer({ workspaceId: workspace.workspaceId });
    return ArchiveChatBookmarkResult.parse({
      bookmark: chatBookmarkForIpc(projected),
    });
  };

  const createFileChat: ChatHandler<"createFileChat"> = async (input) => {
    // Reads are reachable from every received share. This mutation resolves
    // the same scope, then chatWrites refuses it before persistence.
    const scope = await requireChatScope(input.workspaceId);
    const thread = await chatWrites.createFileThread(chatWritePlace(scope), {
      linkedFile: async () => {
        const objectId = await chatFileObjectId(scope, input.path);
        if (!objectId) {
          throw new Error(
            "Chats are not available for this file yet. Only text files dohc tracks can have Chats.",
          );
        }
        return { objectId, pathHint: input.path };
      },
    });
    return CreateFileChatResult.parse({ thread: chatThreadForIpc(thread) });
  };

  const listChatMessages: ChatHandler<"listChatMessages"> = async (input, { event, operation }) => {
    // Reachable from a share view at every level, for a thread on
    // a file the share already served.
    const scope = await requireChatScope(input.workspaceId);
    const { workspace, store } = scope;
    const messages = await store.listMessages({
      workspaceId: workspace.workspaceId,
      threadId: input.threadId,
    });
    const presentation = await presentationRequest(workspace, store, operation.assertCurrent);
    return ListChatMessagesResult.parse({
      messages: await Promise.all(
        messages.map(async (message) =>
          namedForViewer(
            scope,
            chatMessageForIpc(
              message,
              automationCollectionOf(workspace.workspaceId),
              await presentation(message, message.threadId),
            ),
          ),
        ),
      ),
    });
  };
  const getChatThreadRevision: ChatHandler<"getChatThreadRevision"> = async (input) => {
    const { kind, workspace, store } = await requireChatScope(input.workspaceId);
    const stored = await store.getThreadRevision({
      workspaceId: workspace.workspaceId,
      threadId: input.threadId,
    });
    // A sent Room post changes no stored message. Both counts only grow, so
    // the sum moves whenever either does.
    const delivered =
      kind === "share" ? (dependencies.roomDeliveryChanges?.(workspace.workspaceId) ?? 0) : 0;
    return GetChatThreadRevisionResult.parse({ revision: stored + delivered });
  };

  // A send holds the sending window's workspace operation itself. Once
  // `onSaved` hears the store holds its message, a later failure answers with
  // that message's ids and the failure instead of rejecting, so the window
  // does not send it again. The ids name the message this window wrote.
  // Nothing read after the save goes with them.
  // The operation's own last check fails only once the window's workspace
  // changed or closed. Its refusal is then the whole answer beside the ids,
  // whatever an earlier step said.
  type Saved = {
    message: { id: string; threadId: string };
    resolveFailures?: { messageId: string; failure: string }[];
  };
  async function sendOnce<Result>(
    event: Event,
    workspaceId: string,
    send: (operation: Operation, onSaved: (saved: ChatSavedNotice) => void) => Promise<Result>,
  ): Promise<Result | (Saved & { failure: string })> {
    const landed: { current?: Saved; notice?: string } = {};
    const onSaved = ({ message, resolveFailures, notice }: ChatSavedNotice) => {
      landed.notice = notice;
      landed.current = {
        message: { id: message.id, threadId: message.threadId },
        ...(resolveFailures && resolveFailures.length > 0
          ? {
              resolveFailures: resolveFailures.map(({ messageId, failure }) => ({
                messageId,
                failure: String(ipcWireError(failure)),
              })),
            }
          : {}),
      };
    };
    try {
      return await withRendererWorkspaceOperation(
        event.sender,
        workspaceId,
        CHATS_STOPPED,
        async (operation) => {
          try {
            const result = await send(operation, onSaved);
            return landed.notice ? { ...result, notice: landed.notice } : result;
          } catch (failure) {
            if (!landed.current) throw failure;
            return { ...landed.current, failure: String(ipcWireError(failure)) };
          }
        },
      );
    } catch (refusal) {
      if (!landed.current) throw refusal;
      return { message: landed.current.message, failure: String(ipcWireError(refusal)) };
    }
  }

  function pickedModel(
    workspaceId: string,
    { messageId, agentModel }: { messageId?: string; agentModel?: AgentModel },
  ) {
    if (agentModel === undefined) return;
    if (!messageId) throw new Error("A message sent with a model needs its id.");
    return (agentId: string) => rememberRunModel(workspaceId, messageId, agentModel, agentId);
  }

  const sendChatMessage: ChatHandler<"sendChatMessage"> = (input, { event }) =>
    sendOnce(event, input.workspaceId, async (operation, onSaved) => {
      // A share view resolves a scope instead of a capture so reads still work.
      // chatWrites refuses every received share before persistence.
      const scope = await requireChatScope(input.workspaceId);
      const host = chatWrites.host(chatWritePlace(scope), {
        writer: {
          via: "renderer",
          targetAgentId: input.targetAgentId,
          modelTool: input.agentModel?.tool,
        },
        ...(input.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
        resolveAttachments: () => resolveChatFileReferences(scope, input.fileReferences),
        rememberAgentModel: pickedModel(scope.workspace.workspaceId, input),
        onSaved,
      });
      const reply = {
        threadId: input.threadId,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
        body: input.body,
        ...(input.needsDecision !== undefined ? { needsDecision: input.needsDecision } : {}),
        ...(input.options !== undefined ? { options: input.options } : {}),
      };
      const sent = input.resolves
        ? await answerDecisions(host, { ...reply, resolves: input.resolves })
        : { message: await replyInThread(host, reply) };
      const { message } = sent;
      const resolved =
        "results" in sent
          ? sent.results
              .filter((entry) => entry.state !== "failed")
              .map((entry) => chatDecisionForIpc(entry.decision))
          : [];
      const resolveFailures =
        "results" in sent
          ? sent.results
              .filter((entry) => entry.state === "failed")
              .map((entry) => ({
                messageId: entry.messageId,
                failure: String(ipcWireError(entry.failure)),
              }))
          : [];
      const presentation = await presentationRequest(
        scope.workspace,
        scope.store,
        operation.assertCurrent,
      );
      return SendChatMessageResult.parse({
        message: namedForViewer(
          scope,
          chatMessageForIpc(
            message,
            automationCollectionOf(scope.workspace.workspaceId),
            await presentation(message, message.threadId),
          ),
        ),
        ...(await askedDecision(scope.store, scope.workspace.workspaceId, input, message)),
        // A question another reply answered first comes back as it left it.
        ...(resolved.length > 0 ? { resolved } : {}),
        ...(resolveFailures.length > 0 ? { resolveFailures } : {}),
      });
    });
  // Try again after an answer whose reply saved but whose question stayed
  // open. It holds the window's workspace operation, as a send does.
  const resolveChatDecision: ChatHandler<"resolveChatDecision"> = (input, { event }) =>
    withRendererWorkspaceOperation(event.sender, input.workspaceId, CHATS_STOPPED, async () => {
      const scope = await requireChatScope(input.workspaceId);
      const answered = await answerWithReply(
        chatWrites.host(chatWritePlace(scope), { writer: RENDERER }),
        {
          threadId: input.threadId,
          messageId: input.messageId,
          replyId: input.resolvedByMessageId,
          ...(input.chosenOption !== undefined ? { chosenOption: input.chosenOption } : {}),
        },
      );
      // The question stays as the reply that answered it first left it.
      if (answered.state === "lost")
        throw new Error("Another reply already answered this question.");
      return ResolveChatDecisionResult.parse({ resolved: chatDecisionForIpc(answered.decision) });
    });
  const listChatThreadDecisions: ChatHandler<"listChatThreadDecisions"> = async (input) => {
    const { workspace, store } = await requireChatScope(input.workspaceId);
    const decisions = await store.listThreadDecisions(workspace.workspaceId, input.threadId);
    return ListChatThreadDecisionsResult.parse({ decisions: decisions.map(chatDecisionForIpc) });
  };

  const listChatThreadAttachments: ChatHandler<"listChatThreadAttachments"> = async (input) => {
    const { workspace, store } = await requireChatScope(input.workspaceId);
    const attachments = await store.listThreadAttachments(workspace.workspaceId, input.threadId);
    return ListChatThreadAttachmentsResult.parse({ attachments });
  };

  // --- Chats channels -------------------------------------------------------
  // Workspace-wide Chats organized in channels, same gate as the file rail.
  // Unread counts and read cursors are store-derived; the renderer never
  // supplies identity or read-state revisions of its own.

  function chatChannelForIpc(channel: ChatChannelSummary) {
    return {
      id: channel.id,
      name: channel.name,
      slug: channel.slug,
      kind: channel.kind,
      ...(channel.agentId !== undefined ? { agentId: channel.agentId } : {}),
      type: channel.type,
      purpose: channel.purpose,
      ...(channel.folderPath !== undefined ? { folderPath: channel.folderPath } : {}),
      createdAtMs: channel.createdAtMs,
      updatedAtMs: channel.updatedAtMs,
      threadCount: channel.threadCount,
      unreadCount: channel.unreadCount,
    };
  }

  function channelThreadForIpc(
    summary: ChannelThreadSummary,
    collectionOf: AutomationCollectionOf,
    reactionViewer:
      | {
          viewerAuthorId: string;
          localFallbackAuthorId: string;
        }
      | undefined,
    presentation: ActorPresentation | null,
  ) {
    const openingReactions = summary.openingMessage?.reactions.map(chatReactionForIpc) ?? [];
    return {
      ...chatThreadForIpc(summary.thread),
      channelId: summary.thread.channelId ?? "",
      messageCount: summary.messageCount,
      lastReadSequence: summary.lastReadSequence,
      unreadCount: summary.unreadCount,
      openDecisionCount: summary.openDecisionCount,
      ...(summary.work ? { work: chatThreadWorkForIpc(summary.work) } : {}),
      openingMessage: summary.openingMessage
        ? {
            presentation,
            id: summary.openingMessage.id,
            authorKind: summary.openingMessage.author.kind,
            ...linkAgentForIpc(summary.openingMessage.author),
            authorDisplayName: summary.openingMessage.author.displayName,
            ...(summary.openingMessage.authorOwnerDisplayName
              ? { authorOwnerDisplayName: summary.openingMessage.authorOwnerDisplayName }
              : {}),
            ...(summary.openingMessage.authorUserId
              ? { authorUserId: summary.openingMessage.authorUserId }
              : {}),
            createdAtMs: summary.openingMessage.createdAtMs,
            bodySnippet: summary.openingMessage.bodySnippet,
            ...(summary.openingMessage.automation
              ? { automation: automationForIpc(summary.openingMessage.automation, collectionOf) }
              : {}),
            ...(summary.openingMessage.authorReported
              ? { authorReported: summary.openingMessage.authorReported }
              : {}),
            reactions: reactionViewer
              ? reactionsForViewer(openingReactions, reactionViewer)
              : openingReactions,
            ...(summary.openingMessage.deletedAtMs === undefined
              ? {}
              : { deletedAtMs: summary.openingMessage.deletedAtMs }),
          }
        : null,
    };
  }

  // Per capture session: closing and reopening a workspace gives it a new
  // capture, which starts all of these empty.
  const generalChannelEnsured = new WeakMap<
    WorkspaceEngineCapture,
    { generation: number; ensuring: Promise<void> | null }
  >();
  const channelWireIdCaches = new WeakMap<
    WorkspaceEngineCapture,
    { generation: number; wireIds: Map<string, string> }
  >();
  // Counts each chat write or pull in a workspace's current capture session.
  // The engine can map another wire id onto an existing channel (a pull, an
  // agent chat's backfill), so any of them retires the cached ids and lets
  // General's backfill run again.
  type ChatWriteWatch = {
    capture: WeakRef<WorkspaceEngineCapture>;
    generation: number;
    stop: () => void;
  };
  const chatWriteWatches = new Map<string, ChatWriteWatch>();
  // A capture that closes without a successor, as when its workspace leaves
  // this computer, takes its subscription with it once it is collected.
  const dropChatWriteWatch = new FinalizationRegistry<{
    workspaceId: string;
    watch: ChatWriteWatch;
  }>(({ workspaceId, watch }) => {
    watch.stop();
    if (chatWriteWatches.get(workspaceId) === watch) chatWriteWatches.delete(workspaceId);
  });
  function chatWriteGeneration(workspaceId: string, capture: WorkspaceEngineCapture): number {
    const known = chatWriteWatches.get(workspaceId);
    if (known?.capture.deref() === capture) return known.generation;
    // A reopened workspace's new capture replaces the old one's subscription.
    if (known) {
      known.stop();
      dropChatWriteWatch.unregister(known);
    }
    const watch: ChatWriteWatch = { capture: new WeakRef(capture), generation: 0, stop: () => {} };
    watch.stop = subscribeChatWrites(workspaceId, () => {
      watch.generation += 1;
    });
    chatWriteWatches.set(workspaceId, watch);
    dropChatWriteWatch.register(capture, { workspaceId, watch }, watch);
    return 0;
  }

  // First chat use auto-creates General, and its backfill converges an
  // imported General on the well-known wire id. Both are writes, so they run
  // once per capture session and again only after a chat write or pull, and
  // listings at the same time share one run. A failed run is forgotten, so
  // the next listing tries again.
  async function ensureGeneralChannel(
    scope: Extract<ChatScope, { kind: "workspace" }>,
  ): Promise<void> {
    const { workspace, store, capture } = scope;
    const generation = chatWriteGeneration(workspace.workspaceId, capture);
    const known = generalChannelEnsured.get(capture);
    if (known?.generation === generation) {
      await known.ensuring;
      return;
    }
    const entry: { generation: number; ensuring: Promise<void> | null } = {
      generation,
      ensuring: null,
    };
    entry.ensuring = store.ensureGeneralChannel({ workspaceId: workspace.workspaceId }).then(
      () => {
        entry.ensuring = null;
      },
      (error: unknown) => {
        if (generalChannelEnsured.get(capture) === entry) generalChannelEnsured.delete(capture);
        throw error;
      },
    );
    generalChannelEnsured.set(capture, entry);
    await entry.ensuring;
  }

  // One engine read per channel the first time, then none until a chat write
  // or pull. Only found ids are kept: an unshared channel can gain one later.
  async function channelWireIdsFor(
    scope: ChatScope,
    channelIds: readonly string[],
  ): Promise<Map<string, string | null>> {
    const { workspace, store } = scope;
    const read = (channelId: string) =>
      store.getChannelWireId({ workspaceId: workspace.workspaceId, channelId }).catch(() => null);
    if (scope.kind !== "workspace") {
      return new Map(
        await Promise.all(channelIds.map(async (id) => [id, await read(id)] as const)),
      );
    }
    const generation = chatWriteGeneration(workspace.workspaceId, scope.capture);
    let cache = channelWireIdCaches.get(scope.capture);
    if (cache?.generation !== generation) {
      cache = { generation, wireIds: new Map() };
      channelWireIdCaches.set(scope.capture, cache);
    }
    // A write or pull during the reads files these answers under the
    // generation it retired, so the next listing reads again.
    const known = cache.wireIds;
    const entries = await Promise.all(
      channelIds.map(async (id) => [id, known.get(id) ?? (await read(id))] as const),
    );
    for (const [id, wireId] of entries) if (wireId !== null) known.set(id, wireId);
    return new Map(entries);
  }

  const listChatChannels: ChatHandler<"listChatChannels"> = async (input, { operation }) => {
    const scope = await requireChatScope(operation.workspace.workspaceId);
    const { workspace, store, kind } = scope;
    operation.assertCurrent();
    // Refresh joined shared channels before reading, so opening
    // Chats shows other members' latest messages. Offline, local rows
    // still answer.
    const rowsUncovered = input.localOnly
      ? 0
      : await syncRendererWorkspaceSharedChannels(operation);
    operation.assertCurrent();
    if (scope.kind === "workspace") await ensureGeneralChannel(scope);
    operation.assertCurrent();
    const channels = await store.listChannels({
      workspaceId: workspace.workspaceId,
    });
    operation.assertCurrent();
    // Wire identities let the renderer match channels against share grants.
    // The engine lists them; only channels from a store that does not (null
    // counts as listed) cost a read each.
    const unlisted = channels.flatMap((channel) =>
      channel.wireId === undefined ? [channel.id] : [],
    );
    const readWireIds = unlisted.length > 0 ? await channelWireIdsFor(scope, unlisted) : null;
    operation.assertCurrent();
    const wireIds = new Map(
      channels.map((channel) => [
        channel.id,
        channel.wireId !== undefined ? channel.wireId : (readWireIds?.get(channel.id) ?? null),
      ]),
    );
    // The "Files" grouping: file-linked Chats with their current path (the
    // stable object id resolved through the active version), falling back
    // to the captured hint when the engine no longer owns the file.
    let fileThreads: Awaited<ReturnType<typeof store.listThreads>> = [];
    let pathByObjectId = new Map<string, string>();
    if (!input.omitFileThreads) {
      const threads = await store.listThreads({
        workspaceId: workspace.workspaceId,
      });
      operation.assertCurrent();
      fileThreads = threads.filter((thread) => thread.linkedFile);
      if (fileThreads.length > 0) {
        try {
          const ids = [...new Set(fileThreads.map((thread) => thread.linkedFile!.objectId))];
          const resolved = await resolveEngineFiles(
            workspace,
            ids.flatMap((objectId) => workspaceFileRefs(workspace, objectId)),
          );
          pathByObjectId = new Map(
            resolved.flatMap((file) =>
              file.status === "found" ? [[file.objectId, file.path] as const] : [],
            ),
          );
        } catch {
          // Path resolution is display-only; the hint fallback keeps the
          // listing honest enough.
        }
        operation.assertCurrent();
      }
    }
    // What each Group's messages may link, read from the same shares the send checks.
    const shares =
      kind === "workspace"
        ? { sharedChannels: workspace.sharedChannels, shareRoster: workspace.shareRoster }
        : null;
    const roomHome = shares && dependencies.roomHome(workspace.workspaceId);
    return ListChatChannelsResult.parse({
      ...(rowsUncovered > 0 ? { sharedChannelRowsUncovered: rowsUncovered } : {}),
      channels: channels.map((channel) => ({
        ...chatChannelForIpc(channel),
        wireId: wireIds.get(channel.id) ?? null,
        ...(shares
          ? { fileLinks: chatFileLinkScope(shares, channel, wireIds.get(channel.id) ?? null) }
          : {}),
        ...(shares && sharedRoom(roomHome, channel, wireIds.get(channel.id) ?? null)
          ? { roomShared: true }
          : {}),
      })),
      fileThreads: fileThreads.map((thread) => ({
        ...chatThreadForIpc(thread),
        path:
          (thread.linkedFile
            ? (pathByObjectId.get(thread.linkedFile.objectId) ??
              (!shareViewIsPresent(workspace.shareView) &&
              !isReceivedObject(thread.linkedFile.objectId)
                ? thread.linkedFile.pathHint
                : undefined))
            : undefined) ?? null,
      })),
    });
  };

  // Local rows only, without the shared-channel pass or General's creation:
  // the tab strip asks after every workspace change.
  const listChatUnread: ChatHandler<"listChatUnread"> = async (input, { operation }) => {
    const { workspace, store } = await requireChatScope(operation.workspace.workspaceId);
    operation.assertCurrent();
    const { workspaceId } = workspace;
    const channels = await store.listChannels({ workspaceId });
    operation.assertCurrent();
    const threadId = liveThreadIdForWorkspace(workspaceId);
    let activeChannelId: string | null = null;
    if (threadId !== null) {
      activeChannelId = await store.findThreadChannelId({ workspaceId, threadId });
      operation.assertCurrent();
    }
    return ListChatUnreadResult.parse({
      chats: channels
        .filter((channel) => channel.kind !== "dm")
        .map((channel) => ({
          channelId: channel.id,
          kind: channel.kind,
          ...(channel.agentId !== undefined ? { agentId: channel.agentId } : {}),
          unreadCount: channel.unreadCount,
          title: channel.name,
          ...(channel.folderPath !== undefined ? { folderPath: channel.folderPath } : {}),
          ...(channel.id === activeChannelId ? { activeRun: true } : {}),
        })),
    });
  };

  function chatFollowForIpc(follow: {
    targetKind: "person" | "agent" | "channel" | "thread";
    targetId: string;
    state: "following" | "unfollowed";
    updatedAtMs: number;
  }) {
    return {
      targetKind: follow.targetKind,
      targetId: follow.targetId,
      state: follow.state,
      updatedAtMs: follow.updatedAtMs,
    };
  }

  // Follows and the feed's read mark are the reader's own, kept in the store
  // they read, as read state is. A joined workspace keeps them in its view's
  // store, and they never leave this computer.
  const listChatFollows: ChatHandler<"listChatFollows"> = async (input) => {
    const { workspace, store } = await requireChatScope(input.workspaceId);
    await warmCredentialCache();
    const ownerUserId = localUserId();
    await store.ensureDefaultChannelFollows({
      workspaceId: workspace.workspaceId,
      ownerUserId,
    });
    const follows = await store.listFollows({
      workspaceId: workspace.workspaceId,
      ownerUserId,
    });
    return ListChatFollowsResult.parse({ follows: follows.map(chatFollowForIpc) });
  };

  const setChatFollow: ChatHandler<"setChatFollow"> = async (input) => {
    const scope = await requireChatScope(input.workspaceId);
    const { workspace, store } = scope;
    if (scope.kind === "workspace") assertWritableWorkspace(workspace);
    await warmCredentialCache();
    let targetKind: "person" | "agent" | "channel" | "thread";
    let targetId: string;
    if (input.target.kind === "channel") {
      targetKind = "channel";
      const wireId = await store.getChannelWireId({
        workspaceId: workspace.workspaceId,
        channelId: input.target.channelId,
      });
      if (!wireId) throw new Error("That group is not available to follow.");
      targetId = wireId;
    } else if (input.target.kind === "thread") {
      targetKind = "thread";
      targetId = input.target.threadId;
    } else {
      const authorTarget = input.target;
      const messages = await store.listMessages({
        workspaceId: workspace.workspaceId,
        threadId: authorTarget.threadId,
      });
      const message = messages.find((entry) => entry.id === authorTarget.messageId);
      if (!message?.authorUserId) {
        throw new Error("That author cannot be followed until their identity is verified.");
      }
      if (message.author.kind === "automation") {
        throw new Error("An automation cannot be followed. Follow its Group instead.");
      }
      targetKind = message.author.kind === "agent" ? "agent" : "person";
      targetId = message.authorUserId;
    }
    const ownerUserId = localUserId();
    const replicationOwnerUserId =
      scope.kind === "workspace"
        ? resolveWorkspaceRelayAuthorId(workspace, currentCredentials())
        : undefined;
    const follow = await store.setFollow({
      workspaceId: workspace.workspaceId,
      ownerUserId,
      ...(replicationOwnerUserId ? { replicationOwnerUserId } : {}),
      targetKind,
      targetId,
      state: input.state,
    });
    if (replicationOwnerUserId) activity.queueCloudSync(workspace.workspaceId);
    notifyRenderer({ workspaceId: workspace.workspaceId });
    return SetChatFollowResult.parse({ follow: chatFollowForIpc(follow) });
  };

  const listPersonalChatFeed: ChatHandler<"listPersonalChatFeed"> = async (
    input,
    { event, operation },
  ) => {
    // A joined workspace reads its feed from the view's own store.
    const scope = await requireChatScope(input.workspaceId);
    const { workspace, store } = scope;
    await warmCredentialCache();
    const rowsUncovered =
      scope.kind === "workspace" ? await syncWorkspaceSharedChannels(workspace.workspaceId) : 0;
    const presentation = await presentationRequest(workspace, store, operation.assertCurrent);
    const ownerUserId = localUserId();
    await store.ensureDefaultChannelFollows({
      workspaceId: workspace.workspaceId,
      ownerUserId,
    });
    const page = await store.listPersonalFeed({
      workspaceId: workspace.workspaceId,
      ownerUserId,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    });
    const feedChannelWireIds = new Map(
      await Promise.all(
        [...new Set(page.items.flatMap((item) => (item.channel ? [item.channel.id] : [])))].map(
          async (channelId) =>
            [
              channelId,
              await store.getChannelWireId({
                workspaceId: workspace.workspaceId,
                channelId,
              }),
            ] as const,
        ),
      ),
    );
    // The viewer, per thread: a joined shared channel writes under the
    // grant's account, the workspace's own threads under the owner. Each
    // item carries its thread's viewer and its reactions normalized to it,
    // as listChatReactions does, so a Like made before sign-in still reads
    // as the viewer's.
    const localFallbackAuthorId = localInstallationId();
    const viewerByThread = new Map(
      await Promise.all(
        [...new Set(page.items.map((item) => item.thread.id))].map(
          async (threadId) =>
            [
              threadId,
              await chatViewerAuthorId({
                localFallbackAuthorId,
                resolveReplicationAuthorId: async () =>
                  (await chatRelayIdentityFor(workspace.workspaceId, { threadId }, store))
                    .authorUserId,
              }).catch(() => localFallbackAuthorId),
            ] as const,
        ),
      ),
    );
    return ListPersonalChatFeedResult.parse({
      ...(rowsUncovered > 0 ? { sharedChannelRowsUncovered: rowsUncovered } : {}),
      items: await Promise.all(
        page.items.map(async (item) => ({
          message: namedForViewer(
            scope,
            chatMessageForIpc(
              item.message,
              automationCollectionOf(workspace.workspaceId),
              await presentation(item.message, item.message.threadId),
            ),
          ),
          thread: chatThreadForIpc(item.thread),
          viewerAuthorId: viewerByThread.get(item.thread.id) ?? localFallbackAuthorId,
          // An automation is neither a person nor an agent to follow.
          ...(item.message.authorUserId && item.message.author.kind !== "automation"
            ? {
                authorFollowTarget: {
                  targetKind:
                    item.message.author.kind === "agent" ? ("agent" as const) : ("person" as const),
                  targetId: item.message.authorUserId,
                },
              }
            : {}),
          ...(item.channel
            ? {
                channel: {
                  id: item.channel.id,
                  ...(feedChannelWireIds.get(item.channel.id)
                    ? { wireId: feedChannelWireIds.get(item.channel.id)! }
                    : {}),
                  name: item.channel.name,
                  slug: item.channel.slug,
                  kind: item.channel.kind,
                },
              }
            : {}),
          ...(item.parentMessage
            ? {
                parentMessage: namedForViewer(
                  scope,
                  chatMessageForIpc(
                    item.parentMessage,
                    automationCollectionOf(workspace.workspaceId),
                    await presentation(item.parentMessage, item.parentMessage.threadId),
                  ),
                ),
              }
            : {}),
          ...(item.openingMessage
            ? {
                openingMessage: namedForViewer(
                  scope,
                  chatMessageForIpc(
                    item.openingMessage,
                    automationCollectionOf(workspace.workspaceId),
                    await presentation(item.openingMessage, item.openingMessage.threadId),
                  ),
                ),
              }
            : {}),
          reactions: reactionsNamedForViewer(
            scope,
            reactionsForViewer(item.reactions.map(chatReactionForIpc), {
              viewerAuthorId: viewerByThread.get(item.thread.id) ?? localFallbackAuthorId,
              localFallbackAuthorId,
            }),
            viewerByThread.get(item.thread.id) ?? localFallbackAuthorId,
          ),
          matchedBy: item.matchedBy,
        })),
      ),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ...(page.headCursor ? { headCursor: page.headCursor } : {}),
    });
  };
  const markPersonalChatFeedSeen: ChatHandler<"markPersonalChatFeedSeen"> = async (input) => {
    const scope = await requireChatScope(input.workspaceId);
    const { workspace, store } = scope;
    await warmCredentialCache();
    const ownerUserId = localUserId();
    const replicationOwnerUserId =
      scope.kind === "workspace"
        ? resolveWorkspaceRelayAuthorId(workspace, currentCredentials())
        : undefined;
    await store.markPersonalFeedSeen({
      workspaceId: workspace.workspaceId,
      ownerUserId,
      ...(replicationOwnerUserId ? { replicationOwnerUserId } : {}),
      headCursor: input.headCursor,
    });
    if (replicationOwnerUserId) activity.queueCloudSync(workspace.workspaceId);
  };

  const createChatChannel: ChatHandler<"createChatChannel"> = async (input, { operation }) => {
    // An admin's New group in a joined workspace. A path share stays behind
    // capture, which refuses it.
    const view = dependencies.readWorkspace(input.workspaceId)?.shareView;
    if (
      shareViewIsPresent(view) &&
      recordedShareSelector(view?.grantedSelector)?.wholeWorkspace === true
    ) {
      const scope = await requireChatScope(input.workspaceId);
      if (input.folderPath !== undefined)
        throw new Error("A joined workspace's Groups have no folder of their own.");
      const { channel, channelWireId } = await createJoinedGroup(
        { createJoinedWorkspaceGroup, subscribeChatWrites, pullJoinedWorkspace },
        scope,
        {
          name: input.name,
          ...(input.type ? { type: input.type } : {}),
          ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
          ...(input.level !== undefined ? { level: input.level } : {}),
        },
        () => operation.assertCurrent(),
      );
      const result = CreateChatChannelResult.parse({
        channel: { ...chatChannelForIpc(channel), wireId: channelWireId },
      });
      notifyRenderer({ workspaceId: scope.workspace.workspaceId, chatChanged: true, paths: [] });
      return result;
    }
    const { workspace } = await requireEngineCapture(input.workspaceId, "Chats");
    assertWritableWorkspace(workspace);
    if (input.level !== undefined) {
      if (input.folderPath !== undefined)
        throw new Error("A Group made with an access level has no folder of its own.");
      const scope = await requireChatScope(input.workspaceId);
      const { channel, channelWireId } = await createJoinedGroup(
        {
          createJoinedWorkspaceGroup: (_view, groupInput) =>
            createOwnedWorkspaceGroup(workspace.workspaceId, groupInput),
          subscribeChatWrites,
          pullJoinedWorkspace: async (workspaceId) => {
            activity.queueCloudSync(workspaceId);
          },
        },
        scope,
        {
          name: input.name,
          ...(input.type ? { type: input.type } : {}),
          ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
          level: input.level,
        },
        () => operation.assertCurrent(),
      );
      const result = CreateChatChannelResult.parse({
        channel: { ...chatChannelForIpc(channel), wireId: channelWireId },
      });
      notifyRenderer({ workspaceId: workspace.workspaceId, chatChanged: true, paths: [] });
      return result;
    }
    const channel = await createGroup(
      linkedChatStoreFor(workspace),
      (folderPath) => ensureGroupFolder(workspace, folderPath),
      {
        workspaceId: workspace.workspaceId,
        name: input.name,
        ...(input.type ? { type: input.type } : {}),
        ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
        ...(input.folderPath !== undefined ? { folderPath: input.folderPath } : {}),
      },
    );
    const result = CreateChatChannelResult.parse({
      // A locally created channel's wire identity is its own id.
      channel: {
        ...chatChannelForIpc({ ...channel, threadCount: 0, unreadCount: 0 }),
        wireId: channel.id,
      },
    });
    activity.queueCloudSync(workspace.workspaceId);
    notifyRenderer({ workspaceId: workspace.workspaceId, chatChanged: true });
    return result;
  };

  const listChannelThreads: ChatHandler<"listChannelThreads"> = async (
    input,
    { event, operation },
  ) => {
    // A joined workspace reads its Groups from the view's own store.
    const scope = await requireChatScope(input.workspaceId);
    const { workspace, store } = scope;
    const localFallbackAuthorId = localInstallationId();
    const presentation = await presentationRequest(workspace, store, operation.assertCurrent);
    const viewerAuthorId = await chatViewerAuthorId({
      localFallbackAuthorId,
      resolveReplicationAuthorId: async () =>
        (
          await chatRelayIdentityFor(
            workspace.workspaceId,
            {
              channelId: input.channelId,
            },
            store,
          )
        ).authorUserId,
    });
    // Refresh before reading, the way listChatChannels does. A channel
    // view has no poll of its own, and the pass is bounded, so an untargeted
    // sync could leave the channel the user just opened waiting for the
    // rotation. Naming it puts it in this pass.
    await syncSharedChannelsForChatTarget(workspace.workspaceId, {
      channelId: input.channelId,
    });
    const threads = await store.listChannelThreads({
      workspaceId: workspace.workspaceId,
      channelId: input.channelId,
      ...(input.lane ? { lane: input.lane } : {}),
    });
    return ListChannelThreadsResult.parse({
      threads: await Promise.all(
        threads.map(async (thread) =>
          channelThreadForIpc(
            thread,
            automationCollectionOf(workspace.workspaceId),
            {
              viewerAuthorId,
              localFallbackAuthorId,
            },
            thread.openingMessage
              ? await presentation(thread.openingMessage, thread.thread.id)
              : null,
          ),
        ),
      ).then((threads) =>
        threads.map((thread) =>
          thread.openingMessage
            ? { ...thread, openingMessage: namedForViewer(scope, thread.openingMessage) }
            : thread,
        ),
      ),
      viewerAuthorId,
    });
  };
  const startChannelThread: ChatHandler<"startChannelThread"> = (input, { event }) =>
    sendOnce(event, input.workspaceId, async (operation, onSaved) => {
      const scope = await requireChatScope(input.workspaceId);
      const { workspace, store } = scope;
      const host = chatWrites.host(chatWritePlace(scope), {
        writer: {
          via: "renderer",
          targetAgentId: input.targetAgentId,
          modelTool: input.agentModel?.tool,
        },
        ...(input.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
        resolveAttachments: () => resolveChatFileReferences(scope, input.fileReferences),
        rememberAgentModel: pickedModel(scope.workspace.workspaceId, input),
        onSaved,
      });
      // No title, ever, on this path: the thread displays its first-message
      // snippet.
      const message = {
        channelId: input.channelId,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
        body: input.body,
        ...(input.needsDecision !== undefined ? { needsDecision: input.needsDecision } : {}),
        ...(input.options !== undefined ? { options: input.options } : {}),
      };
      const started =
        input.lane === "chat"
          ? await sendToStream(host, message)
          : await postToGroup(host, message);
      const presentation = await presentationRequest(workspace, store, operation.assertCurrent);
      return StartChannelThreadResult.parse({
        thread: channelThreadForIpc(
          {
            thread: started.thread,
            messageCount: 1,
            lastReadSequence: 1,
            unreadCount: 0,
            openDecisionCount: input.needsDecision || (input.options?.length ?? 0) > 0 ? 1 : 0,
          },
          automationCollectionOf(workspace.workspaceId),
          undefined,
          null,
        ),
        message: namedForViewer(
          scope,
          chatMessageForIpc(
            started.message,
            automationCollectionOf(workspace.workspaceId),
            await presentation(started.message, started.message.threadId),
          ),
        ),
        viewerAuthorId: started.message.authorUserId ?? localInstallationId(),
        ...(await askedDecision(store, workspace.workspaceId, input, started.message)),
      });
    });
  const markChatThreadRead: ChatHandler<"markChatThreadRead"> = async (input) => {
    // Read state belongs to this reader, including in a read-only share view.
    const scope = await requireChatScope(input.workspaceId);
    const { workspace, store } = scope;
    let replicationOwnerUserId: string | undefined;
    if (scope.kind === "workspace") {
      await warmCredentialCache();
      replicationOwnerUserId = await accountReadReplicationOwner({
        workspace,
        credentials: currentCredentials(),
        store,
        threadId: input.threadId,
      });
    }
    const state = await store.markThreadRead({
      workspaceId: workspace.workspaceId,
      threadId: input.threadId,
      upToSequence: input.upToSequence,
      ...(replicationOwnerUserId ? { replicationOwnerUserId } : {}),
    });
    if (replicationOwnerUserId) activity.queueCloudSync(workspace.workspaceId);
    return MarkChatThreadReadResult.parse({
      lastReadSequence: state.lastReadSequence,
      revision: state.revision,
    });
  };

  // --- Reactions ------------------------------------------------------------
  // Durable, commutative emoji reactions. Identity is main-derived: the viewer
  // reacts as the local user (never renderer-supplied), so a reaction is an
  // authored act attributable and, once syncing, relay-verifiable.
  function chatReactionForIpc(reaction: ChatReaction) {
    return {
      reactionId: reaction.reactionId,
      messageId: reaction.messageId,
      threadId: reaction.threadId,
      emoji: reaction.emoji,
      authorId: reaction.author.authorId,
      authorKind: reaction.author.kind,
      authorDisplayName: reaction.author.displayName,
      ...(reaction.author.agentId ? { authorAgentId: reaction.author.agentId } : {}),
    };
  }

  // The viewer's own reactor id in one chat.
  async function viewerAuthorIdFor(
    workspace: RegistryEntry,
    threadId: string,
    store: DesktopLinkedChatStore,
  ): Promise<string> {
    return await chatViewerAuthorId({
      localFallbackAuthorId: localInstallationId(),
      resolveReplicationAuthorId: async () =>
        (await chatRelayIdentityFor(workspace.workspaceId, { threadId }, store)).authorUserId,
    });
  }

  const listChatReactions: ChatHandler<"listChatReactions"> = async (input) => {
    // Reachable from a share view at every level. The panel loads
    // messages and reactions together, so a capture gate here refuses the
    // whole thread open, not just its reactions.
    const scope = await requireChatScope(input.workspaceId);
    const { workspace, store } = scope;
    const viewerAuthorId = await viewerAuthorIdFor(workspace, input.threadId, store);
    const reactions = await store.listReactions({
      workspaceId: workspace.workspaceId,
      threadId: input.threadId,
    });
    return ListChatReactionsResult.parse({
      reactions: reactionsNamedForViewer(
        scope,
        reactionsForViewer(reactions.map(chatReactionForIpc), {
          viewerAuthorId,
          localFallbackAuthorId: localInstallationId(),
        }),
        viewerAuthorId,
      ),
      viewerAuthorId,
    });
  };

  const setChatReaction: ChatHandler<"setChatReaction"> = async (input) => {
    // Reads are reachable from a share view; this mutation is not.
    const scope = await requireChatScope(input.workspaceId);
    const reaction = await reactToMessage(
      chatWrites.host(chatWritePlace(scope), { writer: RENDERER }),
      {
        threadId: input.threadId,
        messageId: input.messageId,
        emoji: input.emoji,
        state: input.state,
      },
    );
    return SetChatReactionResult.parse({
      reaction: { ...chatReactionForIpc(reaction), state: reaction.state },
      viewerAuthorId: reaction.author.authorId,
    });
  };

  registerOperations<typeof chatOperations, Event, Operation>(
    {
      handle: registerHandler,
      assertTrustedSender,
      withActiveWorkspace: (event, workspaceId, inactiveMessage, work) =>
        withRendererWorkspaceOperation(event.sender, workspaceId, inactiveMessage, work),
    },
    chatOperations,
    {
      listFileChats,
      listFileComments,
      listChatBookmarks,
      saveChatBookmark,
      archiveChatBookmark,
      createFileChat,
      getChatThreadRevision,
      listChatThreadDecisions,
      listChatThreadAttachments,
      listChatChannels,
      listChatUnread,
      listChatFollows,
      setChatFollow,
      markPersonalChatFeedSeen,
      createChatChannel,
      markChatThreadRead,
      listChatReactions,
      setChatReaction,
      chatLinks: ({ workspaceId, ...input }, { operation }) =>
        dependencies.chatLinks(workspaceId, input, operation.assertCurrent),
      chatFileMentionsPage,
      listChatMessages,
      sendChatMessage,
      resolveChatDecision,
      listPersonalChatFeed,
      listChannelThreads,
      startChannelThread,
    },
  );
}
