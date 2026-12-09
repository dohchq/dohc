import { workspaceWords } from "@dohc/interface-words/workspace";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { haptics } from "../haptics";
import { Stack, useIsFocused, useRouter, useScrollToTop } from "expo-router";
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
import { ActionPill } from "../notices/ActionPill";
import { OfflineBand } from "../notices/OfflineBand";
import { directInitials, directPersonName } from "../server/directStore";
import { phoneWrites, writesIn } from "../server/phoneWrites";
import { markLaunch } from "../startup";
import { views } from "../server/workspaceData";
import type { ChatGroup } from "../server/workspaceReads";
import { markColor, useTheme } from "../theme";
import { EmptyLine, HoldRow, NoWorkspace, RetryRow } from "../workspace/ListStates";
import { useServerUnreachable } from "../workspace/serverUnreachable";
import { useFailureNotice, useView } from "../workspace/useView";
import { prefetchChat, unreadPrefetch } from "./chatPrefetch";
import { ChatRow } from "./ChatRow";
import { ChatsHeader } from "./ChatsHeader";
import {
  buildChatsListItems,
  buildOtherWorkspaceSections,
  readOtherWorkspaceChats,
  type ChatsListItem,
  type OtherWorkspaceSection,
} from "./otherWorkspaceChats";
import { SectionHeader } from "./SectionHeader";
import type { ChatRowData, ChatSection, PhoneWorkspace } from "./types";
import { useWorkspaces } from "./Workspaces";

const EMPTY_OTHER_CHATS: ReadonlyMap<string, readonly ChatGroup[]> = new Map();

const keyOf = (item: ChatsListItem) => item.key;
const typeOf = (item: ChatsListItem) => item.type;
/** How long the chat list's cache writes settle before other workspaces' chats are read again. */
const OTHER_READ_SETTLE_MS = 500;

/** Whether two rows draw the same: every field they hold is the same. */
function sameRow(a: ChatRowData, b: ChatRowData): boolean {
  const keys = Object.keys(a) as (keyof ChatRowData)[];
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * Keeps each row's object while it draws the same, so a read that changes one chat makes no new object for another,
 * and its row skips drawing again.
 */
function useKeptRows(): (row: ChatRowData) => ChatRowData {
  const [kept] = useState(() => new Map<string, ChatRowData>());
  return useCallback(
    (row: ChatRowData) => {
      const key = `${row.direct ? "direct" : (row.workspaceId ?? "")}:${row.id}`;
      const known = kept.get(key);
      if (known && sameRow(known, row)) return known;
      kept.set(key, row);
      return row;
    },
    [kept],
  );
}

/** Whether two cached chat lists draw the same other-workspace rows: those show each chat's name and kind only. */
const sameOtherChats = (a: readonly ChatGroup[], b: readonly ChatGroup[]) =>
  a.length === b.length &&
  a.every((group, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      group.id === other.id &&
      group.name === other.name &&
      group.kind === other.kind &&
      group.archived === other.archived
    );
  });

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
  } = useAccount();
  const { direct, state: directState } = useDirectState();
  const signIn = useSignIn();
  const router = useRouter();
  const [otherChats, setOtherChats] = useState(EMPTY_OTHER_CHATS);
  const [cacheVersion, setCacheVersion] = useState(0);
  // Any workspace's chat list written to the cache may be another's. While Chats is hidden, as when a chat is open and
  // its own list keeps changing, the other workspaces are read once when Chats shows again; while it shows, once a
  // burst of writes settles.
  const focused = useIsFocused();
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const writtenRef = useRef(false);
  useEffect(() => {
    let settle: ReturnType<typeof setTimeout> | null = null;
    const stop = cacheRows.onViewWritten?.(views.chats.id, () => {
      writtenRef.current = true;
      if (!focusedRef.current || settle !== null) return;
      settle = setTimeout(() => {
        settle = null;
        if (!focusedRef.current) return;
        writtenRef.current = false;
        setCacheVersion((v) => v + 1);
      }, OTHER_READ_SETTLE_MS);
    });
    return () => {
      if (settle !== null) clearTimeout(settle);
      stop?.();
    };
  }, [cacheRows]);
  useEffect(() => {
    if (!focused || !writtenRef.current) return;
    writtenRef.current = false;
    setCacheVersion((v) => v + 1);
  }, [focused]);
  const currentId = current?.id ?? null;
  useEffect(() => {
    if (!currentId || choosingWorkspace || workspaces.status !== "ready") return;
    let cancelled = false;
    void readOtherWorkspaceChats({
      signIn,
      workspaces: workspaces.workspaces,
      currentWorkspaceId: currentId,
      cacheRows,
    }).then((byScope) => {
      if (cancelled || byScope === null || !signIn.isCurrent()) return;
      // A read that draws the same rows keeps the map, so no other workspace's row draws again.
      setOtherChats((previous) =>
        previous.size === byScope.size &&
        [...byScope].every(([scope, groups]) => {
          const known = previous.get(scope);
          return known !== undefined && sameOtherChats(known, groups);
        })
          ? previous
          : byScope,
      );
    });
    return () => {
      cancelled = true;
    };
  }, [signIn, currentId, choosingWorkspace, workspaces, cacheRows, cacheVersion]);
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
  const keepRow = useKeptRows();
  const { sections, activeState } = useMemo(() => {
    const directSection: ChatSection | null =
      directState.conversations.length > 0
        ? {
            key: "direct-people",
            title: workspaceWords.people,
            rows: directState.conversations.map((c) => keepRow(directRow(c, directState.live))),
          }
        : null;
    if (!current) return { sections: directSection ? [directSection] : [], activeState: undefined };
    const marked = new Set(unsent ? unsent.split("\n") : []);
    const row = (group: ChatGroup) =>
      keepRow({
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
    if (!workspaceSections)
      return {
        sections: directSection ? [directSection] : null,
        activeState: "loading" as const,
      };
    return {
      sections: directSection ? [directSection, ...workspaceSections] : workspaceSections,
      activeState: workspaceSections.length === 0 ? ("empty" as const) : undefined,
    };
  }, [current, groups, unsent, directState.conversations, directState.live, keepRow]);
  const otherSections = useMemo(
    () =>
      !current || choosingWorkspace || workspaces.status !== "ready" || !signIn.isCurrent()
        ? []
        : buildOtherWorkspaceSections(
            signIn,
            workspaces.workspaces,
            current.id,
            otherChats,
            (group, workspaceId) => keepRow({ ...chatRow(group), workspaceId }),
          ),
    [current, choosingWorkspace, workspaces, otherChats, signIn, keepRow],
  );
  const prefetch = useCallback(
    (row: ChatRowData) => {
      if (data && !row.direct && !row.workspaceId) prefetchChat(data, row, writesIn(data));
    },
    [data],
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
    if (current && sections) markLaunch("chats", state.fromCache ? "cache" : "server");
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
      otherSections={otherSections}
      activeState={activeState}
      onPressIn={current ? prefetch : undefined}
      onNewMessage={phoneWrites ? openNewMessage : undefined}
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

const SECTIONS: readonly {
  key: ChatGroup["kind"] | "archived";
  title: string;
  defaultCollapsed?: boolean;
}[] = [
  { key: "group", title: workspaceWords.groups },
  { key: "dm", title: workspaceWords.people },
  { key: "agent", title: workspaceWords.agents },
  // Last and folded, as the desktop's sidebar has it.
  { key: "archived", title: workspaceWords.archived, defaultCollapsed: true },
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

// Built once, so a render never sends the header again.
const NO_HEADER = { headerShown: false };

/**
 * The Chats tab from either source: the workspace's header, then each section's chats under a header that folds all of
 * them away, unread ones too. Key it by workspace, so one workspace's folded sections don't carry over to another.
 */
export function ChatsScreen({
  current,
  sections,
  otherSections,
  activeState,
  failure,
  notice,
  list,
  refresh,
  onPressIn,
  onNewMessage,
  onSwitchWorkspace,
}: {
  current: PhoneWorkspace | null;
  /** Null while the chats are read. */
  sections: readonly ChatSection[] | null;
  /** Collapsible sections for other eligible workspaces. */
  otherSections?: readonly OtherWorkspaceSection[];
  /** Active workspace's own loading/empty state when DMs are also shown. */
  activeState?: "loading" | "empty";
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
  /** Switches to another workspace (from "Open to load chats" or a cached chat row). */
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
  const items = useMemo(
    () =>
      buildChatsListItems({
        sections,
        otherSections,
        showActiveState: activeState !== undefined,
        toggled,
      }),
    [sections, otherSections, activeState, toggled],
  );
  // One toggle per section, kept across renders, so a section's header draws again only when it changes.
  const [toggles] = useState(() => new Map<string, () => void>());
  const toggleOf = useCallback(
    (key: string) => {
      let toggle = toggles.get(key);
      if (!toggle) {
        toggle = () => {
          haptics.tick();
          setToggled((previous) => {
            const next = new Set(previous);
            if (!next.delete(key)) next.add(key);
            return next;
          });
        };
        toggles.set(key, toggle);
      }
      return toggle;
    },
    [toggles],
  );
  const open = useCallback(
    (row: ChatRowData) => {
      if (row.workspaceId) onSwitchWorkspace?.(row.workspaceId);
      if (row.direct)
        router.push({ pathname: "/direct/[id]", params: { id: row.id, name: row.name } });
      else
        router.push({
          pathname: "/chat/[id]",
          params: {
            id: row.id,
            name: row.name,
            ...(row.workspaceId ? { workspace: row.workspaceId } : {}),
          },
        });
    },
    [onSwitchWorkspace, router],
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
      ) : (activeState ?? (sections ? "empty" : "loading")) === "empty" ? (
        <EmptyLine text={workspaceWords.noChats} />
      ) : (
        <HoldRow />
      ),
    [failure, activeState, sections],
  );
  const renderItem = useCallback(
    ({ item }: { item: ChatsListItem }) =>
      item.type === "header" ? (
        <SectionHeader
          title={item.title}
          collapsed={item.collapsed}
          unread={item.unread}
          first={item.first}
          onToggle={toggleOf(item.key.slice(2))}
        />
      ) : item.type === "groupLabel" ? (
        <Text style={[styles.groupLabel, { color: theme.subtle }]}>{item.title}</Text>
      ) : item.type === "row" ? (
        <ChatRow row={item.row} onPress={open} onPressIn={onPressIn} />
      ) : item.type === "openAction" ? (
        <View style={styles.openRow}>
          <ActionPill
            label={workspaceWords.openToLoadChats}
            onPress={() => switchWorkspace(item.workspaceId)}
          />
        </View>
      ) : item.type === "emptySection" ? (
        <EmptyLine text={workspaceWords.noChats} />
      ) : (
        placeholder
      ),
    [toggleOf, open, onPressIn, switchWorkspace, placeholder, theme.subtle],
  );
  const showList =
    current !== null ||
    Boolean(sections?.length) ||
    Boolean(otherSections?.length) ||
    Boolean(failure);
  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <Stack.Screen options={NO_HEADER} />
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

const styles = StyleSheet.create({
  groupLabel: {
    fontSize: 13,
    fontWeight: "600",
    paddingHorizontal: 16,
    paddingTop: 18,
    paddingBottom: 4,
  },
  openRow: { paddingHorizontal: 16, paddingVertical: 6, alignItems: "flex-start" },
});
