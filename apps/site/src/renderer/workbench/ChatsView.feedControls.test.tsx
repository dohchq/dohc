import "../../../../desktop/src/testing/legendListMock";
// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_USER_SETTINGS } from "../../../../desktop/src/settings/userSettings";
import { CHATS_TAB_PATH } from "../../../../desktop/src/renderer/workbench/workbenchState";
import {
  bridgeMock,
  channel,
  renderView,
  emitWorkspaceActivity,
  shareListing,
} from "./ChatsView.testHarness";

const withArchived = {
  ...DEFAULT_USER_SETTINGS,
  sidebar: { ...DEFAULT_USER_SETTINGS.sidebar, archivedChats: { "workspace-a": ["channel-trip"] } },
};

describe("Posts in a tab", () => {
  it("keeps a Group invitation when activity opens Posts before the share listing arrives", async () => {
    const listing = Promise.withResolvers<ReturnType<typeof shareListing>>();
    bridgeMock.listChatChannelShares.mockReturnValue(listing.promise);
    renderView(vi.fn(), vi.fn(), { variant: "page", editorTabPath: CHATS_TAB_PATH });
    await waitFor(() => expect(bridgeMock.listChatChannelShares).toHaveBeenCalled());
    act(() => emitWorkspaceActivity());
    await screen.findByTestId("chats-personal-feed");
    await act(async () => {
      listing.resolve(
        shareListing({
          received: [
            {
              shareId: "share-team",
              channelWireId: "wire-team",
              subjectName: "Launch team",
              access: "read-write",
              granterEmail: "owner@example.com",
            },
          ],
        }),
      );
      await listing.promise;
    });
    expect(screen.getByTestId("chats-shared-with-you").textContent).toContain("Launch team");
    expect((screen.getByTestId("chats-join-shared") as HTMLButtonElement).disabled).toBe(false);
  });

  it("starts a Group and lists Archived with Unarchive, with no Chats list open", async () => {
    const user = userEvent.setup();
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel(), channel({ id: "channel-trip", name: "trip", slug: "trip" })],
      fileThreads: [],
    });
    bridgeMock.setChatArchived.mockResolvedValue({ settings: DEFAULT_USER_SETTINGS });
    renderView(vi.fn(), vi.fn(), { variant: "page", userSettings: withArchived });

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
  });

  it("offers no New Group where the membership cannot start one", async () => {
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      joinedWorkspace: { createsGroups: false, ended: true },
    });
    const feed = await screen.findByTestId("chats-personal-feed");
    expect(within(feed).queryByTestId("chats-feed-new-group")).toBeNull();
    expect(within(feed).queryByTestId("chats-feed-archived")).toBeNull();
  });

  it("mounts the Full Chats directory beside Posts for tab://chats and opens conversations in tabs", async () => {
    const user = userEvent.setup();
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

    expect(within(feed).queryByRole("button", { name: "New Group" })).toBeNull();
    expect(within(feed).queryByTestId("chats-feed-archived")).toBeNull();
    await user.click(within(directory).getByRole("button", { name: "New Group" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    await user.keyboard("{Escape}");
    await user.click(await within(directory).findByTestId("chats-archived-toggle"));
    expect(screen.getAllByTestId("chats-archived-list")).toHaveLength(1);
    expect(within(directory).getByTestId("chats-archived-list").textContent).toContain("trip");
  });
});
