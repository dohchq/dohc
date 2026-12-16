import "../../testing/legendListMock";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import type {
  AgentThreadLine,
  AgentThreadLinesEvent,
  ChannelThreadRecord,
  ChatChannelRecord,
  ChatMessageRecord,
  FileChatThreadRecord,
} from "../../ipc/bridgeContract";
import { ChatsView as ProductionChatsView } from "./ChatsView";
import { ReactionStoreProvider } from "./reactionStore";
import { PendingSendsProvider } from "./pendingSends";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";

type TestChatsViewProps = Parameters<typeof ProductionChatsView>[0];

// The workspace shell provides the session and the reaction store in production.
export function ChatsView(props: TestChatsViewProps) {
  return (
    <WorkspaceSessionProvider workspaceId={props.workspaceId}>
      <ReactionStoreProvider workspaceId={props.workspaceId}>
        <PendingSendsProvider workspaceId={props.workspaceId}>
          <ProductionChatsView {...props} />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}

// Chats view: fast, natural chat. The channel composer sends on Enter with
// no title prompt, unread badges derive from the store's read cursors, and
// the Files grouping cross-links to the file rail.

export const NOW = 1_700_000_000_000;

// Production shape: every channel main lists carries a wire identity — a
// locally created one gets its own id (see createChatChannel in main.ts). A
// fixture without one takes channelIsLocked's no-wire-id early-out and never
// exercises the joined lane at all, so it is opt-IN here, not the default.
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

export function openingPreview(
  overrides: Partial<NonNullable<ChannelThreadRecord["openingMessage"]>> = {},
): NonNullable<ChannelThreadRecord["openingMessage"]> {
  return {
    presentation: { group: "fixture", hue: null, self: false },
    id: "message-1",
    authorKind: "human",
    authorDisplayName: "You",
    bodySnippet: "Should we ship on Friday?",
    createdAtMs: NOW,
    reactions: [],
    ...overrides,
  };
}

export function personalFeedItem(body: string, id: string) {
  return {
    message: message({ id, body }),
    thread: thread(),
    channel: {
      id: "channel-1",
      name: "general",
      slug: "general",
      kind: "channel" as const,
    },
    reactions: [],
    matchedBy: ["channel" as const],
  };
}

export const fileThread: FileChatThreadRecord = {
  id: "thread-file-1",
  title: "Naming discussion",
  createdAtMs: NOW,
  updatedAtMs: NOW,
  path: "notes/topic.md",
};

export const bridgeMock = {
  getDroppedFilePaths: vi.fn(),
  detectAgentTools: vi.fn(),
  listChatChannels: vi.fn(),
  listChatUnread: vi.fn(),
  listChatChannelShares: vi.fn(),
  listJoinedSharedChannels: vi.fn(),
  shareChatChannel: vi.fn(),
  joinSharedChannel: vi.fn(),
  leaveSharedChannel: vi.fn(),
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
  directConversations: vi.fn(),
  directHistory: vi.fn(),
  directResolve: vi.fn(),
  directStart: vi.fn(),
  directSend: vi.fn(),
  directUploadAttachment: vi.fn(),
  directDeleteStagedAttachment: vi.fn(),
  directDownloadAttachment: vi.fn(),
  directDeleteAttachment: vi.fn(),
  directMarkRead: vi.fn(),
  directBlock: vi.fn(),
  onDirectChanged: vi.fn(),
  workspaceMembers: vi.fn(),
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
  listChatBookmarks: vi.fn(),
  saveChatBookmark: vi.fn(),
  archiveChatBookmark: vi.fn(),
  listChatFollows: vi.fn(),
  setChatFollow: vi.fn(),
  listPersonalChatFeed: vi.fn(),
  markPersonalChatFeedSeen: vi.fn(),
  // The file rail's Chats, for tests that mount it beside this view.
  listFileChats: vi.fn(),
  onWorkspaceActivity: vi.fn(),
  onCloudSessionChanged: vi.fn(),
  cloudStatus: vi.fn(),
};

Element.prototype.scrollIntoView = vi.fn();

function scopeJoinedLane(
  rows: readonly unknown[],
  channelWireIds: readonly string[],
  receivedWireIds: readonly string[] = [],
): Array<{ channelWireId: string; joined: unknown }> {
  const byWire = new Map(
    rows.map((row) => [(row as { channelWireId: string }).channelWireId, row]),
  );
  const named = new Set([...channelWireIds, ...receivedWireIds]);
  return [...named].map((channelWireId) => ({
    channelWireId,
    joined: byWire.get(channelWireId) ?? null,
  }));
}

export function shareListing(
  rows: {
    granted?: unknown[];
    received?: unknown[];
    removed?: string[];
    joined?: unknown[];
    // Answer for exactly these wire ids, whatever the caller named. It models
    // main and the renderer disagreeing about the scope, which is the only
    // condition under which a shown channel goes unanswered — and therefore
    // the only way to observe channelIsLocked's fail-closed rule from outside.
    answerOnly?: string[];
    sessionKey?: string | null;
  } = {},
) {
  return {
    joined: rows.joined ?? [],
    ...(rows.answerOnly ? { answerOnly: rows.answerOnly } : {}),
    sessionKey: rows.sessionKey !== undefined ? rows.sessionKey : "session-a",
    relay: {
      state: "answered" as const,
      granted: rows.granted ?? [],
      received: rows.received ?? [],
      removed: rows.removed ?? [],
    },
  };
}

export const workspaceActivityCallbacks = new Set<
  (event: { workspaceId: string; summaryChanged?: boolean }) => void
>();
// Main pushes each pause or resume of agent dispatch to every window.
export const chatDispatchPausedCallbacks = new Set<(event: { paused: boolean }) => void>();

// Main pushes what each agent thread is doing with its last forwarded message.
const agentThreadLinesCallbacks = new Set<(event: AgentThreadLinesEvent) => void>();
let agentThreadLinesRevision = 0;

export function emitAgentThreadLines(lines: AgentThreadLine[], workspaceId = "workspace-a") {
  agentThreadLinesRevision += 1;
  const event = { workspaceId, revision: agentThreadLinesRevision, lines };
  for (const callback of [...agentThreadLinesCallbacks]) callback(event);
}

export function emitWorkspaceActivity(
  workspaceId = "workspace-a",
  extra?: { summaryChanged?: boolean },
) {
  for (const callback of [...workspaceActivityCallbacks]) callback({ workspaceId, ...extra });
}

const cloudSessionCallbacks = new Set<
  (event: { sessionKey: string | null; phase: "changing" | "ready" }) => void
>();

// Most tests model a whole transition with one event; "changing" is the
// default because for a changed key both phases behave the same, and a
// same-key test must say "ready" explicitly to ask for the revalidation.
export function emitCloudSessionChanged(
  sessionKey: string | null,
  phase: "changing" | "ready" = "changing",
) {
  for (const callback of [...cloudSessionCallbacks]) callback({ sessionKey, phase });
}

beforeEach(() => {
  workspaceActivityCallbacks.clear();
  chatDispatchPausedCallbacks.clear();
  agentThreadLinesCallbacks.clear();
  cloudSessionCallbacks.clear();
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.onWorkspaceActivity.mockImplementation(
    (callback: (event: { workspaceId: string }) => void) => {
      workspaceActivityCallbacks.add(callback);
      return () => {
        workspaceActivityCallbacks.delete(callback);
      };
    },
  );
  bridgeMock.onCloudSessionChanged.mockImplementation(
    (callback: (event: { sessionKey: string | null; phase: "changing" | "ready" }) => void) => {
      cloudSessionCallbacks.add(callback);
      return () => {
        cloudSessionCallbacks.delete(callback);
      };
    },
  );
  bridgeMock.cloudStatus.mockResolvedValue({ connected: false, settled: true });
  bridgeMock.detectAgentTools.mockResolvedValue({ workingDirectory: "/workspace", tools: [] });
  bridgeMock.listChatChannels.mockResolvedValue({
    channels: [channel()],
    fileThreads: [],
  });
  bridgeMock.listChatUnread.mockResolvedValue({ chats: [] });
  bridgeMock.listChatChannelShares.mockResolvedValue(shareListing());
  bridgeMock.listJoinedSharedChannels.mockResolvedValue({ joined: [] });
  bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [] });
  bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 0 });
  bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [] });
  bridgeMock.listChatThreadAttachments.mockResolvedValue({ attachments: [] });
  bridgeMock.chatRunRecordsForThread.mockResolvedValue({ runs: {} });
  bridgeMock.listChatBookmarks.mockResolvedValue({ bookmarks: [] });
  bridgeMock.saveChatBookmark.mockResolvedValue({
    bookmark: {
      bookmarkId: "bookmark-1",
      targetKind: "thread",
      targetId: "thread-1",
      threadId: "thread-1",
      mode: "live",
      destinationPath: "Bookmarks/Chats/Friday--thread-1.md",
      state: "active",
      projectionState: "ready",
      generation: 1,
      createdAtMs: NOW,
      updatedAtMs: NOW,
    },
  });
  bridgeMock.archiveChatBookmark.mockResolvedValue({
    bookmark: {
      bookmarkId: "bookmark-1",
      targetKind: "thread",
      targetId: "thread-1",
      threadId: "thread-1",
      mode: "live",
      destinationPath: "Bookmarks/Chats/Friday--thread-1.md",
      state: "archived",
      projectionState: "ready",
      generation: 1,
      createdAtMs: NOW,
      updatedAtMs: NOW,
    },
  });
  bridgeMock.listChatFollows.mockResolvedValue({ follows: [] });
  bridgeMock.setChatFollow.mockImplementation(
    (input: {
      target:
        | { kind: "channel"; channelId: string }
        | { kind: "thread"; threadId: string }
        | { kind: "author"; threadId: string; messageId: string };
      state: "following" | "unfollowed";
    }) =>
      Promise.resolve({
        follow: {
          targetKind:
            input.target.kind === "channel"
              ? "channel"
              : input.target.kind === "thread"
                ? "thread"
                : "person",
          targetId:
            input.target.kind === "channel"
              ? "wire-1"
              : input.target.kind === "thread"
                ? input.target.threadId
                : "user-alice",
          state: input.state,
          updatedAtMs: NOW,
        },
      }),
  );
  bridgeMock.listPersonalChatFeed.mockResolvedValue({ items: [] });
  bridgeMock.listFileChats.mockResolvedValue({ fileObjectId: "object-1", threads: [] });
  bridgeMock.markPersonalChatFeedSeen.mockResolvedValue({
    readState: {
      lastSeenCreatedAtMs: NOW,
      lastSeenMessageId: "message-1",
      updatedAtMs: NOW,
    },
  });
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
  bridgeMock.onAgentThreadLines.mockImplementation(
    (listener: (event: AgentThreadLinesEvent) => void) => {
      agentThreadLinesCallbacks.add(listener);
      return () => agentThreadLinesCallbacks.delete(listener);
    },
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
  // Signed out by default: Chats shows no People section.
  bridgeMock.directConversations.mockResolvedValue({ available: false });
  bridgeMock.onDirectChanged.mockImplementation(() => () => undefined);
  // main scopes the joined lane to what the caller named; so does this. The
  // underlying mocks still record every call, so payload assertions and
  // mockImplementation stay exactly as they were.
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    listChatChannelShares: async (payload: { workspaceId: string; channelWireIds: string[] }) => {
      const listing = await bridgeMock.listChatChannelShares(payload);
      if (!listing || !Array.isArray(listing.joined)) return listing;
      const received = listing.relay?.state === "answered" ? (listing.relay.received ?? []) : [];
      return {
        ...listing,
        joined: listing.answerOnly
          ? scopeJoinedLane(listing.joined, listing.answerOnly)
          : scopeJoinedLane(
              listing.joined,
              payload.channelWireIds,
              received.map((row: { channelWireId: string }) => row.channelWireId),
            ),
      };
    },
    listJoinedSharedChannels: async (payload: {
      workspaceId: string;
      channelWireIds: string[];
    }) => {
      const listing = await bridgeMock.listJoinedSharedChannels(payload);
      if (!listing || !Array.isArray(listing.joined)) return listing;
      return {
        ...listing,
        joined: scopeJoinedLane(listing.joined, payload.channelWireIds),
      };
    },
  });
});

afterEach(() => {
  cleanup();
  workspaceActivityCallbacks.clear();
  cloudSessionCallbacks.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

type ExtraProps = Partial<Parameters<typeof ChatsView>[0]>;

export function navigatorView(readRevision: number, extra: ExtraProps = {}) {
  return (
    <ChatsView
      workspaceId="workspace-a"
      onOpenFileChat={vi.fn()}
      onError={vi.fn<TestChatsViewProps["onError"]>()}
      readRevision={readRevision}
      {...extra}
    />
  );
}

export function renderView(
  onOpenFileChat = vi.fn(),
  onError = vi.fn<TestChatsViewProps["onError"]>(),
  extra: ExtraProps = {},
) {
  const view = (props: ExtraProps) => (
    <ChatsView
      workspaceId="workspace-a"
      onOpenFileChat={onOpenFileChat}
      onError={onError}
      {...props}
    />
  );
  const { unmount, rerender } = render(view(extra));
  return { onOpenFileChat, onError, unmount, rerender: (next: ExtraProps) => rerender(view(next)) };
}

export const mentionRoster = [
  {
    id: "agent:default",
    kind: "agent" as const,
    handle: "Nova",
    label: "Nova",
    description: "your agent",
  },
  { id: "user:you", kind: "user" as const, handle: "you", label: "You", description: "you" },
];
