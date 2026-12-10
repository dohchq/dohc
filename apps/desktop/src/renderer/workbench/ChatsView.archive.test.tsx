import "../../testing/legendListMock";
// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { settingsWithAgent } from "../../testing/agentSettings";
import { bridgeMock, channel, thread, renderView } from "./ChatsView.testHarness";
import { deferred } from "../../testing/deferred";
import { chatReadHolds } from "./chatReadHolds";

const inFlight = () =>
  chatReadHolds()
    .snapshot()
    .filter((hold) => hold.readBeforeLanding === null);

function menuLabels() {
  return within(screen.getByTestId("chat-row-menu"))
    .getAllByRole("menuitem")
    .map((item) => item.textContent);
}

describe("ChatsView archive and row menus", () => {
  it("archives a group from its right-click menu, with Undo in the notice", async () => {
    const user = userEvent.setup();
    const onNotice = vi.fn();
    bridgeMock.setChatArchived.mockResolvedValue({ settings: DEFAULT_USER_SETTINGS });
    renderView(vi.fn(), vi.fn(), { userSettings: DEFAULT_USER_SETTINGS, onNotice });

    fireEvent.contextMenu(await screen.findByTestId("chats-channel"), { clientX: 40, clientY: 60 });
    expect(menuLabels()).toEqual(["Add people…", "Group settings…", "Archive"]);
    await user.click(screen.getByTestId("chat-row-menu-archive"));

    expect(bridgeMock.setChatArchived).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace-a",
      channelId: "channel-1",
      state: "archived",
    });
    await waitFor(() => expect(onNotice).toHaveBeenCalledOnce());
    const [words, undo] = onNotice.mock.lastCall!;
    expect(words).toBe("Archived general");
    undo();
    await waitFor(() =>
      expect(bridgeMock.setChatArchived).toHaveBeenLastCalledWith({
        workspaceId: "workspace-a",
        channelId: "channel-1",
        state: "active",
      }),
    );
    expect(screen.queryByTestId("chat-row-menu")).toBeNull();
  });

  it("takes a removed agent's chat off Archived after asking, with Undo", async () => {
    const user = userEvent.setup();
    const onNotice = vi.fn();
    bridgeMock.setChatArchived.mockResolvedValue({ settings: DEFAULT_USER_SETTINGS });
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [
        channel(),
        channel({
          id: "chat-codex",
          name: "Codex",
          slug: "agent-codex",
          kind: "agent",
          agentId: "codex",
        }),
      ],
      fileThreads: [],
    });
    const settings = settingsWithAgent({ name: "Nova" });
    const { unmount } = renderView(vi.fn(), vi.fn(), {
      userSettings: settings,
      onNotice,
      onSetupAgent: vi.fn(),
    });

    await user.click(await screen.findByTestId("chats-archived-toggle"));
    fireEvent.contextMenu(
      within(screen.getByTestId("chats-archived-list")).getByTestId("chats-my-agent"),
      { clientX: 40, clientY: 200 },
    );
    await user.click(screen.getByTestId("chat-row-menu-hide-chat"));
    const dialog = within(screen.getByTestId("hide-agent-chat-dialog"));
    expect(dialog.getByText("Remove Codex's chat from the list?")).toBeTruthy();
    expect(bridgeMock.setChatArchived).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Remove from list" }));
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(
        "Removed Codex's chat from the list.",
        expect.any(Function),
      ),
    );
    expect(bridgeMock.setChatArchived).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace-a",
      channelId: "chat-codex",
      state: "hidden",
    });

    onNotice.mock.lastCall![1]();
    await waitFor(() =>
      expect(bridgeMock.setChatArchived).toHaveBeenLastCalledWith({
        workspaceId: "workspace-a",
        channelId: "chat-codex",
        state: "active",
      }),
    );

    unmount();
    renderView(vi.fn(), vi.fn(), {
      userSettings: {
        ...settings,
        sidebar: { ...settings.sidebar, hiddenChats: { "workspace-a": ["chat-codex"] } },
      },
      onSetupAgent: vi.fn(),
    });
    await screen.findByTestId("chats-channel");
    expect(screen.queryByTestId("chats-archived-toggle")).toBeNull();
  });
});

describe("ChatsView Mark as read", () => {
  type Listing = { channels: ReturnType<typeof channel>[]; fileThreads: [] };
  const listing = (unreadCount: number): Listing => ({
    channels: [channel({ unreadCount })],
    fileThreads: [],
  });
  const unreadList = (unreadCount: number) => ({
    chats: [{ channelId: "channel-1", kind: "channel" as const, unreadCount }],
  });
  const unread = () =>
    within(screen.getByTestId("chats-channel")).queryByTestId("chats-channel-unread")
      ?.textContent ?? null;
  const pressMarkRead = async (user: ReturnType<typeof userEvent.setup>) => {
    fireEvent.contextMenu(screen.getByTestId("chats-channel"), { clientX: 40, clientY: 60 });
    await user.click(screen.getByTestId("chat-row-menu-mark-read"));
  };
  const postsLane = (threads: Promise<{ threads: ReturnType<typeof thread>[] }>) =>
    bridgeMock.listChannelThreads.mockImplementation(async ({ lane }: { lane: string }) =>
      lane === "posts" ? threads : { threads: [] },
    );

  it("keeps the chat read while its listing waits, then shows the count again with Try again when it fails", async () => {
    const user = userEvent.setup();
    bridgeMock.listChatChannels.mockResolvedValue(listing(2));
    const threads = deferred<{ threads: ReturnType<typeof thread>[] }>();
    postsLane(threads.promise);
    const { onError } = renderView(vi.fn(), vi.fn(), { userSettings: DEFAULT_USER_SETTINGS });
    await waitFor(() => expect(unread()).toBe("2 unread"));

    await pressMarkRead(user);
    expect(unread()).toBeNull();
    bridgeMock.listChatUnread.mockResolvedValueOnce(unreadList(2));
    await act(async () => threads.reject(new Error("The relay did not answer.")));
    await waitFor(() => expect(unread()).toBe("2 unread"));
    expect(onError).toHaveBeenCalledOnce();
    const [, , tryAgain] = onError.mock.lastCall!;

    postsLane(
      Promise.resolve({
        threads: [
          thread({ unreadCount: 1, messageCount: 2 }),
          thread({ id: "thread-2", unreadCount: 1, messageCount: 3 }),
        ],
      }),
    );
    const first = deferred();
    bridgeMock.markChatThreadRead
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("disk full"));
    bridgeMock.listChatUnread.mockResolvedValue(unreadList(1));
    const unreadReads = bridgeMock.listChatUnread.mock.calls.length;
    await act(async () => tryAgain!());
    await waitFor(() => expect(bridgeMock.markChatThreadRead).toHaveBeenCalledTimes(2));
    expect(unread()).toBeNull();
    expect(onError).toHaveBeenCalledOnce();
    expect(bridgeMock.listChatUnread).toHaveBeenCalledTimes(unreadReads);
    await act(async () => first.resolve());
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(unread()).toBe("1 unread"));
    expect(inFlight()).toEqual([]);
  });
});
