import "../../testing/legendListMock";
// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { CHATS_TAB_PATH } from "./workbenchState";
import { bridgeMock, channel, renderView, shareListing } from "./ChatsView.testHarness";

function signedIn() {
  bridgeMock.directConversations.mockResolvedValue({
    available: true,
    viewerId: "me",
    scope: "a".repeat(64),
    conversations: [],
  });
}

const withArchived = {
  ...DEFAULT_USER_SETTINGS,
  sidebar: { ...DEFAULT_USER_SETTINGS.sidebar, archivedChats: { "workspace-a": ["channel-trip"] } },
};

describe("Posts in a tab", () => {
  it("starts a Group and a message, and lists Archived with Unarchive, with no Chats list open", async () => {
    const user = userEvent.setup();
    signedIn();
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel(), channel({ id: "channel-trip", name: "trip", slug: "trip" })],
      fileThreads: [],
    });
    bridgeMock.setChatArchived.mockResolvedValue({ settings: DEFAULT_USER_SETTINGS });
    // New message's member list stays loading; this test only follows the door.
    bridgeMock.workspaceMembers.mockReturnValue(new Promise(() => {}));
    const onNavCommand = vi.fn();
    renderView(vi.fn(), vi.fn(), { variant: "page", userSettings: withArchived, onNavCommand });

    const feed = await screen.findByTestId("chats-personal-feed");
    expect(screen.queryByTestId("chats-view")).toBeNull();

    await user.click(within(feed).getByRole("button", { name: "New Group" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    await user.keyboard("{Escape}");

    const archived = await within(feed).findByTestId("chats-feed-archived");
    expect(archived.getAttribute("aria-expanded")).toBe("false");
    await user.click(archived);
    const trip = within(screen.getByTestId("chats-archived-list")).getByTestId("chats-channel");
    expect(within(trip).getByTestId("chats-channel-name").textContent).toBe("trip");

    fireEvent.contextMenu(trip, { clientX: 40, clientY: 200 });
    await user.click(screen.getByTestId("chat-row-menu-unarchive"));
    await waitFor(() =>
      expect(bridgeMock.setChatArchived).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "workspace-a",
        channelId: "channel-trip",
        state: "active",
      }),
    );

    await user.click(within(feed).getByRole("button", { name: "New message" }));
    expect(onNavCommand).toHaveBeenLastCalledWith({ level: "direct-new" });
    await waitFor(() => expect(screen.queryByTestId("chats-personal-feed")).toBeNull());
  });

  it("offers neither New Group nor New message where the membership cannot start them", async () => {
    signedIn();
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      joinedWorkspace: { createsGroups: false, ended: true },
    });
    const feed = await screen.findByTestId("chats-personal-feed");
    expect(within(feed).queryByTestId("chats-feed-new-group")).toBeNull();
    expect(within(feed).queryByTestId("chats-feed-new-message")).toBeNull();
    expect(within(feed).queryByTestId("chats-feed-archived")).toBeNull();
  });

  it("hydrates a partial Group stub via local-only read and opens complete new-Group seeds immediately", async () => {
    signedIn();
    const general = channel();
    const bothGroup = channel({
      id: "channel-both",
      name: "Launch",
      slug: "launch",
      type: "both",
      wireId: "wire-launch",
    });
    // Full relay refresh hangs; localOnly returns immediately.
    bridgeMock.listChatChannels.mockImplementation((input: { localOnly?: boolean }) =>
      input.localOnly
        ? Promise.resolve({ channels: [general, bothGroup], fileThreads: [] })
        : new Promise(() => {}),
    );
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
    const first = renderView(vi.fn(), vi.fn(), {
      variant: "page",
      cachedOverview: {
        workspaceId: "workspace-a",
        channels: [general],
        fileThreads: [],
        readAt: 1,
        shares: null,
        shareReadFailure: null,
      },
      initialNav: {
        level: "channel",
        channel: {
          id: "channel-both",
          kind: "channel",
          name: "Launch",
          slug: "Launch",
          unreadCount: 0,
          createdAtMs: 0,
          updatedAtMs: 0,
          threadCount: 0,
        },
      },
    });

    expect(await screen.findByTestId("chats-group-lane-chat")).toBeTruthy();
    expect(screen.getByTestId("chats-group-lane-posts")).toBeTruthy();
    expect(bridgeMock.listChatChannels).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      localOnly: true,
    });
    first.unmount();

    // A complete newly-created Group opens immediately without waiting for any list read.
    bridgeMock.listChatChannels.mockClear();
    bridgeMock.listChatChannels.mockImplementation(() => new Promise(() => {}));
    const second = renderView(vi.fn(), vi.fn(), {
      variant: "page",
      cachedOverview: {
        workspaceId: "workspace-a",
        channels: [general],
        fileThreads: [],
        readAt: 1,
        shares: null,
        shareReadFailure: null,
      },
      initialNav: { level: "channel", channel: bothGroup },
    });
    expect(await screen.findByTestId("chats-group-lane-chat")).toBeTruthy();
    expect(bridgeMock.listChatChannels).not.toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      localOnly: true,
    });
    second.unmount();

    // Fresh Explorer session with NO cachedOverview: partial stub hydrates via localOnly
    // without blocking on relay sync, then kicks off the background full refresh.
    bridgeMock.listChatChannels.mockClear();
    bridgeMock.listChatChannels.mockImplementation((input: { localOnly?: boolean }) =>
      input.localOnly
        ? Promise.resolve({ channels: [general, bothGroup], fileThreads: [] })
        : new Promise(() => {}),
    );
    const third = renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: {
        level: "channel",
        channel: {
          id: "channel-both",
          kind: "channel",
          name: "Launch",
          slug: "Launch",
          unreadCount: 0,
          createdAtMs: 0,
          updatedAtMs: 0,
          threadCount: 0,
        },
      },
    });
    expect(await screen.findByTestId("chats-group-lane-chat")).toBeTruthy();
    expect(bridgeMock.listChatChannels).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      localOnly: true,
    });
    expect(bridgeMock.listChatChannels).toHaveBeenCalledWith({ workspaceId: "workspace-a" });
    third.unmount();

    // Fresh session with NO cachedOverview + complete newly-created Group opens directly.
    bridgeMock.listChatChannels.mockClear();
    bridgeMock.listChatChannels.mockImplementation(() => new Promise(() => {}));
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "channel", channel: bothGroup },
    });
    expect(await screen.findByTestId("chats-group-lane-chat")).toBeTruthy();
    expect(bridgeMock.listChatChannels).not.toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      localOnly: true,
    });
    expect(bridgeMock.listChatChannels).toHaveBeenCalledWith({ workspaceId: "workspace-a" });
  });

  it("mounts the Full Chats directory beside Posts for tab://chats and opens conversations in tabs", async () => {
    const user = userEvent.setup();
    signedIn();
    const general = channel();
    const archivedTrip = channel({ id: "channel-trip", name: "trip", slug: "trip" });
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [general, archivedTrip],
      fileThreads: [],
    });
    const onOpenInTab = vi.fn();
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      editorTabPath: CHATS_TAB_PATH,
      userSettings: withArchived,
      onOpenInTab,
    });

    const directory = await screen.findByTestId("chats-view");
    const feed = await screen.findByTestId("chats-personal-feed");
    expect(within(directory).getByTestId("chats-channel")).toBeTruthy();

    await user.click(within(directory).getByTestId("chats-channel"));
    expect(onOpenInTab).toHaveBeenCalledWith({ level: "channel", channel: general });

    // Toggling Archived from the Posts header opens one Archived list inside the directory.
    await user.click(await within(feed).findByTestId("chats-feed-archived"));
    expect(screen.getAllByTestId("chats-archived-list")).toHaveLength(1);
    expect(within(directory).getByTestId("chats-archived-list").textContent).toContain("trip");
  });

  it("stays on Full Chats and loads collaborator Chat-lane agents in tab://chats", async () => {
    const user = userEvent.setup();
    signedIn();
    const shared = channel({
      id: "channel-shared",
      name: "team",
      slug: "team",
      type: "chat",
      wireId: "wire-team",
    });
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [shared], fileThreads: [] });
    bridgeMock.listChatChannelShares.mockResolvedValue(
      shareListing({
        joined: [
          {
            shareId: "share-team",
            channelWireId: "wire-team",
            access: "edit",
            granterEmail: "owner@example.com",
            sharerName: "Owner",
            ended: false,
          },
        ],
      }),
    );
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [
        {
          id: "lane-1",
          channelId: "channel-shared",
          title: "Chat",
          createdAtMs: 1,
          updatedAtMs: 10,
          messageCount: 1,
          lastReadSequence: 1,
          unreadCount: 0,
        },
      ],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        {
          id: "m-agent",
          threadId: "lane-1",
          authorKind: "agent",
          authorUserId: "agent-rover",
          authorDisplayName: "Rover",
          body: "Ready",
          createdAtMs: 10,
          presentation: { group: "fixture", hue: null, self: false },
        },
      ],
    });
    bridgeMock.leaveSharedChannel.mockResolvedValue({ left: true });

    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      editorTabPath: CHATS_TAB_PATH,
    });

    const directory = await screen.findByTestId("chats-view");
    expect((await within(directory).findByTestId("chats-other-agent-name")).textContent).toBe(
      "Rover",
    );

    // Leaving a joined shared Group from tab://chats stays on Full Chats instead of chats-page-empty.
    fireEvent.contextMenu(within(directory).getByTestId("chats-channel"), {
      clientX: 40,
      clientY: 100,
    });
    await user.click(await screen.findByTestId("chat-row-menu-leave"));
    await waitFor(() =>
      expect(bridgeMock.leaveSharedChannel).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        shareId: "share-team",
      }),
    );
    expect(screen.queryByTestId("chats-page-empty")).toBeNull();
    expect(screen.getByTestId("chats-view")).toBeTruthy();
    expect(screen.getByTestId("chats-personal-feed")).toBeTruthy();
  });
});
