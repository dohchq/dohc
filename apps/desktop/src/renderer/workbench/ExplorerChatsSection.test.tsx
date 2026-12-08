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
import { chatTabPath } from "./workbenchState";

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

it("shows every eligible unread, running, and selected chat in the collapsed scroller", async () => {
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

  const disclosure = screen.getByRole("button", { name: "Chats" });
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  const list = document.getElementById(disclosure.getAttribute("aria-controls")!);
  expect(list?.className.split(" ")).toEqual(
    expect.arrayContaining(["max-h-[168px]", "overflow-y-auto"]),
  );
  expect(rows()).toHaveLength(12);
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
  expect(screen.queryByRole("button", { name: "Blocked person" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Read Group" })).toBeNull();

  fireEvent.click(disclosure);
  expect(disclosure.getAttribute("aria-expanded")).toBe("true");
  expect(rows()).toHaveLength(14);
  expect(screen.getByRole("button", { name: "Blocked person" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Read Group" })).toBeTruthy();
  for (const name of ["Archived Group", "Hidden Group", "Removed agent"]) {
    expect(screen.queryByText(name)).toBeNull();
  }
  expect(screen.queryByRole("link", { name: "Open full Chats" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "All" }));
  expect(props.onOpenAllChats).toHaveBeenCalledTimes(1);
  fireEvent(groupRow, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  expect(props.onOpenChat).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      level: "channel",
      channel: expect.objectContaining({ id: "group-7", name: "Group 8" }),
    }),
  );
});

it("routes primary click, middle-click and menu actions to the selected destination", async () => {
  directMessages();
  const props = input({
    chats: [group("launch", "Launch", 0)],
    activeSidePanePath: chatTabPath({ kind: "channel", id: "launch" }),
    onOpenInTab: vi.fn(),
    onOpenBeside: vi.fn(),
  });
  await renderSection(props);
  const row = screen.getByRole("button", { name: "Launch" });
  expect(row.getAttribute("aria-current")).toBe("page");
  const nav = expect.objectContaining({
    level: "channel",
    channel: expect.objectContaining({ id: "launch" }),
  });

  fireEvent.click(row);
  fireEvent(row, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  expect(props.onOpenChat).toHaveBeenCalledExactlyOnceWith(nav);
  expect(props.onOpenInTab).toHaveBeenCalledExactlyOnceWith(nav);

  fireEvent.contextMenu(row, { clientX: 20, clientY: 50 });
  let menu = screen.getByRole("menu", { name: "Launch" });
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Open beside" }));
  expect(props.onOpenBeside).toHaveBeenCalledExactlyOnceWith(nav);

  fireEvent.click(screen.getByRole("button", { name: "More actions for Launch" }));
  menu = screen.getByRole("menu", { name: "Launch" });
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Open in tab" }));
  expect(props.onOpenInTab).toHaveBeenCalledTimes(2);
  expect(props.onOpenChat).toHaveBeenCalledTimes(1);
});

it("keeps rows in place until both the pointer and keyboard focus leave the section", async () => {
  directMessages();
  const props = input({ chats: [group("a", "First"), group("b", "Second")] });
  const view = await renderSection(props);
  const section = screen.getByRole("region", { name: "Chats" });
  const [first, second] = rows();
  fireEvent.mouseEnter(section);
  view.rerender(
    <ExplorerChatsSection
      {...props}
      chats={[group("c", "New"), group("a", "First", 0), group("b", "Second")]}
    />,
  );
  expect(rows().slice(0, 2)).toEqual([first, second]);
  act(() => {
    second.focus();
  });
  fireEvent.mouseLeave(section);
  expect(rows().slice(0, 2)).toEqual([first, second]);
  act(() => {
    second.blur();
  });
  expect(rows().map((row) => row.textContent)).toEqual(["New", "Second"]);
});

it("stays unmounted and skips DM reads while workspace Chats are disabled", async () => {
  const change = directMessages([dm("incoming", "Sam", 1)]);
  const props = input({ chatsEnabled: false, chats: [group("old", "Stale Group")] });
  await renderSection(props);
  expect(screen.queryByRole("region", { name: "Chats" })).toBeNull();
  expect(change.readConversations).not.toHaveBeenCalled();
});

it("uses the watcher snapshot to add, rename, and clear a running chat", async () => {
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
  expect(screen.queryByText("Project one")).toBeNull();
  chat = { ...chat, activeRun: true };
  await act(async () => view.rerender(<Sidebar revision={1} />));
  expect(screen.getByRole("img", { name: "Agent is running" })).toBeTruthy();
  expect(screen.getByText("Project one")).toBeTruthy();
  chat = { ...chat, title: "Project two" };
  await act(async () => view.rerender(<Sidebar revision={2} />));
  expect(screen.getByText("Project two")).toBeTruthy();
  chat = { ...chat, activeRun: false };
  await act(async () => view.rerender(<Sidebar revision={3} />));
  expect(screen.queryByText("Project two")).toBeNull();
  expect(listChatUnread).toHaveBeenCalledTimes(4);
});

it("offers New Group and Add an agent from the Chats header + action", async () => {
  directMessages();
  const onNewGroup = vi.fn();
  const onAddAgent = vi.fn();
  const view = await renderSection(
    input({
      chats: [],
      onNewGroup,
      onAddAgent,
    }),
  );

  fireEvent.click(screen.getByTestId("explorer-chats-add"));
  fireEvent.click(await screen.findByTestId("explorer-chats-new-group"));
  expect(onNewGroup).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByTestId("explorer-chats-add"));
  fireEvent.click(await screen.findByTestId("explorer-chats-add-agent"));
  expect(onAddAgent).toHaveBeenCalledOnce();

  // Joined admin with only New Group gets a direct button instead of a one-item menu.
  view.rerender(
    <ExplorerChatsSection
      {...input({
        chats: [],
        onNewGroup,
      })}
    />,
  );
  fireEvent.click(screen.getByTestId("explorer-chats-add"));
  expect(onNewGroup).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("explorer-chats-add-menu")).toBeNull();
});

async function renderSection(props: ExplorerChatsSectionProps) {
  return await act(async () => render(<ExplorerChatsSection {...props} />));
}
