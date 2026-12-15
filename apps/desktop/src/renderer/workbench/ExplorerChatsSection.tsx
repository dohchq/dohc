import {
  ArrowUpRight,
  Dot,
  Hash,
  MessagesSquare,
  PanelRight,
  PanelsTopLeft,
  Search,
  Square,
  SquarePen,
} from "lucide-react";
import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { archivedChatsFor, hiddenChatsFor } from "../../settings/archivedChats";
import type { DesktopUserSettings } from "../../settings/userSettings";
import type { ChatUnreadSnapshot } from "../shell/chatUnread";
import { chatEditorPath } from "../shell/chatsNav";
import { CHATS_TAB_PATH } from "./workbenchState";
import {
  EmptyState,
  PrimaryButton,
  ROW_PRESS,
  SecondaryButton,
  SectionActionButton,
} from "../ui/controls";
import { AgentGlyph } from "../ui/KindGlyph";
import { Menu, MENU_SEPARATOR, type MenuEntry, type MenuItem } from "../ui/Menu";
import { middleClick } from "../ui/middleClick";
import {
  agentChatIdentity,
  isAgentRemoved,
  type ActiveChatFilter,
  type SettingsAgent,
} from "./agentChat";
import { ChatAvatar } from "./ChatAvatar";
import type { ActorPresentation } from "../../ipc/bridgeContract";
import { NavRow } from "./ChatNavRow";
import { markChatRead, setChatArchived } from "./chatRowActions";
import { chatRowMenuItems, type ChatRowMenuTarget } from "./chatRowMenu";
import { UnreadPill } from "./ChatsControls";
import type { ChatsNav } from "./ChatsView";
import {
  directPersonName,
  directPresentation,
  useDirectConversations,
} from "./directConversations";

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
  presentation?: ActorPresentation;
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

export function workspaceChatRows(
  props: Pick<ExplorerChatsSectionProps, "workspaceId" | "userSettings" | "chats" | "agentFilter">,
) {
  const { workspaceId, agentFilter } = props;
  const excluded = new Set([
    ...archivedChatsFor(props.userSettings, workspaceId),
    ...hiddenChatsFor(props.userSettings, workspaceId),
  ]);
  const rows: Row[] = [];
  for (const chat of props.chats) {
    const agent = chat.kind === "agent";
    if (excluded.has(chat.channelId)) continue;
    if (agent && (agentFilter.inJoinedWorkspace || isAgentRemoved(chat, agentFilter))) continue;
    const identity = agent
      ? agentChatIdentity(
          { agentId: chat.agentId, name: chat.title ?? "Agent chat" },
          agentFilter.settingsAgents,
        )
      : null;
    const title = identity?.label ?? chat.title ?? "Group";
    const unread = !agent && agentFilter.joinedEnded ? 0 : chat.unreadCount;
    rows.push({
      title,
      unread,
      presentation: identity?.presentation,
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
  return rows;
}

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
  const { workspaceId, activeChatPath, activeSidePanePath, onOpenAllChats } = props;
  const allOpen = activeChatPath === CHATS_TAB_PATH;
  const openInTab = props.onOpenInTab ?? props.onOpenChat;
  const { state, store } = useDirectConversations();
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  const [query, setQuery] = useState("");
  useLayoutEffect(() => setQuery(""), [workspaceId]);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [menu, setMenu] = useState<{
    path: string;
    at: { x: number; y: number };
    fromKeyboard: boolean;
  } | null>(null);
  const order = useRef<{ workspaceId: string; paths: string[] }>(null);
  const rows = workspaceChatRows(props);
  const conversations = state.status === "ready" ? state.conversations : [];
  for (const { conversationId, person, unread, last } of conversations) {
    const title = directPersonName(person);
    const nav = { level: "direct" as const, conversationId, title };
    rows.push({
      nav,
      title,
      presentation: directPresentation(
        person.personId,
        state.status === "ready" ? state.viewerId : null,
      ),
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
  const needle = query.trim().toLowerCase();
  const matches = [...visible].filter(
    ([, row]) => !needle || row.title.toLowerCase().includes(needle),
  );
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
  const createItems: (MenuItem & { label: string })[] = [];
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
      className="@container/chats flex min-h-0 flex-1 flex-col"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      {visible.size > 0 || query || allOpen ? (
        <div className="flex shrink-0 items-center gap-1.5 px-2.5 py-3">
          <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border border-line bg-bg px-2.5 text-subtle focus-within:border-focus">
            <Search size={14} aria-hidden className="shrink-0 @max-[12rem]/chats:hidden" />
            <input
              type="search"
              placeholder="Find a chat"
              aria-label="Find a chat"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.stopPropagation();
                  event.preventDefault();
                  setQuery("");
                } else if (
                  event.key === "Enter" &&
                  !event.nativeEvent.isComposing &&
                  matches.length === 1
                ) {
                  props.onOpenChat(matches[0][1].nav);
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-subtle"
            />
          </label>
          {createItems.length > 1 ? (
            <Menu
              label="Start a chat"
              items={createItems}
              open={createMenuOpen}
              onOpenChange={setCreateMenuOpen}
              width={200}
              menuTestId="explorer-chats-add-menu"
              trigger={(trigger) => (
                <SectionActionButton
                  {...trigger}
                  className="size-8 bg-bg text-ink ring-1 ring-inset ring-line @max-[12rem]/chats:size-6"
                  testId="explorer-chats-add"
                  label="New chat"
                >
                  <SquarePen size={16} aria-hidden />
                </SectionActionButton>
              )}
            />
          ) : createItems[0] ? (
            <SectionActionButton
              className="size-8 bg-bg text-ink ring-1 ring-inset ring-line @max-[12rem]/chats:size-6"
              testId="explorer-chats-add"
              label={createItems[0].label}
              onClick={createItems[0].onSelect}
            >
              <SquarePen size={16} aria-hidden />
            </SectionActionButton>
          ) : null}
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {visible.size === 0 && !query ? (
          allOpen ? (
            <p className="px-3 py-2 text-[13px] text-muted">No active chats.</p>
          ) : (
            <div className="mx-auto flex max-w-64 flex-col items-center gap-5 px-2 pt-[clamp(1.5rem,12vh,7rem)]">
              <div aria-hidden className="relative h-20 w-28">
                <span className="absolute left-1 top-2 flex h-12 w-[4.5rem] -rotate-[8deg] flex-col justify-center gap-1.5 rounded-2xl rounded-bl-sm border border-line bg-bg px-3">
                  <span className="h-1 w-10 rounded-full bg-hue-teal/60" />
                  <span className="h-1 w-7 rounded-full bg-hue-teal/25" />
                </span>
                <span className="absolute right-1 bottom-1 flex h-11 w-16 rotate-[8deg] items-center justify-center gap-1.5 rounded-2xl rounded-br-sm bg-hue-teal text-bg ring-[3px] ring-panel">
                  {[0, 1, 2].map((i) => (
                    <span key={i} className="size-1.5 rounded-full bg-current" />
                  ))}
                </span>
              </div>
              {createItems.length ? (
                <>
                  <h3 className="m-0 text-center font-serif text-xl tracking-tight text-ink">
                    Start a chat
                  </h3>
                  <div className="flex w-full max-w-48 flex-col gap-2">
                    {createItems.map((item, index) => {
                      const Button = index === 0 ? PrimaryButton : SecondaryButton;
                      return (
                        <Button
                          key={item.id}
                          data-testid={item.testId}
                          onClick={item.onSelect}
                          className="flex items-center justify-center gap-2 @max-[12rem]/chats:px-1"
                        >
                          {item.icon}
                          {item.label}
                        </Button>
                      );
                    })}
                  </div>
                </>
              ) : (
                <span className="text-[13px] text-muted">No chats to show.</span>
              )}
            </div>
          )
        ) : matches.length === 0 ? (
          <div className="flex py-6">
            <EmptyState icon={Search} title="No matching chats" />
          </div>
        ) : null}
        {matches.map(([path, row]) => {
          const group = row.nav.level === "channel" && row.nav.channel.kind === "channel";
          const unread = row.unread > 0;
          const beside = path === activeSidePanePath;
          return (
            <NavRow
              key={path}
              testId="explorer-chat-row"
              active={path === activeChatPath}
              spacious
              className={`rounded-md ${ROW_PRESS}`}
              unread={unread}
              label={row.title}
              title={beside ? `${row.title} · In side panel` : row.title}
              onClick={() => props.onOpenChat(row.nav)}
              onMiddleClick={() => openInTab(row.nav)}
              onMenu={(at, fromKeyboard) => setMenu({ path, at, fromKeyboard })}
              menuOpen={menu?.path === path}
              icon={
                row.presentation ? (
                  <ChatAvatar
                    name={row.title}
                    kind={row.nav.level === "direct" ? "human" : "agent"}
                    presentation={row.presentation}
                    size="comment"
                  />
                ) : (
                  <span
                    aria-hidden
                    className="grid size-7 shrink-0 place-items-center rounded-lg bg-hue-teal/10 text-hue-teal"
                  >
                    <Hash size={15} />
                  </span>
                )
              }
              mark={
                (beside || row.running) && (
                  <>
                    {beside && (
                      <PanelRight size={14} className="shrink-0 text-accent" aria-hidden />
                    )}
                    {row.running && <Square size={8} role="img" aria-label="Agent is running" />}
                  </>
                )
              }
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
      <div className="mx-2 shrink-0 border-t border-line py-2">
        <button
          type="button"
          data-testid="chats-open-tab"
          title="Open Chats in tab"
          aria-current={allOpen ? "page" : undefined}
          className={`dohc-focus-row flex h-9 w-full items-center gap-2 rounded-lg px-2 text-[13px] font-medium transition-colors ${allOpen ? "bg-selected text-ink" : "text-muted hover:bg-hover hover:text-ink"} ${ROW_PRESS}`}
          {...allActions}
        >
          <MessagesSquare size={16} aria-hidden />
          All chats
          {!allOpen && <ArrowUpRight size={14} className="ml-auto" aria-hidden />}
        </button>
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
