import "../../testing/legendListMock";
// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../../settings/userSettings";
import { settingsWithAgent, testAgent } from "../../testing/agentSettings";
import {
  bridgeMock,
  channel,
  ChatsView,
  emitWorkspaceActivity,
  thread,
  renderView,
} from "./ChatsView.testHarness";
import { resetChosenColorsForTests, setPersonalAgents } from "./chosenColors";
import { deferred } from "../../testing/deferred";
import { chatReadHolds } from "./chatReadHolds";
import type { ChatsSidebarSnapshot } from "./ChatsView";

function archived(settings: DesktopUserSettings, ...channelIds: string[]): DesktopUserSettings {
  return {
    ...settings,
    sidebar: { ...settings.sidebar, archivedChats: { "workspace-a": channelIds } },
  };
}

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

  it("keeps an archived chat archived when a message arrives, and marks Archived instead", async () => {
    const user = userEvent.setup();
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [
        channel(),
        channel({ id: "channel-trip", name: "trip", slug: "trip", unreadCount: 2 }),
      ],
      fileThreads: [],
    });
    bridgeMock.setChatArchived.mockResolvedValue({ settings: DEFAULT_USER_SETTINGS });
    renderView(vi.fn(), vi.fn(), { userSettings: archived(DEFAULT_USER_SETTINGS, "channel-trip") });

    await screen.findByTestId("chats-archived-section");
    expect(screen.getAllByTestId("chats-channel-name").map((name) => name.textContent)).toEqual([
      "general",
    ]);
    const toggle = screen.getByTestId("chats-archived-toggle");
    expect(within(toggle).getByText("Archived").className).toContain("font-medium");
    expect(within(toggle).getByTestId("chats-archived-unread").textContent).toBe("2");
    expect(within(toggle).queryByTestId("chats-archived-count")).toBeNull();

    await user.click(toggle);
    const trip = within(screen.getByTestId("chats-archived-list")).getByTestId("chats-channel");
    expect(within(trip).getByTestId("chats-channel-name").className).toContain("font-semibold");
    expect(within(trip).getByTestId("chats-channel-unread").textContent).toBe("2");

    fireEvent.contextMenu(trip, { clientX: 40, clientY: 200 });
    expect(menuLabels()).toEqual(["Mark as read", "Add people…", "Group settings…", "Unarchive"]);
    fireEvent.keyDown(screen.getByTestId("chat-row-menu-unarchive"), { key: "Escape" });

    await user.click(trip);
    await user.click(await screen.findByTestId("chats-unarchive"));
    expect(bridgeMock.setChatArchived).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace-a",
      channelId: "channel-trip",
      state: "active",
    });
  });

  it.each(["lands", "fails"] as const)(
    "drops a Mark as read that %s after the window changed workspaces",
    async (outcome) => {
      const user = userEvent.setup();
      const mark = deferred();
      bridgeMock.markChatThreadRead.mockReturnValueOnce(mark.promise);
      bridgeMock.listChatChannels.mockResolvedValue({
        channels: [channel({ unreadCount: 1 })],
        fileThreads: [],
      });
      bridgeMock.listChannelThreads
        .mockResolvedValueOnce({ threads: [thread({ unreadCount: 1 })] })
        .mockResolvedValue({ threads: [] });
      const props = {
        onOpenFileChat: vi.fn(),
        onError: vi.fn(),
        userSettings: DEFAULT_USER_SETTINGS,
      };
      const view = render(<ChatsView workspaceId="workspace-a" {...props} />);

      fireEvent.contextMenu(await screen.findByTestId("chats-channel"), {
        clientX: 40,
        clientY: 60,
      });
      await user.click(screen.getByTestId("chat-row-menu-mark-read"));
      await waitFor(() => expect(bridgeMock.markChatThreadRead).toHaveBeenCalledOnce());
      view.rerender(<ChatsView workspaceId="workspace-b" {...props} />);
      await waitFor(() =>
        expect(bridgeMock.listChatChannels).toHaveBeenLastCalledWith(
          expect.objectContaining({ workspaceId: "workspace-b" }),
        ),
      );
      await screen.findByTestId("chats-channel");
      const unreadReads = bridgeMock.listChatUnread.mock.calls.length;

      await act(async () =>
        outcome === "lands" ? mark.resolve() : mark.reject(new Error("disk full")),
      );
      expect(props.onError).not.toHaveBeenCalled();
      expect(bridgeMock.listChatUnread).toHaveBeenCalledTimes(unreadReads);
      expect(inFlight()).toEqual([]);
    },
  );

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

  it("shows an agent with a thread as off, and turns it on from its row menu", async () => {
    const user = userEvent.setup();
    const onSaveUserSettings = vi.fn(async () => undefined);
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [
        channel(),
        channel({
          id: "chat-chief",
          name: "Chief",
          slug: "agent-t3-code",
          kind: "agent",
          agentId: "t3-code",
        }),
      ],
      fileThreads: [],
    });
    // dohc forwards to this agent's own thread and never starts it.
    const { launch: _launch, ...fields } = testAgent({ name: "Chief", enabled: false });
    const settings: DesktopUserSettings = {
      ...DEFAULT_USER_SETTINGS,
      agents: {
        "t3-code": {
          ...fields,
          thread: { tool: "t3-code", id: "thread-1" },
          workspaces: ["workspace-a"],
        },
      },
    };
    renderView(vi.fn(), vi.fn(), {
      userSettings: settings,
      onSaveUserSettings,
      agentSetup: {
        workspaceId: "workspace-a",
        preferredName: "Sam",
        agentName: "Chief",
        runnerConfigured: false,
        runnerEnabled: false,
        agentRunActive: false,
        agents: [{ id: "t3-code", name: "Chief", enabled: false }],
      },
      onSetupAgent: vi.fn(),
    });

    const row = await screen.findByTestId("chats-my-agent");
    expect(within(row).getByTestId("chats-my-agent-state").textContent).toBe("Off");
    fireEvent.contextMenu(row, { clientX: 40, clientY: 60 });
    expect(menuLabels()).toContain("Turn on");
    await user.click(screen.getByTestId("chat-row-menu-agent-power"));
    await waitFor(() => expect(onSaveUserSettings).toHaveBeenCalledOnce());
    const [saved] = onSaveUserSettings.mock.lastCall as unknown as [DesktopUserSettings];
    expect(saved.agents["t3-code"]).toMatchObject({
      enabled: true,
      thread: { tool: "t3-code", id: "thread-1" },
    });

    fireEvent.click(row);
    expect((await screen.findByTestId("chats-agent-problem")).textContent).toContain(
      "Chief is off.",
    );
  });

  it("keeps a personal agent's chat in the sidebar while your roster holds it, and archives it once removed", async () => {
    const grok = `p-${"g".repeat(26)}`;
    onTestFinished(resetChosenColorsForTests);
    setPersonalAgents([{ agentId: grok, name: "Grok", hue: "teal" }]);
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [
        channel(),
        channel({
          id: "chat-grok",
          name: "Grok",
          slug: "agent-grok",
          kind: "agent",
          agentId: grok,
        }),
      ],
      fileThreads: [],
    });
    renderView(vi.fn(), vi.fn(), {
      userSettings: settingsWithAgent({ name: "Nova" }),
      agentSetup: {
        workspaceId: "workspace-a",
        preferredName: "Sam",
        agentName: "Nova",
        runnerConfigured: true,
        runnerEnabled: true,
        agentRunActive: false,
        agents: [{ id: "default", name: "Nova", enabled: true }],
      },
      onSetupAgent: vi.fn(),
    });
    await waitFor(() =>
      expect(
        screen.getAllByTestId("chats-my-agent").some((row) => row.textContent?.includes("Grok")),
      ).toBe(true),
    );
    expect(screen.queryByTestId("chats-archived-toggle")).toBeNull();
    fireEvent.click(
      screen.getAllByTestId("chats-my-agent").find((row) => row.textContent?.includes("Grok"))!,
    );
    await screen.findByRole("button", { name: "Grok settings" });
    expect(screen.queryByTestId("chats-agent-problem")).toBeNull();

    act(() => setPersonalAgents([]));
    expect((await screen.findByTestId("chats-agent-problem")).textContent).toContain(
      "Grok was removed.",
    );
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
  const nova = (unreadCount: number) =>
    channel({
      id: "chat-nova",
      name: "Nova",
      slug: "agent-default",
      kind: "agent",
      agentId: "default",
      unreadCount,
    });
  const novaUnread = (unreadCount: number) =>
    ({ channelId: "chat-nova", kind: "agent", agentId: "default", unreadCount }) as const;
  const agentUnread = () =>
    within(screen.getByTestId("chats-my-agent")).queryByTestId("chats-my-agent-unread")
      ?.textContent ?? null;
  const postsLane = (threads: Promise<{ threads: ReturnType<typeof thread>[] }>) =>
    bridgeMock.listChannelThreads.mockImplementation(async ({ lane }: { lane: string }) =>
      lane === "posts" ? threads : { threads: [] },
    );

  it("counts the chat read at the press, keeps a list read before the marks landed read, then shows a newer message", async () => {
    const user = userEvent.setup();
    bridgeMock.listChatChannels.mockResolvedValue(listing(2));
    const threads = deferred<{ threads: ReturnType<typeof thread>[] }>();
    postsLane(threads.promise);
    bridgeMock.markChatThreadRead.mockResolvedValue(undefined);
    const view = renderView(vi.fn(), vi.fn(), { userSettings: DEFAULT_USER_SETTINGS });
    await waitFor(() => expect(unread()).toBe("2 unread"));

    await pressMarkRead(user);
    expect(unread()).toBeNull();

    const early = deferred<Listing>();
    const settled = deferred<ReturnType<typeof unreadList>>();
    bridgeMock.listChatChannels.mockReturnValue(early.promise);
    bridgeMock.listChatUnread.mockReturnValue(settled.promise);
    const before = bridgeMock.listChatChannels.mock.calls.length;
    const unreadReads = bridgeMock.listChatUnread.mock.calls.length;
    view.rerender({ userSettings: DEFAULT_USER_SETTINGS, readRevision: 1 });
    await waitFor(() => expect(bridgeMock.listChatChannels).toHaveBeenCalledTimes(before + 1));
    await act(async () =>
      threads.resolve({ threads: [thread({ unreadCount: 2, messageCount: 2 })] }),
    );
    expect(bridgeMock.markChatThreadRead).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
      upToSequence: 2,
    });
    await waitFor(() => expect(bridgeMock.listChatUnread).toHaveBeenCalledTimes(unreadReads + 1));
    expect(bridgeMock.listChatUnread).toHaveBeenLastCalledWith({ workspaceId: "workspace-a" });

    await act(async () => early.resolve(listing(2)));
    expect(unread()).toBeNull();
    await act(async () => settled.resolve(unreadList(1)));
    expect(unread()).toBe("1 unread");

    bridgeMock.listChatChannels.mockResolvedValue(listing(0));
    view.rerender({ userSettings: DEFAULT_USER_SETTINGS, readRevision: 2 });
    await waitFor(() => expect(unread()).toBeNull());
  });

  it("shows the synced count from the first full listing over the local count Chats opens with", async () => {
    const full = deferred<Listing>();
    const local = deferred<ReturnType<typeof unreadList>>();
    bridgeMock.listChatChannels.mockReturnValue(full.promise);
    bridgeMock.listChatUnread.mockReturnValue(local.promise);
    renderView(vi.fn(), vi.fn(), { userSettings: DEFAULT_USER_SETTINGS });
    await waitFor(() => expect(bridgeMock.listChatUnread).toHaveBeenCalled());

    await act(async () => full.resolve(listing(2)));
    expect(unread()).toBe("2 unread");
    await act(async () => local.resolve(unreadList(0)));
    expect(unread()).toBe("2 unread");
  });

  it("clears an agent chat's count at the press, as the rail does", async () => {
    const user = userEvent.setup();
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel(), nova(3)],
      fileThreads: [],
    });
    const threads = deferred<{ threads: ReturnType<typeof thread>[] }>();
    postsLane(threads.promise);
    renderView(vi.fn(), vi.fn(), {
      userSettings: settingsWithAgent({ name: "Nova" }),
      onSetupAgent: vi.fn(),
    });
    await waitFor(() => expect(agentUnread()).toBe("3"));

    fireEvent.contextMenu(screen.getByTestId("chats-my-agent"), { clientX: 40, clientY: 60 });
    await user.click(screen.getByTestId("chat-row-menu-mark-read"));
    expect(agentUnread()).toBeNull();

    bridgeMock.listChatUnread.mockResolvedValue({ chats: [novaUnread(0)] });
    await act(async () =>
      threads.resolve({
        threads: [thread({ channelId: "chat-nova", unreadCount: 3, messageCount: 3 })],
      }),
    );
    expect(bridgeMock.markChatThreadRead).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
      upToSequence: 3,
    });
    expect(agentUnread()).toBeNull();
    expect(inFlight()).toEqual([]);
  });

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
    await act(async () => void tryAgain!());
    await waitFor(() => expect(bridgeMock.markChatThreadRead).toHaveBeenCalledTimes(2));
    expect(unread()).toBeNull();
    expect(onError).toHaveBeenCalledOnce();
    expect(bridgeMock.listChatUnread).toHaveBeenCalledTimes(unreadReads);
    await act(async () => first.resolve());
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(unread()).toBe("1 unread"));
    expect(inFlight()).toEqual([]);
  });

  it("still reports a failed Mark as read with Try again after you opened the chat meanwhile", async () => {
    const user = userEvent.setup();
    bridgeMock.listChatChannels.mockResolvedValue(listing(2));
    const threads = deferred<{ threads: ReturnType<typeof thread>[] }>();
    bridgeMock.listChannelThreads
      .mockReturnValueOnce(threads.promise)
      .mockResolvedValue({ threads: [] });
    const { onError } = renderView(vi.fn(), vi.fn(), { userSettings: DEFAULT_USER_SETTINGS });
    await waitFor(() => expect(unread()).toBe("2 unread"));

    await pressMarkRead(user);
    await user.click(screen.getByTestId("chats-channel"));
    await screen.findByTestId("chats-channel-title");
    const failure = new Error("The relay did not answer.");
    await act(async () => threads.reject(failure));

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(expect.any(String), failure, expect.any(Function)),
    );
    expect(inFlight()).toEqual([]);
  });

  it("still reports a failed Mark as read after Chats closed", async () => {
    const user = userEvent.setup();
    bridgeMock.listChatChannels.mockResolvedValue(listing(2));
    const threads = deferred<{ threads: ReturnType<typeof thread>[] }>();
    postsLane(threads.promise);
    const { onError, unmount } = renderView(vi.fn(), vi.fn(), {
      userSettings: DEFAULT_USER_SETTINGS,
    });
    await waitFor(() => expect(unread()).toBe("2 unread"));

    await pressMarkRead(user);
    unmount();
    const failure = new Error("The relay did not answer.");
    await act(async () => threads.reject(failure));

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      failure,
      expect.any(Function),
    );
    expect(inFlight()).toEqual([]);
  });

  it("keeps a Group created while the read after the marks is in flight", async () => {
    const user = userEvent.setup();
    const launch = channel({
      id: "channel-9",
      name: "launch",
      slug: "launch",
      wireId: "channel-9",
    });
    bridgeMock.listChatChannels.mockResolvedValue(listing(2));
    postsLane(Promise.resolve({ threads: [thread({ unreadCount: 2, messageCount: 2 })] }));
    bridgeMock.markChatThreadRead.mockResolvedValue(undefined);
    bridgeMock.createChatChannel.mockResolvedValue({ channel: launch });
    const cache: { current: ChatsSidebarSnapshot | null } = { current: null };
    renderView(vi.fn(), vi.fn(), {
      userSettings: DEFAULT_USER_SETTINGS,
      onOverviewSnapshot: (snapshot) => {
        cache.current = snapshot;
      },
    });
    await waitFor(() => expect(unread()).toBe("2 unread"));

    const settled = deferred<ReturnType<typeof unreadList>>();
    bridgeMock.listChatUnread.mockReturnValue(settled.promise);
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel(), launch],
      fileThreads: [],
    });
    const unreadReads = bridgeMock.listChatUnread.mock.calls.length;
    await pressMarkRead(user);
    await waitFor(() => expect(bridgeMock.listChatUnread).toHaveBeenCalledTimes(unreadReads + 1));

    await user.click(screen.getByTestId("chats-new-channel"));
    await user.type(screen.getByTestId("chats-new-channel-name"), "launch");
    await user.click(screen.getByTestId("chats-new-channel-submit"));
    const ids = () => cache.current?.channels.map((entry) => entry.id);
    await waitFor(() => expect(ids()).toEqual(["channel-1", "channel-9"]));

    await act(async () => settled.resolve(unreadList(1)));
    expect(ids()).toEqual(["channel-1", "channel-9"]);
  });

  it("keeps the count read after the marks when an older listing answers later with a new Group and a reply in another chat, and after Chats reopens", async () => {
    const user = userEvent.setup();
    const launch = channel({
      id: "channel-9",
      name: "launch",
      slug: "launch",
      wireId: "channel-9",
    });
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ unreadCount: 2 }), nova(0)],
      fileThreads: [],
    });
    const threads = deferred<{ threads: ReturnType<typeof thread>[] }>();
    postsLane(threads.promise);
    bridgeMock.markChatThreadRead.mockResolvedValue(undefined);
    const cache: { current: ChatsSidebarSnapshot | null } = { current: null };
    const settings = { userSettings: settingsWithAgent({ name: "Nova" }), onSetupAgent: vi.fn() };
    const first = renderView(vi.fn(), vi.fn(), {
      ...settings,
      onOverviewSnapshot: (snapshot) => {
        cache.current = snapshot;
      },
    });
    await waitFor(() => expect(unread()).toBe("2 unread"));

    await pressMarkRead(user);
    const full = deferred<Listing>();
    bridgeMock.listChatChannels.mockReturnValue(full.promise);
    const before = bridgeMock.listChatChannels.mock.calls.length;
    act(() => emitWorkspaceActivity());
    expect(bridgeMock.listChatChannels).toHaveBeenCalledTimes(before + 1);
    bridgeMock.listChatUnread.mockResolvedValue({ chats: [...unreadList(1).chats, novaUnread(0)] });
    await act(async () =>
      threads.resolve({ threads: [thread({ unreadCount: 2, messageCount: 2 })] }),
    );
    await waitFor(() => expect(unread()).toBe("1 unread"));

    bridgeMock.listChatUnread.mockResolvedValue({ chats: [...unreadList(1).chats, novaUnread(1)] });
    const unreadReads = bridgeMock.listChatUnread.mock.calls.length;
    await act(async () =>
      full.resolve({ channels: [channel({ unreadCount: 2 }), launch, nova(1)], fileThreads: [] }),
    );
    const counts = () =>
      screen
        .getAllByTestId("chats-channel")
        .map((row) => within(row).queryByTestId("chats-channel-unread")?.textContent ?? null);
    expect(screen.getAllByTestId("chats-channel")[1]?.textContent).toContain("launch");
    expect(counts()).toEqual(["1 unread", null]);
    await waitFor(() => expect(agentUnread()).toBe("1"));
    expect(bridgeMock.listChatUnread).toHaveBeenCalledTimes(unreadReads + 1);

    first.unmount();
    bridgeMock.listChatChannels.mockReturnValue(new Promise<Listing>(() => {}));
    renderView(vi.fn(), vi.fn(), {
      ...settings,
      onOverviewSnapshot: vi.fn(),
      cachedOverview: cache.current!,
    });
    expect(counts()).toEqual(["1 unread", null]);
    expect(agentUnread()).toBe("1");
  });

  it("keeps the chat read when Chats reopens from the list it cached before the marks landed, then shows a message that arrived meanwhile", async () => {
    const user = userEvent.setup();
    bridgeMock.listChatChannels.mockResolvedValue(listing(2));
    postsLane(Promise.resolve({ threads: [thread({ unreadCount: 2, messageCount: 2 })] }));
    const marked = deferred();
    bridgeMock.markChatThreadRead.mockReturnValue(marked.promise);
    const cache: { current: ChatsSidebarSnapshot | null } = { current: null };
    const first = renderView(vi.fn(), vi.fn(), {
      userSettings: DEFAULT_USER_SETTINGS,
      onOverviewSnapshot: (snapshot) => {
        cache.current = snapshot;
      },
    });
    await waitFor(() => expect(unread()).toBe("2 unread"));
    await waitFor(() => expect(cache.current?.channels[0]?.unreadCount).toBe(2));

    await pressMarkRead(user);
    await waitFor(() => expect(bridgeMock.markChatThreadRead).toHaveBeenCalledOnce());
    first.unmount();
    await act(async () => marked.resolve());

    const reopened = deferred<Listing>();
    bridgeMock.listChatChannels.mockReturnValue(reopened.promise);
    const newest = deferred<ReturnType<typeof unreadList>>();
    bridgeMock.listChatUnread.mockReturnValue(newest.promise);
    renderView(vi.fn(), vi.fn(), {
      userSettings: DEFAULT_USER_SETTINGS,
      onOverviewSnapshot: vi.fn(),
      cachedOverview: cache.current!,
    });
    expect(unread()).toBeNull();
    await act(async () => newest.resolve(unreadList(1)));
    expect(unread()).toBe("1 unread");
    await act(async () => reopened.resolve(listing(1)));
    expect(unread()).toBe("1 unread");
  });
});
