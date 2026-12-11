import { Dot, Hash, PanelRight, PanelsTopLeft, Plus, Square, UserRound } from "lucide-react";
import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { archivedChatsFor, hiddenChatsFor } from "../../settings/archivedChats";
import type { DesktopUserSettings } from "../../settings/userSettings";
import type { ChatUnreadSnapshot } from "../shell/chatUnread";
import { chatEditorPath } from "../shell/chatsNav";
import { ROW_PRESS, SectionActionButton } from "../ui/controls";
import { AgentGlyph } from "../ui/KindGlyph";
import { Menu, MENU_SEPARATOR, type MenuEntry } from "../ui/Menu";
import { middleClick } from "../ui/middleClick";
import {
  agentChatIdentity,
  isAgentRemoved,
  type ActiveChatFilter,
  type SettingsAgent,
} from "./agentChat";
import { NavRow } from "./ChatNavRow";
import { markChatRead, setChatArchived } from "./chatRowActions";
import { chatRowMenuItems, type ChatRowMenuTarget } from "./chatRowMenu";
import { UnreadPill } from "./ChatsControls";
import type { ChatsNav } from "./ChatsView";
import { directPersonName, useDirectConversations } from "./directConversations";

export interface ExplorerChatsSectionProps {
  workspaceId: string;
  chatsEnabled: boolean;
  unavailableCopy?: string;
  chats: ChatUnreadSnapshot["chats"];
  userSettings?: DesktopUserSettings | null;
  agentFilter: Omit<ActiveChatFilter, "settingsAgents"> & {
    settingsAgents: readonly SettingsAgent[];
    inJoinedWorkspace: boolean;
    joinedEnded: boolean;
  };
  activeChatPath?: string | null;
  activeSidePanePath?: string | null;
  onOpenChat: (nav: ChatsNav) => void;
  onOpenInTab?: (nav: ChatsNav) => void;
  onOpenBeside?: (nav: ChatsNav) => void;
  onOpenAllChats: () => void;
  onNewGroup?: () => void;
  onAddAgent?: () => void;
  // Mark as read and Archive report here, as they do from the Chats tab.
  onError?: (message: string, cause?: unknown, retry?: () => void) => void;
  onNotice?: (message: string, undo?: () => void) => void;
}

type ChatDestination = Extract<ChatsNav, { level: "channel" | "direct" }>;
type Row = {
  nav: ChatDestination;
  title: string;
  unread: number;
  running?: boolean;
  markRead?: () => void;
};

const NOTHING = () => undefined;

const noRowActions = {
  markRead: NOTHING,
  setArchived: NOTHING,
  addPeople: NOTHING,
  leave: NOTHING,
  openGroupSettings: NOTHING,
  setAgentEnabled: NOTHING,
  removeAgent: NOTHING,
  hideChat: NOTHING,
};

export function ExplorerChatsSection(props: ExplorerChatsSectionProps) {
  if (!props.chatsEnabled) {
    return props.unavailableCopy ? (
      <div
        data-testid="chats-off"
        className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-sm text-muted"
      >
        {props.unavailableCopy}
      </div>
    ) : null;
  }
  return <ExplorerChatsSectionBody {...props} />;
}

function ExplorerChatsSectionBody(props: ExplorerChatsSectionProps) {
  const { workspaceId, agentFilter, activeChatPath, activeSidePanePath, onOpenAllChats } = props;
  const openInTab = props.onOpenInTab ?? props.onOpenChat;
  const { state, store } = useDirectConversations();
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [menu, setMenu] = useState<{
    path: string;
    at: { x: number; y: number };
    fromKeyboard: boolean;
  } | null>(null);
  const order = useRef<{ workspaceId: string; paths: string[] }>(null);
  const excluded = new Set([
    ...archivedChatsFor(props.userSettings, workspaceId),
    ...hiddenChatsFor(props.userSettings, workspaceId),
  ]);
  const rows: Row[] = [];
  for (const chat of props.chats) {
    const agent = chat.kind === "agent";
    if (excluded.has(chat.channelId)) continue;
    if (agent && (agentFilter.inJoinedWorkspace || isAgentRemoved(chat, agentFilter))) continue;
    const title = agent
      ? agentChatIdentity(
          { agentId: chat.agentId, name: chat.title ?? "Agent chat" },
          agentFilter.settingsAgents,
        ).label
      : (chat.title ?? "Group");
    const unread = !agent && agentFilter.joinedEnded ? 0 : chat.unreadCount;
    rows.push({
      title,
      unread,
      running: chat.activeRun === true,
      nav: {
        level: "channel",
        channel: {
          id: chat.channelId,
          kind: chat.kind,
          agentId: chat.agentId,
          name: title,
          slug: title,
          unreadCount: unread,
          createdAtMs: 0,
          updatedAtMs: 0,
          threadCount: 0,
        },
      },
    });
  }
  const conversations = state.status === "ready" ? state.conversations : [];
  for (const { conversationId, person, unread, last } of conversations) {
    const title = directPersonName(person);
    const nav = { level: "direct" as const, conversationId, title };
    rows.push({
      nav,
      title,
      unread: person.blocked ? 0 : unread,
      markRead: () => store.markRead(conversationId, last.seq),
    });
  }
  rows.sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0));
  const byPath = new Map(rows.map((row) => [chatEditorPath(row.nav), row]));
  const visible = new Map<string, Row>();
  const previous = order.current;
  if (previous?.workspaceId === workspaceId && (hovered || focused)) {
    for (const path of previous.paths) {
      const row = byPath.get(path);
      if (row) visible.set(path, row);
    }
  }
  for (const [path, row] of byPath) visible.set(path, row);
  useLayoutEffect(() => {
    order.current = { workspaceId, paths: [...visible.keys()] };
  });
  const buttonClass = `dohc-focus-row flex h-6 items-center gap-1.5 rounded px-1.5 text-left transition-colors ${ROW_PRESS} hover:bg-hover`;
  const openAll = (event: MouseEvent) => {
    event.preventDefault();
    onOpenAllChats();
  };
  const allActions = { onClick: openAll, ...middleClick(onOpenAllChats) };
  const menuRow = menu ? visible.get(menu.path) : undefined;
  const menuItems: MenuEntry[] = [];
  if (menuRow) {
    menuItems.push({
      id: "open-in-tab",
      label: "Open in tab",
      icon: <PanelsTopLeft size={14} aria-hidden />,
      onSelect: () => openInTab(menuRow.nav),
    });
    const openBeside = props.onOpenBeside;
    if (openBeside) {
      menuItems.push({
        id: "open-beside",
        label: "Open beside",
        icon: <PanelRight size={14} aria-hidden />,
        onSelect: () => openBeside(menuRow.nav),
      });
    }
    const rowItems = rowMenuItems(menuRow);
    if (rowItems.length > 0) menuItems.push(MENU_SEPARATOR, ...rowItems);
  }
  // The row's own actions, as its menu in the Chats tab lists them. Actions that need the chat's
  // details, such as Add people or Leave Group, stay in the Chats tab.
  function rowMenuItems(row: Row): MenuEntry[] {
    const onError = props.onError;
    if (!onError) return [];
    const unread = row.unread > 0;
    const { nav } = row;
    if (nav.level === "direct")
      return row.markRead
        ? chatRowMenuItems(
            { kind: "person", unread, block: null },
            { ...noRowActions, markRead: row.markRead },
          )
        : [];
    const channel = { workspaceId, channelId: nav.channel.id, label: row.title, onError };
    const target: ChatRowMenuTarget =
      nav.channel.kind === "agent"
        ? {
            kind: "agent",
            unread,
            archived: false,
            removed: false,
            enabled: null,
            canRemove: false,
          }
        : {
            kind: "group",
            unread,
            archived: false,
            canAddPeople: false,
            canLeave: false,
            hasSettings: false,
            hasFolder: false,
          };
    return chatRowMenuItems(target, {
      ...noRowActions,
      markRead: () =>
        void markChatRead({ ...channel, current: () => workspaceRef.current === workspaceId }),
      setArchived: (archived) =>
        void setChatArchived({ ...channel, archived, onNotice: props.onNotice }),
    });
  }
  const createItems: MenuEntry[] = [];
  if (props.onNewGroup) {
    createItems.push({
      id: "new-group",
      label: "New Group",
      testId: "explorer-chats-new-group",
      icon: <Hash size={14} aria-hidden />,
      onSelect: props.onNewGroup,
    });
  }
  if (props.onAddAgent) {
    createItems.push({
      id: "add-agent",
      label: "Add an agent",
      testId: "explorer-chats-add-agent",
      icon: <AgentGlyph size={14} aria-hidden />,
      onSelect: props.onAddAgent,
    });
  }
  return (
    <section
      aria-label="Chats"
      className="flex min-h-0 flex-1 flex-col px-1 pt-1"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <div className="group flex h-6 shrink-0 items-center justify-end gap-0.5 text-[12px]">
        <button
          type="button"
          data-testid="chats-open-tab"
          title="Open Chats in tab"
          className={`${buttonClass} mr-auto text-muted hover:text-ink`}
          {...allActions}
        >
          All chats
        </button>
        {createItems.length > 1 ? (
          <Menu
            label="Start a chat"
            items={createItems}
            open={createMenuOpen}
            onOpenChange={setCreateMenuOpen}
            width={200}
            menuTestId="explorer-chats-add-menu"
            trigger={(trigger) => (
              <SectionActionButton {...trigger} testId="explorer-chats-add" label="New chat">
                <Plus size={13} aria-hidden />
              </SectionActionButton>
            )}
          />
        ) : createItems.length === 1 && props.onNewGroup ? (
          <SectionActionButton
            testId="explorer-chats-add"
            label="New Group"
            onClick={props.onNewGroup}
          >
            <Plus size={13} aria-hidden />
          </SectionActionButton>
        ) : createItems.length === 1 && props.onAddAgent ? (
          <SectionActionButton
            testId="explorer-chats-add"
            label="Add an agent"
            onClick={props.onAddAgent}
          >
            <Plus size={13} aria-hidden />
          </SectionActionButton>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-2">
        {visible.size === 0 ? (
          <p className="m-0 px-2 py-2 text-[12px] leading-4 text-muted">No chats yet.</p>
        ) : null}
        {[...visible].map(([path, row]) => {
          const group = row.nav.level === "channel" && row.nav.channel.kind === "channel";
          const Icon = row.nav.level === "direct" ? UserRound : group ? Hash : AgentGlyph;
          const unread = row.unread > 0;
          return (
            <NavRow
              key={path}
              testId="explorer-chat-row"
              active={path === activeChatPath || path === activeSidePanePath}
              className={`rounded-md ${ROW_PRESS}`}
              unread={unread}
              label={row.title}
              title={row.title}
              onClick={() => props.onOpenChat(row.nav)}
              onMiddleClick={() => openInTab(row.nav)}
              onMenu={(at, fromKeyboard) => setMenu({ path, at, fromKeyboard })}
              menuOpen={menu?.path === path}
              icon={<Icon size={13} aria-hidden className="shrink-0 text-muted" />}
              mark={row.running && <Square size={8} role="img" aria-label="Agent is running" />}
              trailing={
                group ? (
                  unread && <Dot size={14} strokeWidth={5} role="img" aria-label="Unread" />
                ) : (
                  <UnreadPill count={row.unread} testId="explorer-chat-unread" />
                )
              }
            />
          );
        })}
      </div>
      {menu && menuRow ? (
        <Menu
          key={`${menu.path}:${menu.at.x}:${menu.at.y}`}
          label={menuRow.title}
          items={menuItems}
          at={menu.at}
          fromKeyboard={menu.fromKeyboard}
          open
          onOpenChange={(open) => {
            if (!open) setMenu(null);
          }}
        />
      ) : null}
    </section>
  );
}
