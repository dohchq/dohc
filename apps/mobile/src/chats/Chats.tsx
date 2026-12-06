import { workspaceWords } from "@dohc/interface-words/workspace";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { haptics } from "../haptics";
import { Stack, useRouter, useScrollToTop } from "expo-router";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import type { DirectConversation } from "@dohc/security-contract/direct-messages";
import { useAccount, useDirectState, useSignIn } from "../account/AccountProvider";
import { unsentChats } from "../conversation/outboxMessages";
import { useOutboxState } from "../conversation/useOutbox";
import { OfflineBand } from "../notices/OfflineBand";
import { directInitials, directPersonName } from "../server/directStore";
import { phoneWrites, writesIn } from "../server/phoneWrites";
import { launchTimings } from "../startup";
import { views } from "../server/workspaceData";
import type { ChatGroup } from "../server/workspaceReads";
import { markColor, useTheme } from "../theme";
import { EmptyLine, HoldRow, NoWorkspace, RetryRow } from "../workspace/ListStates";
import { useServerUnreachable } from "../workspace/serverUnreachable";
import { useFailureNotice, useView } from "../workspace/useView";
import { prefetchChat, unreadPrefetch } from "./chatPrefetch";
import { ChatRow } from "./ChatRow";
import { ChatsHeader } from "./ChatsHeader";
import { SectionHeader } from "./SectionHeader";
import type { ChatRowData, ChatSection, PhoneWorkspace } from "./types";
import { useWorkspaces } from "./Workspaces";

type Item =
  | {
      type: "header";
      key: string;
      title: string;
      collapsed: boolean;
      unread: boolean;
      first: boolean;
    }
  | { type: "row"; key: string; row: ChatRowData }
  | { type: "state"; key: string };

const keyOf = (item: Item) => item.key;
const typeOf = (item: Item) => item.type;

function directRow(conversation: DirectConversation, live: boolean): ChatRowData {
  const name = directPersonName(conversation.person);
  const blocked = conversation.person.blocked;
  const unread = live && !blocked && conversation.unread > 0;
  return {
    id: conversation.conversationId,
    kind: "person",
    name,
    unread,
    ...(unread ? { count: conversation.unread } : {}),
    ...(blocked ? { blocked: true } : {}),
    initials: directInitials(name),
    hue: markColor(conversation.person.personId),
    direct: true,
  };
}

// Chats in a signed-in build, from the server's reads. A sample build feeds ChatsScreen its own sections instead
// (app/(tabs)/(chats)/index.tsx).
export function ServerChats() {
  const { current } = useWorkspaces();
  const router = useRouter();
  const { direct, state: directState } = useDirectState();
  const directSection = useMemo<ChatSection | null>(
    () =>
      directState.conversations.length > 0
        ? {
            key: "direct-people",
            title: workspaceWords.people,
            rows: directState.conversations.map((c) => directRow(c, directState.live)),
          }
        : null,
    [directState.conversations, directState.live],
  );
  const [pulling, setPulling] = useState(false);
  const unreachable = useServerUnreachable() !== null;
  const openNewMessage = useCallback(() => router.push("/direct-new"), [router]);
  const onNewMessage = phoneWrites ? openNewMessage : undefined;
  const refreshDirect = useCallback(() => {
    if (!direct) return;
    setPulling(true);
    if (direct.state().problem) direct.retry();
    void direct.refresh().finally(() => setPulling(false));
  }, [direct]);
  if (current) {
    return (
      <ServerChatList
        key={current.id}
        workspace={current}
        directSection={directSection}
        onRefreshDirect={() => {
          if (direct?.state().problem) direct.retry();
          return direct?.refresh();
        }}
        onNewMessage={onNewMessage}
      />
    );
  }
  return (
    <ChatsScreen
      current={null}
      sections={directSection ? [directSection] : []}
      notice={
        <>
          <OfflineBand />
          <NoWorkspace />
        </>
      }
      onNewMessage={onNewMessage}
      failure={
        directState.problem && !directSection && !unreachable
          ? { label: "dohc could not read your direct messages.", onRetry: refreshDirect }
          : null
      }
      refresh={direct ? { refreshing: pulling, onRefresh: refreshDirect } : undefined}
    />
  );
}

const SECTIONS: readonly { key: ChatGroup["kind"] | "archived"; title: string }[] = [
  { key: "group", title: workspaceWords.groups },
  { key: "dm", title: workspaceWords.people },
  { key: "agent", title: workspaceWords.agents },
  // Last and folded, as the desktop's sidebar has it.
  { key: "archived", title: workspaceWords.archived },
];
const sectionOf = (group: ChatGroup) => (group.archived ? "archived" : group.kind);

// The server keeps no colour for a person, so their mark takes a fill by their chat's ID, as a workspace's does. As on
// the desktop, an unread chat's name is bold, and a person or an agent also shows its count; a group shows none.
function chatRow(group: ChatGroup): ChatRowData {
  const kind = group.kind === "dm" ? "person" : group.kind;
  const unread = group.unreadCount > 0;
  if (kind === "group") return { id: group.id, kind, name: group.name, unread };
  const count = unread ? { count: group.unreadCount } : {};
  if (kind === "agent") return { id: group.id, kind, name: group.name, unread, ...count };
  const initials = directInitials(group.name);
  return {
    id: group.id,
    kind,
    name: group.name,
    unread,
    ...count,
    initials,
    hue: markColor(group.id),
  };
}

function ServerChatList({
  workspace,
  directSection,
  onRefreshDirect,
  onNewMessage,
}: {
  workspace: PhoneWorkspace;
  directSection: ChatSection | null;
  onRefreshDirect?: () => Promise<void> | undefined;
  onNewMessage?: () => void;
}) {
  const { data, apps, collections, outbox } = useAccount();
  const signIn = useSignIn();
  const { state, retry } = useView(views.chats);
  const failed = workspaceWords.chatsFailed(workspace.name);
  useFailureNotice(`read:${workspace.id}:chats`, failed, state, retry, true);
  const offline = useServerUnreachable() !== null && state.problem === "offline";
  const groups = state.value;
  const kept = useOutboxState(phoneWrites ? outbox : null);
  const scope = { origin: signIn.origin, accountId: signIn.userId, workspaceId: workspace.id };
  const unsent = groups ? [...unsentChats(kept, scope, groups)].sort().join("\n") : "";
  const sections = useMemo(() => {
    const marked = new Set(unsent ? unsent.split("\n") : []);
    const row = (group: ChatGroup) => ({
      ...chatRow(group),
      ...(marked.has(group.id) && { unsent: true }),
    });
    const workspaceSections = groups
      ? SECTIONS.map((section) => ({
          ...section,
          rows: groups.filter((group) => sectionOf(group) === section.key).map(row),
        })).filter((section) => section.rows.length > 0)
      : null;
    if (!workspaceSections) return directSection ? [directSection] : null;
    return directSection ? [directSection, ...workspaceSections] : workspaceSections;
  }, [groups, unsent, directSection]);
  const prefetch = useCallback(
    (row: ChatRowData) => {
      if (data && !row.direct) prefetchChat(data, row, writesIn(data));
    },
    [data],
  );
  const [warmUnread] = useState(() => unreadPrefetch(writesIn(data)));
  const [pulling, setPulling] = useState(false);
  const refresh = useCallback(() => {
    if (!data) return;
    setPulling(true);
    void Promise.all([data.refresh(views.chats), onRefreshDirect?.()]).finally(() =>
      setPulling(false),
    );
  }, [data, onRefreshDirect]);
  useEffect(() => {
    if (sections) launchTimings?.mark("chats", state.fromCache ? "cache" : "server");
    if (sections && data) {
      warmUnread(data, sections);
      void apps?.warm();
      void collections?.warm();
    }
  }, [sections, state.fromCache, data, apps, collections, warmUnread]);
  return (
    <ChatsScreen
      current={workspace}
      sections={sections}
      onPressIn={prefetch}
      onNewMessage={onNewMessage}
      notice={<OfflineBand />}
      failure={state.problem && !offline ? { label: failed, onRetry: retry } : null}
      refresh={{ refreshing: pulling, onRefresh: refresh }}
    />
  );
}

/**
 * The Chats tab from either source: the workspace's header, then each section's chats under a header that folds all of
 * them away, unread ones too. Key it by workspace, so one workspace's folded sections don't carry over to another.
 */
export function ChatsScreen({
  current,
  sections,
  failure,
  notice,
  list,
  refresh,
  onPressIn,
  onNewMessage,
}: {
  current: PhoneWorkspace | null;
  /** Null while the chats are read. */
  sections: readonly ChatSection[] | null;
  /** Why the chats could not be read, with Try again. */
  failure?: { readonly label: string; onRetry(): void } | null;
  /** Between the header and the list: why no workspace is open, or the sample's band. */
  notice?: ReactNode;
  list?: RefObject<LegendListRef | null>;
  /** Pull to refresh: reads the chats again, with the spinner while that read runs. */
  refresh?: { readonly refreshing: boolean; onRefresh(): void };
  /** A finger is on a chat's row, before it opens. */
  onPressIn?: (row: ChatRowData) => void;
  /** Opens the new direct message sheet in signed-in builds. */
  onNewMessage?: () => void;
}) {
  const theme = useTheme();
  const router = useRouter();
  // Tapping Chats again scrolls back to the top. iOS's tab bar finds the list itself; Android's looks only down the
  // screen's first views, where the header is.
  const own = useRef<LegendListRef>(null);
  const listRef = list ?? own;
  useScrollToTop(listRef as RefObject<LegendListRef>);
  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const next = event.nativeEvent.contentOffset.y > 0;
    if (next !== scrolledRef.current) {
      scrolledRef.current = next;
      setScrolled(next);
    }
  }, []);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set(["archived"]));
  const items = useMemo<Item[]>(() => {
    if (!sections?.length) return [{ type: "state", key: "state" }];
    return sections.flatMap((section, index) => {
      const closed = collapsed.has(section.key);
      return [
        {
          type: "header" as const,
          key: `h-${section.key}`,
          title: section.title,
          collapsed: closed,
          unread: section.rows.some((row) => row.unread),
          first: index === 0,
        },
        ...(closed ? [] : section.rows.map((row) => ({ type: "row" as const, key: row.id, row }))),
      ];
    });
  }, [sections, collapsed]);
  const toggle = useCallback((key: string) => {
    haptics.tick();
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  const open = useCallback(
    (row: ChatRowData) =>
      row.direct
        ? router.push({ pathname: "/direct/[id]", params: { id: row.id, name: row.name } })
        : router.push({ pathname: "/chat/[id]", params: { id: row.id, name: row.name } }),
    [router],
  );
  const placeholder = useMemo(
    () =>
      failure ? (
        <RetryRow label={failure.label} onRetry={failure.onRetry} />
      ) : sections ? (
        <EmptyLine text={workspaceWords.noChats} />
      ) : (
        <HoldRow />
      ),
    [failure, sections],
  );
  const renderItem = useCallback(
    ({ item }: { item: Item }) =>
      item.type === "header" ? (
        <SectionHeader
          title={item.title}
          collapsed={item.collapsed}
          unread={item.unread}
          first={item.first}
          onToggle={() => toggle(item.key.slice(2))}
        />
      ) : item.type === "row" ? (
        <ChatRow row={item.row} onPress={open} onPressIn={onPressIn} />
      ) : (
        placeholder
      ),
    [toggle, open, onPressIn, placeholder],
  );
  const showList = current !== null || Boolean(sections?.length) || Boolean(failure);
  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <Stack.Screen options={{ headerShown: false }} />
      <ChatsHeader workspace={current} scrolled={scrolled} onNewMessage={onNewMessage} />
      {notice}
      {showList ? (
        <LegendList
          ref={listRef}
          data={items}
          keyExtractor={keyOf}
          getItemType={typeOf}
          estimatedItemSize={44}
          recycleItems
          scrollEventThrottle={32}
          onScroll={onScroll}
          contentContainerStyle={{ paddingTop: 0, paddingBottom: 120 }}
          {...(refresh ?? {})}
          renderItem={renderItem}
        />
      ) : null}
    </View>
  );
}
