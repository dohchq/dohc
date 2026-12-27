import "../../testing/legendListMock";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import type {
  ChannelThreadRecord,
  ChatChannelRecord,
  ChatMessageRecord,
} from "../../ipc/bridgeContract";

const NOW = 1_700_000_000_000;

// Locally created channels use their own id as the wire identity.
export function channel(overrides: Partial<ChatChannelRecord> = {}): ChatChannelRecord {
  const id = overrides.id ?? "channel-1";
  return {
    id,
    name: "general",
    slug: "general",
    kind: "channel",
    createdAtMs: NOW,
    updatedAtMs: NOW,
    threadCount: 0,
    unreadCount: 0,
    wireId: id,
    ...overrides,
  };
}

export function thread(overrides: Partial<ChannelThreadRecord> = {}): ChannelThreadRecord {
  return {
    id: "thread-1",
    title: "Should we ship on Friday?",
    createdAtMs: NOW,
    updatedAtMs: NOW,
    channelId: "channel-1",
    messageCount: 1,
    lastReadSequence: 1,
    unreadCount: 0,
    ...overrides,
  };
}

export function message(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    presentation: { group: "fixture", hue: null, self: false },
    id: "message-1",
    threadId: "thread-1",
    authorKind: "human",
    authorDisplayName: "You",
    body: "Should we ship on Friday?",
    createdAtMs: NOW,
    ...overrides,
  };
}

export const bridgeMock = {
  listWorkspaceHeadings: vi.fn(),
  getDroppedFilePaths: vi.fn(),
  detectAgentTools: vi.fn(),
  listChatChannels: vi.fn(),
  listChatUnread: vi.fn(),
  revokeRelayShare: vi.fn(),
  createChatChannel: vi.fn(),
  listChannelThreads: vi.fn(),
  startChannelThread: vi.fn(),
  listChatMessages: vi.fn(),
  getChatThreadRevision: vi.fn(),
  listChatThreadDecisions: vi.fn(),
  listChatThreadAttachments: vi.fn(),
  chatRunRecordsForThread: vi.fn(),
  sendChatMessage: vi.fn(),
  makeWorkReference: vi.fn(),
  resolveChatDecision: vi.fn(),
  markChatThreadRead: vi.fn(),
  setChatArchived: vi.fn(),
  getUserSettings: vi.fn(),
  setUserSettings: vi.fn(),
  orderAgents: vi.fn(),
  listChatReactions: vi.fn(),
  setChatReaction: vi.fn(),
  deleteMessage: vi.fn(),
  chatDispatchStateForThread: vi.fn(),
  stopAgentRun: vi.fn(),
  resumeThreadDispatch: vi.fn(),
  retryStoppedRun: vi.fn(),
  readChatDispatchPaused: vi.fn(),
  setChatDispatchPaused: vi.fn(),
  onChatDispatchPaused: vi.fn(),
  readAgentThreadLines: vi.fn(),
  onAgentThreadLines: vi.fn(),
  openAgentThread: vi.fn(),
  // The file rail's Chats, for tests that mount it beside this view.
  listFileChats: vi.fn(),
  onWorkspaceActivity: vi.fn(),
  onCloudSessionChanged: vi.fn(),
  cloudStatus: vi.fn(),
};

Element.prototype.scrollIntoView = vi.fn();

// Main pushes each pause or resume of agent dispatch to every window.
const chatDispatchPausedCallbacks = new Set<(event: { paused: boolean }) => void>();

beforeEach(() => {
  chatDispatchPausedCallbacks.clear();
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.onWorkspaceActivity.mockReturnValue(() => {});
  bridgeMock.onCloudSessionChanged.mockReturnValue(() => {});
  bridgeMock.onAgentThreadLines.mockReturnValue(() => {});
  bridgeMock.cloudStatus.mockResolvedValue({ connected: false, settled: true });
  bridgeMock.detectAgentTools.mockResolvedValue({ workingDirectory: "/workspace", tools: [] });
  bridgeMock.listChatChannels.mockResolvedValue({
    channels: [channel()],
    fileThreads: [],
  });
  bridgeMock.listChatUnread.mockResolvedValue({ chats: [] });
  bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [] });
  bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 0 });
  bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [] });
  bridgeMock.listChatThreadAttachments.mockResolvedValue({ attachments: [] });
  bridgeMock.chatRunRecordsForThread.mockResolvedValue({ runs: {} });
  bridgeMock.listFileChats.mockResolvedValue({ fileObjectId: "object-1", threads: [] });
  bridgeMock.chatDispatchStateForThread.mockResolvedValue({
    liveRunId: null,
    liveTriggerMessageId: null,
    pendingCount: 0,
    paused: false,
  });
  bridgeMock.stopAgentRun.mockResolvedValue(undefined);
  bridgeMock.readChatDispatchPaused.mockResolvedValue({ paused: false });
  bridgeMock.onChatDispatchPaused.mockImplementation(
    (listener: (event: { paused: boolean }) => void) => {
      chatDispatchPausedCallbacks.add(listener);
      return () => chatDispatchPausedCallbacks.delete(listener);
    },
  );
  bridgeMock.setChatDispatchPaused.mockImplementation(async ({ paused }: { paused: boolean }) => {
    for (const callback of [...chatDispatchPausedCallbacks]) callback({ paused });
  });
  // No agent thread holds a forwarded message until a test says one does.
  bridgeMock.readAgentThreadLines.mockImplementation(
    async ({ workspaceId }: { workspaceId: string }) => ({ workspaceId, revision: 0, lines: [] }),
  );
  bridgeMock.openAgentThread.mockResolvedValue(undefined);
  bridgeMock.resumeThreadDispatch.mockResolvedValue(undefined);
  bridgeMock.retryStoppedRun.mockResolvedValue({ queued: true });
  bridgeMock.markChatThreadRead.mockResolvedValue({
    lastReadSequence: 1,
    revision: 1,
  });
  bridgeMock.listChatReactions.mockResolvedValue({
    reactions: [],
    viewerAuthorId: "you@example.com",
  });
  bridgeMock.setChatReaction.mockResolvedValue({
    reaction: {
      reactionId: "r1",
      messageId: "message-1",
      threadId: "thread-1",
      emoji: "👍",
      authorId: "you@example.com",
      authorKind: "human",
      authorDisplayName: "you@example.com",
      state: "added",
    },
    viewerAuthorId: "you@example.com",
  });
  vi.stubGlobal("dohcDesktop", { ...bridgeMock });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
