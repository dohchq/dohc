import {
  ChevronDown,
  ChevronRight,
  Dot,
  Hash,
  PanelRight,
  PanelsTopLeft,
  Plus,
  Square,
  UserRound,
} from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { archivedChatsFor, hiddenChatsFor } from "../../settings/archivedChats";
import type { DesktopUserSettings } from "../../settings/userSettings";
import type { ChatUnreadSnapshot } from "../shell/chatUnread";
import { chatEditorPath } from "../shell/chatsNav";
import { ROW_PRESS } from "../ui/controls";
import { AgentGlyph } from "../ui/KindGlyph";
import { Menu, type MenuEntry } from "../ui/Menu";
import { middleClick } from "../ui/middleClick";
import {
  agentChatIdentity,
  isAgentRemoved,
  type ActiveChatFilter,
  type SettingsAgent,
} from "./agentChat";
import { NavRow, SectionActionButton } from "./ChatNavRow";
import { UnreadPill } from "./ChatsControls";
import type { ChatsNav } from "./ChatsView";
import { directPersonName, useDirectConversations } from "./directConversations";

export interface ExplorerChatsSectionProps {
  workspaceId: string;
  chatsEnabled: boolean;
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
}

type ChatDestination = Extract<ChatsNav, { level: "channel" | "direct" }>;
type Row = { nav: ChatDestination; title: string; unread: number; running?: boolean };

export function ExplorerChatsSection(props: ExplorerChatsSectionProps) {
  if (!props.chatsEnabled) return null;
  return <ExplorerChatsSectionBody {...props} />;
}

function ExplorerChatsSectionBody(props: ExplorerChatsSectionProps) {
  const { workspaceId, agentFilter, activeChatPath, activeSidePanePath, onOpenAllChats } = props;
  const openInTab = props.onOpenInTab ?? props.onOpenChat;
  const { state } = useDirectConversations();
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [menu, setMenu] = useState<{
    path: string;
    at: { x: number; y: number };
    fromKeyboard: boolean;
  } | null>(null);
  const order = useRef<{ workspaceId: string; expanded: boolean; paths: string[] }>(null);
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
  for (const { conversationId, person, unread } of conversations) {
    const title = directPersonName(person);
    const nav = { level: "direct" as const, conversationId, title };
    rows.push({ nav, title, unread: person.blocked ? 0 : unread });
  }
  rows.sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0));
  const byPath = new Map(rows.map((row) => [chatEditorPath(row.nav), row]));
  const visible = new Map<string, Row>();
  const previous = order.current;
  const sameList = previous?.workspaceId === workspaceId && previous.expanded === expanded;
  if (sameList && (hovered || focused)) {
    for (const path of previous.paths) {
      const row = byPath.get(path);
      if (row) visible.set(path, row);
    }
  }
  for (const [path, row] of byPath) {
    if (
      expanded ||
      row.unread > 0 ||
      row.running ||
      path === activeChatPath ||
      path === activeSidePanePath
    )
      visible.set(path, row);
  }
  useLayoutEffect(() => {
    order.current = { workspaceId, expanded, paths: [...visible.keys()] };
  });
  const Chevron = expanded ? ChevronDown : ChevronRight;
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
      className="shrink-0 px-1 pt-1"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <div className="group flex h-6 items-center gap-0.5 text-[12px]">
        <button
          type="button"
          className={`${buttonClass} flex-1 font-medium text-ink`}
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(!expanded)}
        >
          <Chevron size={13} aria-hidden /> Chats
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
              <button
                ref={trigger.ref}
                type="button"
                data-testid="explorer-chats-add"
                aria-label="New chat"
                title="New chat"
                aria-haspopup={trigger["aria-haspopup"]}
                aria-expanded={trigger["aria-expanded"]}
                onClick={trigger.onClick}
                className="grid size-6 shrink-0 place-items-center rounded text-subtle group-hover:text-muted hover:bg-hover hover:text-ink"
              >
                <Plus size={13} aria-hidden />
              </button>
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
        <button type="button" className={buttonClass} {...allActions}>
          All
        </button>
      </div>
      <div id={listId} className="max-h-[168px] overflow-y-auto">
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
