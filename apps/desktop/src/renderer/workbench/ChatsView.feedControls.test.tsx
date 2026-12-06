import "../../testing/legendListMock";
// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { bridgeMock, channel, renderView } from "./ChatsView.testHarness";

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

  it("rereads and hydrates a newly created Group opened from a stale cached overview", async () => {
    signedIn();
    const general = channel();
    const bothGroup = channel({
      id: "channel-both",
      name: "Launch",
      slug: "launch",
      type: "both",
      wireId: "wire-launch",
    });
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [general, bothGroup],
      fileThreads: [],
    });
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
    renderView(vi.fn(), vi.fn(), {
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
  });
});
