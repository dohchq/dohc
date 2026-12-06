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
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import type { DirectConversation } from "@dohc/security-contract/direct-messages";
import { useAccount, useDirectState, useSignIn } from "../account/AccountProvider";
import { unsentChats } from "../conversation/outboxMessages";
import { useOutboxState } from "../conversation/useOutbox";
import { OfflineBand } from "../notices/OfflineBand";
import type { SignIn } from "../server/account";
import { directInitials, directPersonName } from "../server/directStore";
import { phoneWrites, writesIn } from "../server/phoneWrites";
import { launchTimings } from "../startup";
import { views } from "../server/workspaceData";
import type { ChatGroup } from "../server/workspaceReads";
import { markColor, useTheme } from "../theme";
import { ripple, TOUCH } from "../touch";
import { useRowPress } from "../useRowPress";
import { EmptyLine, HoldRow, NoWorkspace, RetryRow } from "../workspace/ListStates";
import { useServerUnreachable } from "../workspace/serverUnreachable";
import { useFailureNotice, useView } from "../workspace/useView";
import { prefetchChat, unreadPrefetch } from "./chatPrefetch";
import { ChatRow } from "./ChatRow";
import { ChatsHeader } from "./ChatsHeader";
import { buildOtherWorkspaceSections, readOtherWorkspaceChats } from "./otherWorkspaceChats";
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
  | { type: "openAction"; key: string; workspaceId: string; label: string }
  | { type: "emptySection"; key: string }
  | { type: "state"; key: string };

const EMPTY_OTHER_CHATS: ReadonlyMap<string, readonly ChatGroup[]> = new Map();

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
  const {
    data,
    apps,
    collections,
    outbox,
    workspaces,
    choosingWorkspace,
    chooseWorkspace,
    cacheRows,
    readCache,
  } = useAccount();
  const { direct, state: directState } = useDirectState();
  const signIn = useSignIn();
  const router = useRouter();
  const [otherChats, setOtherChats] = useState<{
    readonly signIn: SignIn;
    readonly byWorkspace: ReadonlyMap<string, readonly ChatGroup[]>;
  } | null>(null);
  const currentId = current?.id ?? null;
  useEffect(() => {
    if (!currentId || choosingWorkspace || workspaces.status !== "ready") return;
    let cancelled = false;
    void readOtherWorkspaceChats({
      signIn,
      workspaces: workspaces.workspaces,
      currentWorkspaceId: currentId,
      cacheRows,
      memoryCache: readCache,
    }).then((byWorkspace) => {
      if (!cancelled && byWorkspace !== null && signIn.isCurrent()) {
        setOtherChats({ signIn, byWorkspace });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [signIn, currentId, choosingWorkspace, workspaces, cacheRows, readCache]);
  const { state, retry } = useView(current ? views.chats : null);
  const failed = current ? workspaceWords.chatsFailed(current.name) : "";
  useFailureNotice(
    current ? `read:${current.id}:chats` : "read:none:chats",
    failed,
    state,
    retry,
    true,
  );
  const unreachable = useServerUnreachable() !== null;
  const offline = unreachable && state.problem === "offline";
  const directNoticeState = useMemo(
    () => ({
      problem: directState.problem === "offline" && unreachable ? null : directState.problem,
      failures: directState.failures,
    }),
    [directState.problem, directState.failures, unreachable],
  );
  const retryDirect = useCallback(() => {
    direct?.retry();
  }, [direct]);
  useFailureNotice(
    `read:direct:${signIn.origin}:${signIn.userId}`,
    "dohc could not read your direct messages.",
    directNoticeState,
    retryDirect,
    true,
  );
  const groups = current ? state.value : null;
  const kept = useOutboxState(phoneWrites && current ? outbox : null);
  const unsent =
    groups && current
      ? [
          ...unsentChats(
            kept,
            { origin: signIn.origin, accountId: signIn.userId, workspaceId: current.id },
            groups,
          ),
        ]
          .sort()
          .join("\n")
      : "";
  const sections = useMemo(() => {
    const directSection: ChatSection | null =
      directState.conversations.length > 0
        ? {
            key: "direct-people",
            title: workspaceWords.people,
            rows: directState.conversations.map((c) => directRow(c, directState.live)),
          }
        : null;
    if (!current) return directSection ? [directSection] : [];
    const marked = new Set(unsent ? unsent.split("\n") : []);
    const row = (group: ChatGroup) => ({
      ...chatRow(group),
      ...(marked.has(group.id) && { unsent: true }),
    });
    const workspaceSections = groups
      ? SECTIONS.map((section) => ({
          ...section,
          title: section.key === "dm" && directSection ? "Workspace people" : section.title,
          rows: groups.filter((group) => sectionOf(group) === section.key).map(row),
        })).filter((section) => section.rows.length > 0)
      : null;
    const cachedByWorkspace =
      otherChats && otherChats.signIn === signIn && signIn.isCurrent()
        ? otherChats.byWorkspace
        : EMPTY_OTHER_CHATS;
    const otherSections =
      !choosingWorkspace && workspaces.status === "ready"
        ? buildOtherWorkspaceSections(
            workspaces.workspaces,
            current.id,
            cachedByWorkspace,
            markColor,
          )
        : [];
    if (!workspaceSections) return directSection ? [directSection] : null;
    return [...(directSection ? [directSection] : []), ...workspaceSections, ...otherSections];
  }, [
    current,
    groups,
    unsent,
    directState.conversations,
    directState.live,
    choosingWorkspace,
    workspaces,
    otherChats,
    signIn,
  ]);
  const prefetch = useCallback(
    (row: ChatRowData) => {
      if (data && !row.direct && !row.workspaceId) prefetchChat(data, row, writesIn(data));
    },
    [data],
  );
  const openOtherChat = useCallback(
    (workspaceId: string, row: ChatRowData) => {
      chooseWorkspace(workspaceId);
      router.push({
        pathname: "/chat/[id]",
        params: { id: row.id, name: row.name, workspace: workspaceId },
      });
    },
    [chooseWorkspace, router],
  );
  const [warmUnread] = useState(() => unreadPrefetch(writesIn(data)));
  const [pulling, setPulling] = useState(false);
  const openNewMessage = useCallback(() => router.push("/direct-new"), [router]);
  const refresh = useCallback(() => {
    if (!data && !direct) return;
    setPulling(true);
    if (direct?.state().problem) direct.retry();
    void Promise.all([data?.refresh(views.chats), direct?.refresh()]).finally(() =>
      setPulling(false),
    );
  }, [data, direct]);
  useEffect(() => {
    if (current && sections) launchTimings?.mark("chats", state.fromCache ? "cache" : "server");
    if (current && sections && data) {
      warmUnread(data, sections);
      void apps?.warm();
      void collections?.warm();
    }
  }, [current, sections, state.fromCache, data, apps, collections, warmUnread]);
  return (
    <ChatsScreen
      key={current?.id ?? "none"}
      current={current}
      sections={sections}
      onPressIn={current ? prefetch : undefined}
      onNewMessage={phoneWrites ? openNewMessage : undefined}
      onOpenOtherChat={openOtherChat}
      onSwitchWorkspace={chooseWorkspace}
      notice={
        current ? (
          <OfflineBand />
        ) : (
          <>
            <OfflineBand />
            <NoWorkspace />
          </>
        )
      }
      failure={
        current
          ? state.problem && !offline
            ? { label: failed, onRetry: retry }
            : null
          : directState.problem && !sections?.length && !unreachable
            ? { label: "dohc could not read your direct messages.", onRetry: refresh }
            : null
      }
      refresh={data || direct ? { refreshing: pulling, onRefresh: refresh } : undefined}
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
  onOpenOtherChat,
  onSwitchWorkspace,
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
  /** Switches to another workspace and opens one of its cached chats. */
  onOpenOtherChat?: (workspaceId: string, row: ChatRowData) => void;
  /** Switches to an uncached workspace to load its chats. */
  onSwitchWorkspace?: (workspaceId: string) => void;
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
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const items = useMemo<Item[]>(() => {
    if (!sections?.length) return [{ type: "state", key: "state" }];
    return sections.flatMap((section, index) => {
      const defaultClosed = section.defaultCollapsed === true || section.key === "archived";
      const closed = toggled.has(section.key) ? !defaultClosed : defaultClosed;
      const body: Item[] = closed
        ? []
        : section.rows.length > 0
          ? section.rows.map((row) => ({
              type: "row" as const,
              key: row.workspaceId ? `ws:${row.workspaceId}:${row.id}` : row.id,
              row,
            }))
          : section.openAction
            ? [
                {
                  type: "openAction" as const,
                  key: `open-${section.openAction.workspaceId}`,
                  workspaceId: section.openAction.workspaceId,
                  label: section.openAction.label,
                },
              ]
            : section.otherWorkspace
              ? [{ type: "emptySection" as const, key: `empty-${section.key}` }]
              : [];
      return [
        {
          type: "header" as const,
          key: `h-${section.key}`,
          title: section.title,
          collapsed: closed,
          unread: section.rows.some((row) => row.unread),
          first: index === 0,
        },
        ...body,
      ];
    });
  }, [sections, toggled]);
  const toggle = useCallback((key: string) => {
    haptics.tick();
    setToggled((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  const open = useCallback(
    (row: ChatRowData) => {
      if (row.workspaceId) {
        onOpenOtherChat?.(row.workspaceId, row);
        return;
      }
      if (row.direct)
        router.push({ pathname: "/direct/[id]", params: { id: row.id, name: row.name } });
      else router.push({ pathname: "/chat/[id]", params: { id: row.id, name: row.name } });
    },
    [onOpenOtherChat, router],
  );
  const switchWorkspace = useCallback(
    (workspaceId: string) => {
      haptics.tick();
      onSwitchWorkspace?.(workspaceId);
    },
    [onSwitchWorkspace],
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
      ) : item.type === "openAction" ? (
        <OpenWorkspaceRow label={item.label} onPress={() => switchWorkspace(item.workspaceId)} />
      ) : item.type === "emptySection" ? (
        <Text style={[styles.emptySection, { color: theme.muted }]}>{workspaceWords.noChats}</Text>
      ) : (
        placeholder
      ),
    [toggle, open, onPressIn, switchWorkspace, placeholder, theme.muted],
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

function OpenWorkspaceRow({ label, onPress }: { readonly label: string; onPress(): void }) {
  const theme = useTheme();
  const press = useRowPress({ onPress });
  return (
    <Pressable
      {...press.handlers}
      android_ripple={ripple(theme)}
      style={[styles.openRow, press.pressed && { backgroundColor: theme.panel2 }]}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Text style={[styles.openLabel, { color: theme.muted }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  openRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: TOUCH,
    paddingHorizontal: 16,
  },
  openLabel: { fontSize: 16 },
  emptySection: { fontSize: 15, paddingHorizontal: 16, paddingVertical: 10 },
});
