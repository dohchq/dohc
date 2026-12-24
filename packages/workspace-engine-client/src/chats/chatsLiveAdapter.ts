import type {
  ChatLinksEngineInput,
  ChatLinksEnginePage,
} from "@dohc/workspace-contracts/chat-links";
import type {
  ChatFileMentionsPage,
  ChatFileMentionsEngineInput,
} from "@dohc/workspace-contracts/chat-file-mentions";
import { randomUUID } from "node:crypto";
import { WorkspaceDaemonRequester, type MinimalDaemonClient } from "../live/daemonLiveAdapter";
import type { WorkspaceHandle } from "../protocol";
import type {
  LinkedChatStore,
  ChatAgentReader,
  ChatChannelType,
  ChatMessageAutomationInput,
  ChatReportedAgent,
  ChatThreadLane,
} from "@dohc/workspace-contracts/engine";
import type { ChatWorkReport } from "@dohc/workspace-contracts/chat-work";
import type { HomeOpenQuestions } from "@dohc/workspace-contracts/open-questions";
import {
  CHATS_METHOD,
  decodeChatsResult,
  type ChatWriteActor,
  type ChatAgentReadState,
  type ChatAttachment,
  type ChatBookmark,
  type ChatBookmarkTransition,
  type ChatChannel,
  type ChatChannelSummary,
  type ChatChannelThreadSummary,
  type ChatDecision,
  type ChatDispatch,
  type ChatDispatchClaim,
  type ChatFeedPage,
  type ChatFeedReadState,
  type ChatFollow,
  type ChatLocalAttachmentParams,
  type ChatAgentRequest,
  type ChatMention,
  type ChatMessage,
  type ChatProjection,
  type ChatProjectionFileAccess,
  type ChatReaction,
  type ChatReactionAuthor,
  type ChatRun,
  type ChatStreamPage,
  type ChatStreamPosition,
  type ChatsMethod,
  type ChatsMethodParamsMap,
  type ChatsMethodResultMap,
  type ChatThread,
  type ChatThreadPause,
  type ChatThreadReadState,
  type ChatThreadWireRecord,
} from "./chatsWireContract";
import { WORKSPACE_METHOD, decodeWorkspaceResult } from "../workspace/workspaceWireContract";

class ChatsAdapterCapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatsAdapterCapabilityError";
  }
}

export interface ChatsLiveAdapterOptions {
  workspaceId: string;
  createId?: (kind: "channel" | "message" | "run" | "thread") => string;
}

export class ChatsLiveAdapter {
  readonly workspace: WorkspaceHandle;
  readonly workspaceId: string;
  private readonly requester: WorkspaceDaemonRequester;
  private readonly createId: NonNullable<ChatsLiveAdapterOptions["createId"]>;

  constructor(
    client: MinimalDaemonClient,
    workspace: WorkspaceHandle,
    options: ChatsLiveAdapterOptions,
  ) {
    if (typeof options?.workspaceId !== "string") {
      throw new ChatsAdapterCapabilityError("ChatsLiveAdapter requires a workspaceId binding.");
    }
    this.requester = new WorkspaceDaemonRequester(client);
    this.workspace = workspace;
    this.workspaceId = options.workspaceId;
    this.createId = options.createId ?? ((kind) => `${kind}-${randomUUID()}`);
  }

  async request<M extends ChatsMethod>(
    method: M,
    params: ChatsMethodParamsMap[M],
    options?: { idempotencyKey?: string; deadlineMs?: number },
  ): Promise<ChatsMethodResultMap[M]> {
    const raw = await this.requester.request(method, params, {
      workspace: this.workspace,
      ...options,
    });
    return decodeChatsResult(method, raw);
  }

  async createThread(input: {
    workspaceId: string;
    title?: string;
    linkedFile: { objectId: string; pathHint?: string };
  }): Promise<ChatThread> {
    this.assertWorkspace(input.workspaceId);
    const threadId = this.createId("thread");
    return this.request(
      CHATS_METHOD.threadCreate,
      {
        threadId,
        ...(input.title === undefined ? {} : { title: input.title }),
        linkedFile: input.linkedFile,
      },
      { idempotencyKey: threadId },
    );
  }

  async createChannel(input: {
    workspaceId: string;
    name: string;
    kind?: "channel" | "dm" | "agent";
    type?: ChatChannelType;
    purpose?: string;
    folderPath?: string;
  }): Promise<ChatChannel> {
    this.assertWorkspace(input.workspaceId);
    const channelId = this.createId("channel");
    return this.request(CHATS_METHOD.channelCreate, {
      channelId,
      name: input.name,
      kind: input.kind ?? "channel",
      ...(input.type ? { type: input.type } : {}),
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
      ...(input.folderPath !== undefined ? { folderPath: input.folderPath } : {}),
    });
  }

  async ensureGeneralChannel(input: { workspaceId: string }): Promise<ChatChannel> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.channelEnsureGeneral, {});
  }

  async ensureAgentChannel(input: {
    workspaceId: string;
    agentId: string;
    name: string;
  }): Promise<ChatChannel> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.channelEnsureAgent, {
      agentId: input.agentId,
      name: input.name,
    });
  }

  async listChannels(input: { workspaceId: string }): Promise<ChatChannelSummary[]> {
    this.assertWorkspace(input.workspaceId);
    return this.collectCursorPages(
      async (cursor) =>
        await this.request(CHATS_METHOD.channelsList, {
          pageLimit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      (page) => page.channels,
    );
  }

  async findChannelBySlug(input: {
    workspaceId: string;
    slug: string;
  }): Promise<ChatChannel | null> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.channelFindBySlug, { slug: input.slug });
  }

  async getChannelWireId(input: {
    workspaceId: string;
    channelId: string;
  }): Promise<string | null> {
    this.assertWorkspace(input.workspaceId);
    return (
      await this.request(CHATS_METHOD.channelGetWireId, {
        channelId: input.channelId,
      })
    ).wireId;
  }

  async findThreadChannelId(input: {
    workspaceId: string;
    threadId: string;
  }): Promise<string | null> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.threadFindChannelId, {
      threadId: input.threadId,
    });
  }

  async getThread(input: {
    workspaceId: string;
    threadId: string;
  }): Promise<ChatsMethodResultMap[typeof CHATS_METHOD.threadGet]> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.threadGet, { threadId: input.threadId });
  }

  async listGroupStream(input: {
    workspaceId: string;
    channelId: string;
    before?: ChatStreamPosition;
    limit?: number;
  }): Promise<ChatStreamPage> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.streamList, {
      channelId: input.channelId,
      ...(input.before !== undefined ? { before: { ...input.before } } : {}),
      ...(input.limit !== undefined ? { pageLimit: input.limit } : {}),
    });
  }

  async getThreadRevision(input: { workspaceId: string; threadId: string }): Promise<number> {
    this.assertWorkspace(input.workspaceId);
    return (
      await this.request(CHATS_METHOD.threadRevision, {
        threadId: input.threadId,
      })
    ).revision;
  }

  async startChannelThread(input: {
    workspaceId: string;
    channelId: string;
    threadId?: string;
    messageId?: string;
    idempotencyKey?: string;
    stageReceipt?: boolean;
    automation?: ChatMessageAutomationInput;
    authorAgentId?: string;
    authorReported?: ChatReportedAgent;
    work?: ChatWorkReport;
    wakeAgentIds?: string[];
    title?: string;
    lane?: ChatThreadLane;
    ownThread?: boolean;
    author: ChatWriteActor;
    authorOwnerDisplayName?: string;
    authorUserId?: string;
    authorActorKey: string | null;
    origin?: "cli" | "app";
    body: string;
    needsDecision?: boolean;
    options?: string[];
    optionDetails?: (string | null)[];
    attachments?: ChatLocalAttachmentParams[];
  }): Promise<{ thread: ChatThread; message: ChatMessage }> {
    this.assertWorkspace(input.workspaceId);
    const threadId = input.threadId ?? this.createId("thread");
    const messageId = input.messageId ?? this.createId("message");
    return this.request(
      CHATS_METHOD.threadStart,
      {
        channelId: input.channelId,
        threadId,
        messageId,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.lane !== undefined ? { lane: input.lane } : {}),
        ...(input.ownThread ? { ownThread: true } : {}),
        authorKind: input.author.kind,
        authorDisplayName: input.author.displayName,
        ...(input.author.kind !== "human" && input.authorOwnerDisplayName !== undefined
          ? { authorOwnerDisplayName: input.authorOwnerDisplayName }
          : {}),
        ...(input.authorUserId !== undefined ? { authorUserId: input.authorUserId } : {}),
        ...(input.authorActorKey !== null ? { authorActorKey: input.authorActorKey } : {}),
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        body: input.body,
        ...(input.needsDecision !== undefined ? { needsDecision: input.needsDecision } : {}),
        ...(input.options !== undefined ? { options: input.options } : {}),
        ...(input.optionDetails !== undefined ? { optionDetails: input.optionDetails } : {}),
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
        ...(input.automation !== undefined
          ? {
              automation: {
                automationId: input.automation.automationId,
                chainDepth: input.automation.chainDepth,
              },
            }
          : {}),
        ...(input.authorAgentId !== undefined ? { authorAgentId: input.authorAgentId } : {}),
        ...(input.authorReported !== undefined ? { authorReported: input.authorReported } : {}),
        ...(input.work !== undefined ? { work: input.work } : {}),
        ...(input.wakeAgentIds !== undefined && input.wakeAgentIds.length > 0
          ? { wakeAgentIds: input.wakeAgentIds }
          : {}),
        ...(input.stageReceipt === true ? { stageReceipt: true as const } : {}),
      },
      { idempotencyKey: input.idempotencyKey ?? `${threadId}:${messageId}` },
    );
  }

  async listChannelThreads(input: {
    workspaceId: string;
    channelId: string;
    lane?: ChatThreadLane;
  }): Promise<ChatChannelThreadSummary[]> {
    this.assertWorkspace(input.workspaceId);
    const rows: ChatChannelThreadSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.threadsListForChannel, {
        channelId: input.channelId,
        ...(input.lane !== undefined ? { lane: input.lane } : {}),
        pageLimit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      rows.push(...page.threads);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  async markThreadRead(input: {
    workspaceId: string;
    threadId: string;
    upToSequence: number;
    expectedRevision?: number;
    replicationOwnerUserId?: string;
  }): Promise<ChatThreadReadState> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.readStateMarkThreadRead, {
      threadId: input.threadId,
      upToSequence: input.upToSequence,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      ...(input.replicationOwnerUserId !== undefined
        ? { replicationOwnerUserId: input.replicationOwnerUserId }
        : {}),
    });
  }

  // Moves the account's mark in a thread forward to one of its messages. It
  // journals only with the owner's replication context.
  async markAccountThreadRead(input: {
    workspaceId: string;
    threadId: string;
    messageId: string;
    replicationOwnerUserId?: string;
  }): Promise<ChatThreadReadState> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.readStateMarkAccountRead, {
      threadId: input.threadId,
      messageId: input.messageId,
      ...(input.replicationOwnerUserId !== undefined
        ? { replicationOwnerUserId: input.replicationOwnerUserId }
        : {}),
    });
  }

  // Records, once per workspace, the account whose read places this copy
  // shows. With `seedLocal`, this copy's local counts seed that account.
  async seedAccountReads(input: {
    workspaceId: string;
    accountUserId: string;
    seedLocal: boolean;
  }): Promise<{ recorded: boolean }> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.readStateSeedAccount, {
      accountUserId: input.accountUserId,
      seedLocal: input.seedLocal,
    });
  }

  async getThreadReadState(input: {
    workspaceId: string;
    threadId: string;
  }): Promise<ChatThreadReadState> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.readStateGet, {
      threadId: input.threadId,
    });
  }

  async listThreads(input: { workspaceId: string }): Promise<ChatThread[]> {
    this.assertWorkspace(input.workspaceId);
    const threads = await this.collectCursorPages(
      async (cursor) =>
        await this.request(CHATS_METHOD.threadsList, {
          pageLimit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      (page) => page.threads,
    );
    return threads.map((thread) => this.storeThread(thread));
  }

  async listThreadsForFile(input: {
    workspaceId: string;
    objectId: string;
  }): Promise<ChatThread[]> {
    this.assertWorkspace(input.workspaceId);
    const rows: ChatThread[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.threadsListForFile, {
        objectId: input.objectId,
        pageLimit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      rows.push(...page.threads);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  async sendMessage(input: {
    workspaceId: string;
    threadId: string;
    messageId?: string;
    idempotencyKey?: string;
    stageReceipt?: boolean;
    automation?: ChatMessageAutomationInput;
    authorAgentId?: string;
    authorReported?: ChatReportedAgent;
    work?: ChatWorkReport;
    wakeAgentIds?: string[];
    author: ChatWriteActor;
    authorOwnerDisplayName?: string;
    authorUserId?: string;
    authorActorKey: string | null;
    parentMessageId?: string;
    origin?: "cli" | "app";
    body: string;
    needsDecision?: boolean;
    options?: string[];
    optionDetails?: (string | null)[];
    attachments?: ChatLocalAttachmentParams[];
  }): Promise<ChatMessage> {
    this.assertWorkspace(input.workspaceId);
    const messageId = input.messageId ?? this.createId("message");
    return this.request(
      CHATS_METHOD.messageSend,
      {
        threadId: input.threadId,
        messageId,
        authorKind: input.author.kind,
        authorDisplayName: input.author.displayName,
        ...(input.author.kind !== "human" && input.authorOwnerDisplayName !== undefined
          ? { authorOwnerDisplayName: input.authorOwnerDisplayName }
          : {}),
        ...(input.authorUserId !== undefined ? { authorUserId: input.authorUserId } : {}),
        ...(input.parentMessageId !== undefined ? { parentMessageId: input.parentMessageId } : {}),
        ...(input.authorActorKey !== null ? { authorActorKey: input.authorActorKey } : {}),
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        body: input.body,
        ...(input.needsDecision !== undefined ? { needsDecision: input.needsDecision } : {}),
        ...(input.options !== undefined ? { options: input.options } : {}),
        ...(input.optionDetails !== undefined ? { optionDetails: input.optionDetails } : {}),
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
        ...(input.automation !== undefined
          ? {
              automation: {
                automationId: input.automation.automationId,
                chainDepth: input.automation.chainDepth,
              },
            }
          : {}),
        ...(input.authorAgentId !== undefined ? { authorAgentId: input.authorAgentId } : {}),
        ...(input.authorReported !== undefined ? { authorReported: input.authorReported } : {}),
        ...(input.work !== undefined ? { work: input.work } : {}),
        ...(input.wakeAgentIds !== undefined && input.wakeAgentIds.length > 0
          ? { wakeAgentIds: input.wakeAgentIds }
          : {}),
        ...(input.stageReceipt === true ? { stageReceipt: true as const } : {}),
      },
      { idempotencyKey: input.idempotencyKey ?? messageId },
    );
  }

  async listMessages(input: { workspaceId: string; threadId: string }): Promise<ChatMessage[]> {
    this.assertWorkspace(input.workspaceId);
    const rows: ChatMessage[] = [];
    let afterMessageOrder: number | undefined;
    do {
      const page = await this.request(CHATS_METHOD.messagesList, {
        threadId: input.threadId,
        limit: 500,
        ...(afterMessageOrder !== undefined ? { afterMessageOrder } : {}),
      });
      rows.push(...page.messages);
      afterMessageOrder = page.nextAfterMessageOrder ?? undefined;
    } while (afterMessageOrder !== undefined);
    return rows;
  }

  /** One page of a thread's messages, after the message at `afterMessageOrder`. */
  async listMessagesPage(input: {
    workspaceId: string;
    threadId: string;
    afterMessageOrder?: number;
    limit: number;
  }): Promise<ChatsMethodResultMap[typeof CHATS_METHOD.messagesList]> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.messagesList, {
      threadId: input.threadId,
      limit: input.limit,
      ...(input.afterMessageOrder !== undefined
        ? { afterMessageOrder: input.afterMessageOrder }
        : {}),
    });
  }

  /** One message, whole. A Group automation reads a body its claim carried truncated. */
  async getMessage(input: { workspaceId: string; messageId: string }): Promise<ChatMessage> {
    this.assertWorkspace(input.workspaceId);
    return (await this.request(CHATS_METHOD.messageGet, { messageId: input.messageId })).message;
  }

  async resolveChatDecision(input: {
    workspaceId: string;
    threadId: string;
    messageId: string;
    resolvedByMessageId: string;
    chosenOption?: string;
    idempotencyKey?: string;
    stageReceipt?: boolean;
  }): Promise<ChatDecision & { workspaceId: string }> {
    this.assertWorkspace(input.workspaceId);
    const decision = await this.request(
      CHATS_METHOD.decisionResolve,
      {
        threadId: input.threadId,
        messageId: input.messageId,
        resolvedByMessageId: input.resolvedByMessageId,
        ...(input.chosenOption !== undefined ? { chosenOption: input.chosenOption } : {}),
        ...(input.stageReceipt === true ? { stageReceipt: true as const } : {}),
      },
      {
        idempotencyKey: input.idempotencyKey ?? `${input.messageId}:${input.resolvedByMessageId}`,
      },
    );
    return { ...decision, workspaceId: input.workspaceId };
  }

  async listThreadDecisions(
    workspaceId: string,
    threadId: string,
  ): Promise<Array<ChatDecision & { workspaceId: string }>> {
    this.assertWorkspace(workspaceId);
    const rows: Array<ChatDecision & { workspaceId: string }> = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.decisionsListForThread, {
        threadId,
        pageLimit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      rows.push(...page.decisions.map((decision) => ({ ...decision, workspaceId })));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  // The open questions the owner's own agents asked in the owner's home.
  // `ownerUserId` comes from the workspace's registry entry, never from a caller.
  async listOpenQuestions(input: {
    workspaceId: string;
    ownerUserId: string | null;
  }): Promise<HomeOpenQuestions> {
    this.assertWorkspace(input.workspaceId);
    const { questions, truncated } = await this.request(CHATS_METHOD.decisionsListOpen, {
      ownerUserId: input.ownerUserId,
    });
    return {
      questions: questions.map((question) => ({ workspaceId: input.workspaceId, ...question })),
      truncated,
    };
  }

  async listThreadAttachments(workspaceId: string, threadId: string): Promise<ChatAttachment[]> {
    this.assertWorkspace(workspaceId);
    const rows: ChatAttachment[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.attachmentsListForThread, {
        threadId,
        pageLimit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      rows.push(...page.attachments);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  async linksPage(input: ChatLinksEngineInput): Promise<ChatLinksEnginePage> {
    this.assertWorkspace(input.workspaceId);
    const { workspaceId: _workspaceId, ...params } = input;
    return this.request(CHATS_METHOD.conversationLinks, params);
  }

  async fileMentionsPage(input: ChatFileMentionsEngineInput): Promise<ChatFileMentionsPage> {
    this.assertWorkspace(input.workspaceId);
    const { workspaceId: _workspaceId, ...params } = input;
    return this.request(CHATS_METHOD.attachmentsListFileMentions, params);
  }

  async markThreadReadByAgent(input: {
    workspaceId: string;
    reader: ChatAgentReader;
    threadId: string;
    upTo: { createdAtMs: number; messageId: string };
    lastArrivedMessageId?: string;
    expectedRevision?: number;
  }): Promise<ChatAgentReadState> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.agentReadMarkThreadRead, {
      reader: input.reader,
      threadId: input.threadId,
      upTo: input.upTo,
      ...(input.lastArrivedMessageId !== undefined
        ? { lastArrivedMessageId: input.lastArrivedMessageId }
        : {}),
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  async listAgentUnreadThreads(
    workspaceId: string,
    reader: ChatAgentReader,
  ): ReturnType<LinkedChatStore["listAgentUnreadThreads"]> {
    this.assertWorkspace(workspaceId);
    const rows: Awaited<ReturnType<LinkedChatStore["listAgentUnreadThreads"]>> = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.agentReadListUnreadThreads, {
        reader,
        pageLimit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      rows.push(...page.threads);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  async listAgentUnreadRequests(
    workspaceId: string,
    reader: ChatAgentReader,
  ): Promise<ChatAgentRequest[]> {
    this.assertWorkspace(workspaceId);
    const rows: ChatAgentRequest[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.agentReadListUnreadRequests, {
        reader,
        pageLimit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      rows.push(...page.requests);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  async listAgentRequestsPage(input: {
    workspaceId: string;
    reader: ChatAgentReader;
    channelId?: string;
    threadId?: string;
    after?: { createdAtMs: number; messageId: string };
    limit?: number;
  }): Promise<ChatsMethodResultMap[typeof CHATS_METHOD.agentReadListRequestsPage]> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.agentReadListRequestsPage, {
      reader: input.reader,
      ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.after !== undefined ? { after: input.after } : {}),
      ...(input.limit !== undefined ? { pageLimit: input.limit } : {}),
    });
  }

  async listMentionsForHandle(workspaceId: string, handle: string): Promise<ChatMention[]> {
    this.assertWorkspace(workspaceId);
    const rows: ChatMention[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.mentionsListForHandle, {
        handle,
        pageLimit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      rows.push(...page.mentions);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  async setReaction(input: {
    workspaceId: string;
    threadId: string;
    messageId: string;
    emoji: string;
    author: ChatReactionAuthor;
    replicationAuthorId?: string;
    state: "added" | "removed";
    idempotencyKey?: string;
    stageReceipt?: boolean;
  }): Promise<ChatReaction> {
    this.assertWorkspace(input.workspaceId);
    return this.request(
      CHATS_METHOD.reactionSet,
      {
        threadId: input.threadId,
        messageId: input.messageId,
        emoji: input.emoji,
        author: input.author,
        ...(input.replicationAuthorId !== undefined
          ? { replicationAuthorId: input.replicationAuthorId }
          : {}),
        state: input.state,
        ...(input.stageReceipt === true ? { stageReceipt: true as const } : {}),
      },
      {
        idempotencyKey: input.idempotencyKey ?? `reaction-${randomUUID()}`,
      },
    );
  }

  async listReactions(input: { workspaceId: string; threadId: string }): Promise<ChatReaction[]> {
    this.assertWorkspace(input.workspaceId);
    const rows: ChatReaction[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.reactionsList, {
        threadId: input.threadId,
        pageLimit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      rows.push(...page.reactions);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  async setFollow(input: {
    workspaceId: string;
    ownerUserId: string;
    replicationOwnerUserId?: string;
    targetKind: "person" | "agent" | "channel" | "thread";
    targetId: string;
    state: "following" | "unfollowed";
  }): Promise<ChatFollow> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.followsSet, {
      ownerUserId: input.ownerUserId,
      ...(input.replicationOwnerUserId !== undefined
        ? { replicationOwnerUserId: input.replicationOwnerUserId }
        : {}),
      targetKind: input.targetKind,
      targetId: input.targetId,
      state: input.state,
    });
  }

  async listFollows(input: {
    workspaceId: string;
    ownerUserId: string;
    state?: "following" | "unfollowed";
  }): Promise<ChatFollow[]> {
    this.assertWorkspace(input.workspaceId);
    return this.collectCursorPages(
      async (cursor) =>
        await this.request(CHATS_METHOD.followsList, {
          ownerUserId: input.ownerUserId,
          ...(input.state !== undefined ? { state: input.state } : {}),
          pageLimit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      (page) => page.follows,
    );
  }

  async ensureDefaultChannelFollows(input: {
    workspaceId: string;
    ownerUserId: string;
  }): Promise<void> {
    this.assertWorkspace(input.workspaceId);
    await this.request(CHATS_METHOD.followsEnsureDefaults, {
      ownerUserId: input.ownerUserId,
    });
  }

  async listPersonalFeed(input: {
    workspaceId: string;
    ownerUserId: string;
    cursor?: string;
    limit?: number;
  }): Promise<ChatFeedPage> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.feedListPersonal, {
      ownerUserId: input.ownerUserId,
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
  }

  async markPersonalFeedSeen(input: {
    workspaceId: string;
    ownerUserId: string;
    replicationOwnerUserId?: string;
    headCursor: string;
  }): Promise<ChatFeedReadState> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.feedMarkSeen, {
      ownerUserId: input.ownerUserId,
      ...(input.replicationOwnerUserId !== undefined
        ? { replicationOwnerUserId: input.replicationOwnerUserId }
        : {}),
      headCursor: input.headCursor,
    });
  }

  async saveBookmark(input: {
    workspaceId: string;
    ownerUserId: string;
    targetKind: "message" | "thread";
    targetId: string;
    mode: "live" | "snapshot";
    destinationPath: string;
  }): Promise<ChatBookmark> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.bookmarkSave, {
      ownerUserId: input.ownerUserId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      mode: input.mode,
      destinationPath: input.destinationPath,
    });
  }

  async listBookmarks(input: {
    workspaceId: string;
    ownerUserId: string;
    state?: "active" | "archived";
  }): Promise<ChatBookmark[]> {
    this.assertWorkspace(input.workspaceId);
    return this.collectCursorPages(
      async (cursor) =>
        await this.request(CHATS_METHOD.bookmarksList, {
          ownerUserId: input.ownerUserId,
          ...(input.state !== undefined ? { state: input.state } : {}),
          pageLimit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      (page) => page.bookmarks,
    );
  }

  async findBookmark(input: {
    workspaceId: string;
    ownerUserId: string;
    bookmarkId: string;
  }): Promise<ChatBookmark | null> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.bookmarkFind, {
      ownerUserId: input.ownerUserId,
      bookmarkId: input.bookmarkId,
    });
  }

  async archiveBookmark(input: {
    workspaceId: string;
    ownerUserId: string;
    bookmarkId: string;
  }): Promise<ChatBookmark> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.bookmarkArchive, {
      ownerUserId: input.ownerUserId,
      bookmarkId: input.bookmarkId,
    });
  }

  async listPendingBookmarks(input: {
    workspaceId: string;
    ownerUserId: string;
    limit?: number;
  }): Promise<ChatBookmark[]> {
    this.assertWorkspace(input.workspaceId);
    const rows: ChatBookmark[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.bookmarkListPending, {
        ownerUserId: input.ownerUserId,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        pageLimit: 200,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      rows.push(...page.bookmarks);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  async markBookmarkPending(input: {
    workspaceId: string;
    ownerUserId: string;
    bookmarkId: string;
  }): Promise<ChatBookmark> {
    this.assertWorkspace(input.workspaceId);
    return this.request(
      CHATS_METHOD.bookmarkMarkPending,
      {
        ownerUserId: input.ownerUserId,
        bookmarkId: input.bookmarkId,
      },
      {
        idempotencyKey: `${input.bookmarkId}:pending:${randomUUID()}`,
      },
    );
  }

  async markBookmarkReady(input: {
    workspaceId: string;
    ownerUserId: string;
    bookmarkId: string;
    generation: number;
    projectedAtMs?: number;
    projectionObjectId?: string;
    projectionPath?: string;
  }): Promise<ChatBookmarkTransition> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.bookmarkMarkReady, {
      ownerUserId: input.ownerUserId,
      bookmarkId: input.bookmarkId,
      generation: input.generation,
      ...(input.projectedAtMs !== undefined ? { projectedAtMs: input.projectedAtMs } : {}),
      ...(input.projectionObjectId !== undefined
        ? { projectionObjectId: input.projectionObjectId }
        : {}),
      ...(input.projectionPath !== undefined ? { projectionPath: input.projectionPath } : {}),
    });
  }

  async markBookmarkFailed(input: {
    workspaceId: string;
    ownerUserId: string;
    bookmarkId: string;
    generation: number;
    failureReason: string;
  }): Promise<ChatBookmarkTransition> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.bookmarkMarkFailed, {
      ownerUserId: input.ownerUserId,
      bookmarkId: input.bookmarkId,
      generation: input.generation,
      failureReason: input.failureReason,
    });
  }

  async retryFailedBookmark(input: {
    workspaceId: string;
    ownerUserId: string;
    bookmarkId: string;
    generation: number;
  }): Promise<ChatBookmarkTransition> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.bookmarkRetryFailed, {
      ownerUserId: input.ownerUserId,
      bookmarkId: input.bookmarkId,
      generation: input.generation,
    });
  }

  async markBookmarkStale(input: {
    workspaceId: string;
    ownerUserId: string;
    bookmarkId: string;
    generation: number;
    failureReason?: string;
  }): Promise<ChatBookmarkTransition> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.bookmarkMarkStale, {
      ownerUserId: input.ownerUserId,
      bookmarkId: input.bookmarkId,
      generation: input.generation,
      ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
    });
  }

  async getThreadProjection(input: {
    workspaceId: string;
    threadId: string;
    linkedFileAccess?: ChatProjectionFileAccess;
  }): Promise<ChatProjection> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.threadGetProjection, {
      threadId: input.threadId,
      ...(input.linkedFileAccess !== undefined ? { linkedFileAccess: input.linkedFileAccess } : {}),
    });
  }

  async recordTrigger(input: {
    workspaceId: string;
    triggerMessageId: string;
    agentId: string;
    threadId: string;
  }): Promise<boolean> {
    this.assertWorkspace(input.workspaceId);
    return (
      await this.request(CHATS_METHOD.dispatchEnqueue, {
        triggerMessageId: input.triggerMessageId,
        agentId: input.agentId,
        threadId: input.threadId,
      })
    ).enqueued;
  }

  async claimNextPending(
    workspaceId: string,
    options: { agentId: string; command?: string; logPath?: string },
  ): Promise<ChatDispatchClaim | null> {
    this.assertWorkspace(workspaceId);
    return this.request(CHATS_METHOD.dispatchClaimNextPending, {
      agentId: options.agentId,
      runId: this.createId("run"),
      ...(options.command !== undefined ? { command: options.command } : {}),
      ...(options.logPath !== undefined ? { logPath: options.logPath } : {}),
    });
  }

  async failPendingForThread(input: {
    workspaceId: string;
    threadId: string;
    agentId: string;
    reason: string;
  }): Promise<number> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.dispatchFailPendingForThread, {
      threadId: input.threadId,
      agentId: input.agentId,
      reason: input.reason,
    });
  }

  async coverDeliveredRequests(input: {
    workspaceId: string;
    runId: string;
    messageIds: string[];
  }): Promise<number> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.dispatchCoverDelivered, {
      runId: input.runId,
      messageIds: input.messageIds,
    });
  }

  async completeRun(input: { runId: string; exitCode: number }): Promise<ChatRun> {
    await this.request(CHATS_METHOD.dispatchComplete, input);
    const run = await this.getRunRecord(input.runId);
    if (run === null) {
      throw new ChatsAdapterCapabilityError(
        "The daemon acknowledged completion but did not return the run record.",
      );
    }
    return run;
  }

  async failRun(input: { runId: string; exitCode?: number; reason: string }): Promise<ChatRun> {
    await this.request(CHATS_METHOD.dispatchFail, input);
    const run = await this.getRunRecord(input.runId);
    if (run === null) {
      throw new ChatsAdapterCapabilityError(
        "The daemon acknowledged failure but did not return the run record.",
      );
    }
    return run;
  }

  async listPending(workspaceId: string): Promise<ChatDispatch[]> {
    this.assertWorkspace(workspaceId);
    return this.collectCursorPages(
      (cursor) =>
        this.request(CHATS_METHOD.dispatchListPending, {
          pageLimit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      (page) => page.dispatches,
    );
  }

  async openRuns(workspaceId: string): Promise<ChatDispatchClaim[]> {
    this.assertWorkspace(workspaceId);
    return this.collectCursorPages(
      (cursor) =>
        this.request(CHATS_METHOD.dispatchOpenRuns, {
          pageLimit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      (page) => page.claims,
    );
  }

  async markFailureHandled(runId: string): Promise<ChatRun> {
    return this.request(CHATS_METHOD.dispatchMarkFailureHandled, { runId });
  }

  async recentDispatchCount(input: {
    workspaceId: string;
    threadId: string;
    sinceMs: number;
  }): Promise<number> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.dispatchRecentCount, {
      threadId: input.threadId,
      sinceMs: input.sinceMs,
    });
  }

  async recordRunMessage(input: {
    workspaceId: string;
    messageId: string;
    runId: string;
  }): Promise<boolean> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.dispatchRecordRunMessage, {
      messageId: input.messageId,
      runId: input.runId,
    });
  }

  async listRunMessages(workspaceId: string, runId: string): Promise<string[]> {
    this.assertWorkspace(workspaceId);
    return this.collectCursorPages(
      (cursor) =>
        this.request(CHATS_METHOD.dispatchListRunMessages, {
          runId,
          pageLimit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      (page) => page.messageIds,
    );
  }

  async runIdForMessage(workspaceId: string, messageId: string): Promise<string | null> {
    this.assertWorkspace(workspaceId);
    return this.request(CHATS_METHOD.dispatchRunIdForMessage, { messageId });
  }

  async runRecordsForThread(
    workspaceId: string,
    threadId: string,
    options?: { limit?: number },
  ): Promise<Record<string, ChatRun>> {
    this.assertWorkspace(workspaceId);
    const result: Record<string, ChatRun> = Object.create(null);
    let cursor: string | undefined;
    do {
      const page = await this.request(CHATS_METHOD.dispatchRunRecordsForThread, {
        threadId,
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        pageLimit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      Object.assign(result, page.runs);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return result;
  }

  async latestRunForThread(
    workspaceId: string,
    threadId: string,
    agentId?: string,
  ): Promise<ChatRun | null> {
    this.assertWorkspace(workspaceId);
    return this.request(CHATS_METHOD.dispatchLatestRunForThread, {
      threadId,
      ...(agentId !== undefined ? { agentId } : {}),
    });
  }

  async getRunRecord(runId: string): Promise<ChatRun | null> {
    return this.request(CHATS_METHOD.dispatchGetRunRecord, { runId });
  }

  async setThreadDispatchPaused(input: {
    workspaceId: string;
    threadId: string;
    paused: boolean;
    reason?: string;
  }): Promise<ChatThreadPause> {
    this.assertWorkspace(input.workspaceId);
    return this.request(CHATS_METHOD.dispatchSetThreadPaused, {
      threadId: input.threadId,
      paused: input.paused,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
  }

  async threadDispatchPaused(workspaceId: string, threadId: string): Promise<boolean> {
    this.assertWorkspace(workspaceId);
    return this.request(CHATS_METHOD.dispatchIsThreadPaused, { threadId });
  }

  async getThreadDispatchPauseState(
    workspaceId: string,
    threadId: string,
  ): Promise<ChatThreadPause | null> {
    this.assertWorkspace(workspaceId);
    return this.request(CHATS_METHOD.dispatchGetThreadPauseState, { threadId });
  }

  async close(): Promise<void> {
    const raw = await this.requester.request(
      WORKSPACE_METHOD.close,
      {},
      { workspace: this.workspace },
    );
    decodeWorkspaceResult(WORKSPACE_METHOD.close, raw);
  }

  disposeTransport(): void {
    this.requester.closeTransport();
  }

  private assertWorkspace(workspaceId: string): void {
    if (workspaceId !== this.workspaceId) {
      throw new ChatsAdapterCapabilityError(
        `Workspace ${workspaceId} does not match this adapter's workspace.`,
      );
    }
  }

  private storeThread(thread: ChatThreadWireRecord): ChatThread {
    return {
      id: thread.threadId,
      workspaceId: thread.workspaceId,
      title: thread.title,
      createdAtMs: thread.createdAtMs,
      updatedAtMs: thread.updatedAtMs,
      lane: thread.lane,
      ...(thread.channelId !== null ? { channelId: thread.channelId } : {}),
      ...(thread.linkedObjectId !== null
        ? {
            linkedFile: {
              objectId: thread.linkedObjectId,
              linkedAtMs: thread.createdAtMs,
            },
          }
        : {}),
    };
  }

  private async collectCursorPages<TPage extends { nextCursor: string | null }, T>(
    fetchPage: (cursor: string | undefined) => Promise<TPage>,
    rows: (page: TPage) => T[],
  ): Promise<T[]> {
    const result: T[] = [];
    let cursor: string | undefined;
    do {
      const page = await fetchPage(cursor);
      result.push(...rows(page));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return result;
  }
}
