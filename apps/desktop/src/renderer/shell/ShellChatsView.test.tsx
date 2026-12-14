// @vitest-environment jsdom
import "../../testing/legendListMock";
// Collection dependencies read these observers during module evaluation.
// Preload them before tests so an unfinished import cannot clean up a later test's globals.
vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, { ResizeObserver: ObserverStub, IntersectionObserver: ObserverStub });
});
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import type { WorkspaceUiState } from "../../ipc/bridgeContract";
import { WORKSPACE, makeBridge, renderShell } from "../DesktopWorkspaceShell.testHarness";
// The shell loads Chats and the open b.md tab's read view and editor lazily.
// Load them here so their first import does not count against a test's wait.
import "../workbench/ChatsView";
import "../markdown/IncrementalMarkdownDocument";
import "../editor/MarkdownEditor";

function channel(id: string, name: string, createdAtMs: number) {
  return {
    id,
    name,
    slug: name.toLowerCase(),
    kind: "channel" as const,
    createdAtMs,
    updatedAtMs: createdAtMs,
    threadCount: 0,
    unreadCount: 0,
  };
}

function bridgeWithChannels(state: WorkspaceUiState | null) {
  const bridge = makeBridge(Promise.resolve(state));
  bridge.listChatChannels.mockResolvedValue({
    channels: [
      channel("channel-1", "General", 1_700_000_000_000),
      channel("channel-2", "random", 1_700_000_000_001),
    ],
    fileThreads: [],
  });
  Object.assign(bridge, {
    listChatChannelShares: vi.fn(async () => ({
      joined: [],
      sessionKey: null,
      relay: { state: "answered", granted: [], received: [], removed: [] },
    })),
  });
  return bridge;
}

describe("Chats in the unified sidebar and Full Chats tab", () => {
  it("opens a chat search result in About while reading a Group in Chats", async () => {
    const bridge = bridgeWithChannels(null);
    Object.assign(bridge, {
      listChatMessages: async () => ({ messages: [] }),
      markChatThreadRead: async () => {},
    });
    const user = userEvent.setup();
    renderShell(bridge);
    await user.click(await screen.findByTestId("activity-chats"));
    await user.click((await screen.findAllByTestId("chats-channel"))[0]!);
    await screen.findByTestId("chats-channel-view");
    await user.click(screen.getByTestId("activity-search"));
    await user.type(await screen.findByTestId("search-input"), "apples");
    await waitFor(() => expect(bridge.searchWorkspace).toHaveBeenCalled());
    const { searchId } = bridge.searchWorkspace.mock.calls.at(-1)![0];
    act(() =>
      bridge.emitSearchResults({
        searchId,
        entries: [
          {
            path: "notes.md",
            line: 1,
            column: 1,
            preview: "apples",
            matchStart: 0,
            matchEnd: 6,
            surface: "chat",
            threadId: "thread-1",
            title: "Grocery notes",
          },
        ],
        done: true,
        limitHit: false,
      }),
    );
    await user.click(await screen.findByTestId("search-result-row"));
    const about = await screen.findByTestId("about-rail");
    await within(about).findByText("Grocery notes");
  });

  it("returns to Posts after leaving the Group shown next to the directory", async () => {
    const bridge = bridgeWithChannels(null);
    const group = { ...channel("c", "team", 1), wireId: "wire-team" };
    bridge.listChatChannels.mockResolvedValue({ channels: [group], fileThreads: [] });
    let ended = false;
    Object.assign(bridge, {
      listChatChannelShares: async () => ({
        sessionKey: null,
        relay: { state: "answered", granted: [], received: [], removed: [] },
        joined: [
          {
            channelWireId: group.wireId,
            joined: {
              channelWireId: group.wireId,
              shareId: "share-in",
              access: "read-only",
              granterEmail: "owner@example.com",
              ended,
            },
          },
        ],
      }),
      leaveSharedChannel: async () => {
        ended = true;
      },
    });
    const user = userEvent.setup();
    renderShell(bridge);
    await user.click(await screen.findByTestId("activity-chats"));
    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-leave-shared"));
    await screen.findByTestId("chats-personal-feed");
    expect(screen.queryByTestId("chats-page-empty")).toBeNull();
  });

  it.each(["open existing", "send", "switch while sending"])(
    "keeps the chosen conversation in Chats from People: %s",
    async (action) => {
      const started = deferred<{ conversationId: string }>();
      const directStart = vi.fn(() => started.promise);
      const bridge = bridgeWithChannels(null);
      const person = { personId: "sam", name: "Sam", blocked: false };
      Object.assign(bridge, {
        directConversations: async () => ({
          available: true,
          scope: "a".repeat(64),
          viewerId: "me",
          conversations: [],
        }),
        workspaceMembers: async () => ({
          status: "ready",
          view: {
            workspaceId: WORKSPACE.workspaceId,
            workspaceName: "Work",
            viewer: { memberId: "me", role: "owner" },
            memberLevel: "edit",
            inviteLink: null,
            groupRules: null,
            people: [
              {
                memberId: "sam",
                name: "Sam",
                role: "member",
                state: "active",
                email: "sam@example.com",
                paletteSlot: 0,
                invitedAtMs: null,
                joinedAtMs: 1,
                removedAtMs: null,
              },
            ],
          },
        }),
        directStart,
        directResolve: async () => ({
          conversationId: action === "open existing" ? "conversation-sam" : null,
          person,
        }),
        directHistory: async () => ({
          conversationId: "conversation-sam",
          messages: [],
          more: false,
        }),
      });
      const user = userEvent.setup();
      renderShell(bridge);
      await user.click(await screen.findByTestId("activity-chats"));
      await user.click(await screen.findByTestId("chats-new-dm-action"));
      await screen.findByTestId("chats-dm-new");
      expect(screen.getAllByTestId(/^tab-dohc:\/\/chats/)).toHaveLength(1);
      await user.click(await screen.findByTestId("chats-dm-new-member"));
      if (action === "open existing") {
        await user.click(await screen.findByTestId("chats-dm-new-open-existing"));
      } else {
        await user.type(screen.getByTestId("chats-dm-new-composer"), "Hello{Enter}");
        await waitFor(() => expect(directStart).toHaveBeenCalledOnce());
        if (action === "switch while sending") {
          await user.click((await screen.findAllByTestId("chats-channel"))[0]!);
          await screen.findByTestId("chats-channel-view");
        }
        await act(async () => {
          started.resolve({ conversationId: "conversation-sam" });
          await started.promise;
        });
        if (action === "switch while sending") {
          expect(screen.getByTestId("chats-channel-title").textContent).toBe("General");
          return;
        }
      }
      await screen.findByTestId("chats-dm-view");
      expect(screen.getByTestId("chats-dms-section")).toBeTruthy();
      expect(screen.getAllByTestId(/^tab-dohc:\/\/chats/)).toHaveLength(1);
    },
  );

  it("keeps Files, the directory and separate Group drafts in one Chats tab", async () => {
    const bridge = bridgeWithChannels(null);
    bridge.listChatUnread = vi.fn(async () => ({
      chats: [
        {
          channelId: "channel-2",
          kind: "channel" as const,
          title: "random",
          unreadCount: 1,
          activeRun: false,
        },
      ],
    }));
    const user = userEvent.setup();
    renderShell(bridge);

    await user.click(await screen.findByTestId("activity-chats"));
    const sidePanel = await screen.findByTestId("side-panel");
    expect(within(sidePanel).getByTestId("file-tree")).toBeTruthy();
    const directory = await screen.findByTestId("chats-view");
    const channelButtons = await within(directory).findAllByTestId("chats-channel");
    expect(channelButtons).toHaveLength(2);
    await user.click(channelButtons[0]!);

    const tab = await screen.findByTestId("tab-dohc://chats");
    expect(tab.dataset.active).toBe("true");
    expect(tab.textContent).toContain("Chats");
    const channelView = await screen.findByTestId("chats-channel-view");
    expect(channelView.dataset.variant).toBe("page");
    expect(within(channelView).queryByRole("button", { name: "Back" })).toBeNull();
    fireEvent.keyDown(channelView, { key: "Escape" });
    expect(screen.getByTestId("chats-channel-view")).toBe(channelView);
    expect(bridge.listChannelThreads).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      channelId: "channel-1",
    });

    await user.type(screen.getByTestId("chats-new-thread-composer"), "General draft");
    expect(screen.getByTestId("chats-view")).toBe(directory);
    const directoryAgain = await screen.findByTestId("chats-view");
    await user.click(within(directoryAgain).getAllByTestId("chats-channel")[1]!);
    await waitFor(() => {
      expect(screen.getByTestId("chats-channel-title").textContent).toBe("random");
    });
    expect(screen.getByTestId("chats-view")).toBe(directory);
    await user.type(screen.getByTestId("chats-new-thread-composer"), "Random draft");
    await user.click(screen.getByTestId("chats-feed-link"));
    await screen.findByTestId("chats-personal-feed");
    expect(screen.getByTestId("tab-dohc://chats").textContent).toContain("Chats");
    await user.click(within(screen.getByTestId("chats-view")).getAllByTestId("chats-channel")[0]!);
    await waitFor(() =>
      expect((screen.getByTestId("chats-new-thread-composer") as HTMLTextAreaElement).value).toBe(
        "General draft",
      ),
    );
    await user.click(within(directory).getAllByTestId("chats-channel")[1]!);
    await waitFor(() =>
      expect((screen.getByTestId("chats-new-thread-composer") as HTMLTextAreaElement).value).toBe(
        "Random draft",
      ),
    );
    expect(screen.getAllByTestId(/^tab-dohc:\/\/chats/)).toHaveLength(1);

    await user.click(screen.getByTestId("activity-chat-list"));
    const row = await within(sidePanel).findByTestId("explorer-chat-row");
    fireEvent.contextMenu(row);
    await user.click(await screen.findByRole("menuitem", { name: "Open beside" }));
    await screen.findByTestId("chats-personal-feed");
    const moved = await screen.findByTestId("chats-new-thread-composer");
    expect((moved as HTMLTextAreaElement).value).toBe("Random draft");
    expect(screen.getByTestId("chats-channel-view").dataset.variant).toBe("panel");
  });
});
