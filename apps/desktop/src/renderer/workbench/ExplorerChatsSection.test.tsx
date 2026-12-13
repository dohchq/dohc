// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { DirectConversation } from "@dohc/security-contract/direct-messages";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatUnreadRow, DohcDesktopBridge } from "../../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { ChatUnreadWatcher, NO_CHAT_UNREAD, type ChatUnreadSnapshot } from "../shell/chatUnread";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ExplorerChatsSection, type ExplorerChatsSectionProps } from "./ExplorerChatsSection";
import { CHATS_TAB_PATH, chatTabPath } from "./workbenchState";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function directMessages(
  initial: DirectConversation[] = [],
  listChatUnread?: DohcDesktopBridge["listChatUnread"],
) {
  let conversations = initial;
  let onChanged: (() => void) | undefined;
  const readConversations = vi.fn(async () => ({
    available: true,
    viewerId: "viewer",
    scope: "server",
    conversations,
  }));
  vi.stubGlobal("dohcDesktop", {
    listChatUnread,
    directConversations: readConversations,
    onCloudSessionChanged: () => () => {},
    onDirectChanged: (listener: () => void) => {
      onChanged = listener;
      return () => {
        onChanged = undefined;
      };
    },
  });
  const change = async (next: DirectConversation[]) => {
    conversations = next;
    await act(async () => onChanged?.());
  };
  return Object.assign(change, { readConversations });
}

function dm(
  conversationId: string,
  name: string,
  unread: number,
  blocked = false,
): DirectConversation {
  return {
    conversationId,
    person: { personId: conversationId, name, blocked },
    last: {
      seq: 1,
      messageId: "message",
      authorId: conversationId,
      authorName: name,
      body: "Hi",
      createdAtMs: 1,
    },
    unread,
  };
}

function group(id: string, title: string, unreadCount = 1) {
  return { channelId: id, title, unreadCount, kind: "channel" as const };
}

function input(overrides: Partial<ExplorerChatsSectionProps> = {}): ExplorerChatsSectionProps {
  return {
    workspaceId: "workspace",
    chatsEnabled: true,
    chats: [],
    agentFilter: {
      inJoinedWorkspace: false,
      joinedEnded: false,
      hasSettings: true,
      settingsAgents: [{ id: "agent", name: "Configured Agent", hue: "amber" }],
      personalRosterHolds: () => null,
    },
    onOpenChat: vi.fn(),
    onOpenAllChats: vi.fn(),
    ...overrides,
  };
}

const rows = () => screen.getAllByTestId("explorer-chat-row");

it("lists every eligible chat in the full-height panel with unread first and All chats open action", async () => {
  directMessages([dm("blocked", "Blocked person", 4, true), dm("friend", "Sam", 3)]);
  const props = input({
    chats: [
      ...Array.from({ length: 8 }, (_, i) => group(`group-${i}`, `Group ${i + 1}`)),
      group("read", "Selected Group", 0),
      group("other", "Read Group", 0),
      group("archived", "Archived Group"),
      group("hidden", "Hidden Group"),
      {
        kind: "agent",
        channelId: "running",
        title: "My agent",
        unreadCount: 0,
        agentId: "agent",
        activeRun: true,
      },
      {
        kind: "channel",
        channelId: "running-group",
        title: "Running Group",
        unreadCount: 0,
        activeRun: true,
      },
      {
        kind: "agent",
        channelId: "removed",
        title: "Removed agent",
        unreadCount: 1,
        agentId: "removed",
      },
    ],
    activeChatPath: chatTabPath({ kind: "channel", id: "read" }),
    activeSidePanePath: chatTabPath({ kind: "channel", id: "other" }),
    userSettings: {
      ...DEFAULT_USER_SETTINGS,
      sidebar: {
        ...DEFAULT_USER_SETTINGS.sidebar,
        archivedChats: { workspace: ["archived"] },
        hiddenChats: { workspace: ["hidden"] },
      },
    },
  });
  await renderSection(props);

  expect(rows()).toHaveLength(14);
  const groupRow = screen.getByRole("button", { name: /^Group 8/ });
  expect(within(groupRow).getByRole("img", { name: "Unread" })).toBeTruthy();
  expect(within(groupRow).queryByRole("img", { name: "1 unread" })).toBeNull();
  const agent = screen.getByRole("button", { name: /^Configured Agent/ });
  expect(within(agent).getByRole("img", { name: "Agent is running" })).toBeTruthy();
  expect(within(agent).queryByRole("img", { name: /unread/ })).toBeNull();
  const runningGroup = screen.getByRole("button", { name: /^Running Group/ });
  expect(within(runningGroup).getByRole("img", { name: "Agent is running" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Selected Group" }).getAttribute("aria-current")).toBe(
    "page",
  );
  expect(screen.getByRole("img", { name: "3 unread" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Blocked person" })).toBeTruthy();
  const beside = screen.getByRole("button", { name: "Read Group" });
  expect(beside.hasAttribute("aria-current")).toBe(false);
  expect(beside.title).toContain("In side panel");
  for (const name of ["Archived Group", "Hidden Group", "Removed agent"]) {
    expect(screen.queryByText(name)).toBeNull();
  }
  fireEvent.click(screen.getByTestId("chats-open-tab"));
  expect(props.onOpenAllChats).toHaveBeenCalledTimes(1);
  fireEvent(groupRow, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  expect(props.onOpenChat).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      level: "channel",
      channel: expect.objectContaining({ id: "group-7", name: "Group 8" }),
    }),
  );
});

it("leaves the invitation to start a chat in the directory while All chats is open", async () => {
  directMessages();
  await renderSection(
    input({ activeChatPath: CHATS_TAB_PATH, onNewGroup: vi.fn(), onAddAgent: vi.fn() }),
  );
  expect(screen.queryByText("Start a chat")).toBeNull();
  expect(screen.getByTestId("chats-open-tab").getAttribute("aria-current")).toBe("page");
});

it("uses the watcher snapshot to add, rename, and clear a running mark", async () => {
  let chat: ChatUnreadRow = {
    channelId: "chat",
    kind: "channel",
    title: "Project one",
    unreadCount: 0,
  };
  const listChatUnread = vi.fn(async () => ({ chats: [chat] }));
  directMessages([], listChatUnread);
  const props = input();
  const triggerRef = { current: () => {} };
  function Sidebar({ revision }: { revision: number }) {
    const [snapshot, setSnapshot] = useState<ChatUnreadSnapshot>();
    return (
      <WorkspaceSessionProvider workspaceId={props.workspaceId}>
        <ChatUnreadWatcher
          workspaceId={props.workspaceId}
          enabled
          runRevision={revision}
          triggerRef={triggerRef}
          onUnread={setSnapshot}
        />
        <ExplorerChatsSection {...props} chats={snapshot?.chats ?? NO_CHAT_UNREAD} />
      </WorkspaceSessionProvider>
    );
  }
  const view = await act(async () => render(<Sidebar revision={0} />));
  expect(screen.getByText("Project one")).toBeTruthy();
  expect(screen.queryByRole("img", { name: "Agent is running" })).toBeNull();
  chat = { ...chat, activeRun: true };
  await act(async () => view.rerender(<Sidebar revision={1} />));
  expect(screen.getByRole("img", { name: "Agent is running" })).toBeTruthy();
  chat = { ...chat, title: "Project two" };
  await act(async () => view.rerender(<Sidebar revision={2} />));
  expect(screen.getByText("Project two")).toBeTruthy();
  chat = { ...chat, activeRun: false };
  await act(async () => view.rerender(<Sidebar revision={3} />));
  expect(screen.queryByRole("img", { name: "Agent is running" })).toBeNull();
  expect(screen.getByText("Project two")).toBeTruthy();
  expect(listChatUnread).toHaveBeenCalledTimes(4);
});

async function renderSection(props: ExplorerChatsSectionProps) {
  return await act(async () => render(<ExplorerChatsSection {...props} />));
}

it("gives a chat row Mark as read and Archive, as the Chats tab does", async () => {
  directMessages();
  const setChatArchived = vi.fn(async () => ({}));
  const listChannelThreads = vi.fn(async ({ lane }: { lane: string }) => ({
    threads: lane === "chat" ? [{ id: "thread-1", unreadCount: 2, messageCount: 5 }] : [],
  }));
  const markChatThreadRead = vi.fn(async () => ({}));
  vi.stubGlobal("dohcDesktop", {
    ...window.dohcDesktop,
    setChatArchived,
    listChannelThreads,
    markChatThreadRead,
  });
  const onError = vi.fn();
  const onNotice = vi.fn();
  await renderSection(
    input({
      chats: [group("general", "general", 2), group("quiet", "quiet", 0)],
      onError,
      onNotice,
    }),
  );
  const openMenu = (name: string) =>
    fireEvent.contextMenu(screen.getByRole("button", { name: new RegExp(`^${name}`) }), {
      clientX: 10,
      clientY: 10,
    });

  openMenu("general");
  expect(screen.getByRole("menuitem", { name: "Open in tab" })).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByTestId("chat-row-menu-mark-read")));
  expect(markChatThreadRead).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "workspace",
    threadId: "thread-1",
    upToSequence: 5,
  });

  openMenu("quiet");
  expect(screen.queryByTestId("chat-row-menu-mark-read")).toBeNull();
  await act(async () => fireEvent.click(screen.getByTestId("chat-row-menu-archive")));
  expect(setChatArchived).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "workspace",
    channelId: "quiet",
    state: "archived",
  });
  expect(onNotice).toHaveBeenCalledWith("Archived quiet", expect.any(Function));
  expect(onError).not.toHaveBeenCalled();
});

it("filters by displayed name, opens a single match, and clears with Escape", async () => {
  directMessages([dm("friend", "Sam", 1)]);
  const props = input({ chats: [group("road", "Roadmap")] });
  await renderSection(props);
  const search = screen.getByRole("searchbox", { name: "Find a chat" });
  fireEvent.change(search, { target: { value: " SAM " } });
  expect(rows()).toHaveLength(1);
  fireEvent.keyDown(search, { key: "Enter" });
  expect(props.onOpenChat).toHaveBeenCalledWith(expect.objectContaining({ level: "direct" }));
  fireEvent.change(search, { target: { value: "missing" } });
  expect(screen.getByText("No matching chats")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(rows()).toHaveLength(2);
});

it("only offers available creation actions in the empty panel", async () => {
  directMessages();
  const onNewGroup = vi.fn();
  await renderSection(input({ onNewGroup }));
  expect(screen.queryByText("Add an agent")).toBeNull();
  fireEvent.click(screen.getByText("New Group"));
  expect(onNewGroup).toHaveBeenCalledOnce();
});
