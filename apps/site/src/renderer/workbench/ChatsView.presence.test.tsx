import "../../../../desktop/src/testing/legendListMock";
// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatChannelRecord,
  ChannelThreadRecord,
  PresenceScopeInput,
} from "../../../../desktop/src/ipc/bridgeContract";
import type { ChatPresenceCollaboration } from "../../../../desktop/src/renderer/collab/chatCollaboration";
import { ChatsView as ProductionChatsView } from "./ChatsView";
import { ReactionStoreProvider } from "../../../../desktop/src/renderer/workbench/reactionStore";
import { PendingSendsProvider } from "../../../../desktop/src/renderer/workbench/pendingSends";
import { WorkspaceSessionProvider } from "../../../../desktop/src/renderer/workspace/workspaceSession";
import type { PresenceSnapshot } from "../../../../desktop/src/renderer/collab/presenceChannel";

type TestChatsViewProps = Parameters<typeof ProductionChatsView>[0];

function ChatsView(props: TestChatsViewProps) {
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

const NOW = 1_700_000_000_000;

const channelRecord: ChatChannelRecord = {
  id: "channel-1",
  name: "general",
  slug: "general",
  kind: "channel",
  createdAtMs: NOW,
  updatedAtMs: NOW,
  threadCount: 1,
  unreadCount: 0,
};

const threadRecord: ChannelThreadRecord = {
  id: "thread-1",
  title: "Ship on Friday?",
  createdAtMs: NOW,
  updatedAtMs: NOW,
  channelId: "channel-1",
  messageCount: 1,
  lastReadSequence: 1,
  unreadCount: 0,
};

const bridgeMock = {
  readChatDispatchPaused: vi.fn(),
  onChatDispatchPaused: vi.fn(),
  listChatChannels: vi.fn(),
  listChatUnread: vi.fn(),
  listChannelThreads: vi.fn(),
  listChatMessages: vi.fn(),
  listChatThreadDecisions: vi.fn(),
  listChatThreadAttachments: vi.fn(),
  chatRunRecordsForThread: vi.fn(),
  markChatThreadRead: vi.fn(),
  listChatReactions: vi.fn(),
  sendChatMessage: vi.fn(),
  // Shared-channel surface: ChatsView loads share state on mount, so
  // the presence tests must stub it even though they exercise a solo view.
  listChatChannelShares: vi.fn(),
  onCloudSessionChanged: vi.fn(),
  cloudStatus: vi.fn(),
  shareChatChannel: vi.fn(),
  joinSharedChannel: vi.fn(),
  leaveSharedChannel: vi.fn(),
  revokeRelayShare: vi.fn(),
  createChatChannel: vi.fn(),
  startChannelThread: vi.fn(),
  setChatReaction: vi.fn(),
  onWorkspaceActivity: vi.fn(),
};

Element.prototype.scrollIntoView = vi.fn();

beforeEach(() => {
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.listChatChannels.mockResolvedValue({ channels: [channelRecord], fileThreads: [] });
  bridgeMock.listChannelThreads.mockResolvedValue({ threads: [threadRecord] });
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [] });
  bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [] });
  bridgeMock.listChatThreadAttachments.mockResolvedValue({ attachments: [] });
  bridgeMock.chatRunRecordsForThread.mockResolvedValue({ runs: {} });
  bridgeMock.onWorkspaceActivity.mockReturnValue(() => undefined);
  bridgeMock.readChatDispatchPaused.mockResolvedValue({ paused: false });
  bridgeMock.onChatDispatchPaused.mockReturnValue(() => undefined);
  bridgeMock.onCloudSessionChanged.mockReturnValue(() => undefined);
  bridgeMock.cloudStatus.mockResolvedValue({ connected: false, settled: true });
  bridgeMock.markChatThreadRead.mockResolvedValue({ lastReadSequence: 1, revision: 1 });
  bridgeMock.listChatReactions.mockResolvedValue({ reactions: [], viewerAuthorId: "you" });
  bridgeMock.listChatUnread.mockResolvedValue({ chats: [] });
  // Solo/dormant default: no grants, nothing received, nothing joined — the
  // share load resolves so the overview reaches its ready state.
  bridgeMock.listChatChannelShares.mockResolvedValue({
    joined: [],
    sessionKey: "session-a",
    relay: { state: "answered" as const, granted: [], received: [], removed: [] },
  });
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// A collaboration that records every scope its factory is asked for, and tags
// each publish with the scope it went out on — so a test can assert which relay
// presence scope (workspace vs share) a conversation lands in, and prove the
// memoized transport is only rebuilt on a real scope switch.
// onLeave (optional) fires synchronously when the presence transport's
// leave() is invoked — used to pin ordering against another async call.
function recordingCollab(onLeave?: (topic: string) => void) {
  const calls: PresenceScopeInput[] = [];
  const publishes: { scope: PresenceScopeInput; topic: string }[] = [];
  const leaves: { scope: PresenceScopeInput; topic: string }[] = [];
  const collaboration: ChatPresenceCollaboration = {
    transportForScope: (scope) => {
      calls.push(scope);
      return {
        async publish({ topic }) {
          publishes.push({ scope, topic });
          return { version: 0, peers: [] };
        },
        async leave({ topic }) {
          leaves.push({ scope, topic });
          onLeave?.(topic);
        },
        poll: ({ signal }) =>
          new Promise<PresenceSnapshot>((resolve) => {
            if (signal.aborted) return resolve({ version: 0, peers: [] });
            signal.addEventListener("abort", () => resolve({ version: 0, peers: [] }), {
              once: true,
            });
          }),
      };
    },
    clientId: "me",
    displayName: "Me",
  };
  return { collaboration, calls, publishes, leaves };
}

function scopeKey(scope: PresenceScopeInput): string {
  return scope.kind === "share" ? `share:${scope.shareId}` : `ws:${scope.workspaceId}`;
}

describe("ChatsView presence scope selection (participant vs owner)", () => {
  const ownedChannel: ChatChannelRecord = {
    id: "channel-owned",
    name: "owned",
    slug: "owned",
    kind: "channel",
    createdAtMs: NOW,
    updatedAtMs: NOW,
    threadCount: 0,
    unreadCount: 0,
    // A plain/owned channel: its local id and cross-machine wire id agree here.
    wireId: "wire-owned",
  };
  const joinedChannel: ChatChannelRecord = {
    id: "channel-joined",
    name: "joined",
    slug: "joined",
    kind: "channel",
    createdAtMs: NOW,
    updatedAtMs: NOW,
    threadCount: 0,
    unreadCount: 0,
    // Shared TO this account: the participant's local id ("channel-joined")
    // differs from the owner's, but the wire id is shared across machines.
    wireId: "wire-joined",
  };

  async function openChannelById(
    user: ReturnType<typeof userEvent.setup>,
    channelId: string,
  ): Promise<void> {
    const buttons = await screen.findAllByTestId("chats-channel");
    const target = buttons.find((b) => b.getAttribute("data-channel-id") === channelId);
    if (!target) throw new Error(`no channel button for ${channelId}`);
    await user.click(target);
    await screen.findByTestId("chats-channel-view");
  }

  it("uses SHARE scope + wire-id topic for a joined channel and WORKSPACE scope for a plain one, rebuilding the transport only on the switch", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [ownedChannel, joinedChannel],
      fileThreads: [],
    });
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
    bridgeMock.listChatChannelShares.mockResolvedValue({
      joined: [
        {
          channelWireId: "wire-joined",
          joined: {
            shareId: "share-1",
            channelWireId: "wire-joined",
            access: "read-write",
            granterEmail: null,
            ended: false,
          },
        },
      ],
      sessionKey: "session-a",
      relay: { state: "answered" as const, granted: [], received: [], removed: [] },
    });
    const rec = recordingCollab();
    const user = userEvent.setup();
    render(
      <ChatsView
        workspaceId="workspace-a"
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
        collaboration={rec.collaboration}
      />,
    );

    await openChannelById(user, "channel-joined");
    await waitFor(() => expect(rec.publishes.some((p) => p.topic === "wire-joined")).toBe(true));
    expect(rec.publishes.find((p) => p.topic === "wire-joined")?.scope).toEqual({
      kind: "share",
      workspaceId: "workspace-a",
      shareId: "share-1",
    });

    await user.click(screen.getByTestId("chats-channel-back"));
    await openChannelById(user, "channel-owned");
    await waitFor(() => expect(rec.publishes.some((p) => p.topic === "wire-owned")).toBe(true));
    expect(rec.publishes.find((p) => p.topic === "wire-owned")?.scope).toEqual({
      kind: "workspace",
      workspaceId: "workspace-a",
    });

    // The memoized transport is rebuilt only when the scope actually changes:
    // no two consecutive factory calls share a scope identity (no per-render
    // churn), and both the share and workspace scopes were exercised.
    const keys = rec.calls.map(scopeKey);
    for (let i = 1; i < keys.length; i += 1) {
      expect(keys[i]).not.toBe(keys[i - 1]);
    }
    expect(keys).toContain("share:share-1");
    expect(keys).toContain("ws:workspace-a");
  });
});

describe("ChatsView presence scope gating (loaded share state)", () => {
  const ownedChannel: ChatChannelRecord = {
    id: "channel-owned",
    name: "owned",
    slug: "owned",
    kind: "channel",
    createdAtMs: NOW,
    updatedAtMs: NOW,
    threadCount: 0,
    unreadCount: 0,
    wireId: "wire-owned",
  };

  async function openChannelById(
    user: ReturnType<typeof userEvent.setup>,
    channelId: string,
  ): Promise<void> {
    const buttons = await screen.findAllByTestId("chats-channel");
    const target = buttons.find((b) => b.getAttribute("data-channel-id") === channelId);
    if (!target) throw new Error(`no channel button for ${channelId}`);
    await user.click(target);
    await screen.findByTestId("chats-channel-view");
  }

  it("a workspace switch never publishes the old channel under the new workspace's scope", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [ownedChannel], fileThreads: [] });
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
    const rec = recordingCollab();
    const user = userEvent.setup();
    const view = render(
      <ChatsView
        workspaceId="workspace-a"
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
        collaboration={rec.collaboration}
      />,
    );
    await openChannelById(user, "channel-owned");
    await waitFor(() =>
      expect(
        rec.publishes.some(
          (p) => p.topic === "wire-owned" && scopeKey(p.scope) === "ws:workspace-a",
        ),
      ).toBe(true),
    );
    // Switch workspaces. The stale-nav render still points at workspace-a's
    // channel while workspaceId is already workspace-b — the gate keeps presence
    // dormant, so wire-owned is never published under a workspace-b scope.
    view.rerender(
      <ChatsView
        workspaceId="workspace-b"
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
        collaboration={rec.collaboration}
      />,
    );
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(
      rec.publishes.some((p) => p.topic === "wire-owned" && scopeKey(p.scope) === "ws:workspace-b"),
    ).toBe(false);
  });
});
