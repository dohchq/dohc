import { agentStateWords } from "@dohc/interface-words/notices";
import { agentIdForChannelWireId } from "@dohc/security-contract/chat-wire-ids";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { LegendList } from "@legendapp/list/react-native";
import { haptics } from "../haptics";
import { Stack, useIsFocused, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { useAccount, useSignIn } from "../account/AccountProvider";
import type { AgentState } from "../agents/agentState";
import { Sight } from "../agents/Sight";
import { useAgentStates } from "../agents/useAgentStates";
import { unsentChats } from "../conversation/outboxMessages";
import { useOutboxState } from "../conversation/useOutbox";
import { useVisible } from "../conversation/useVisible";
import { ActionPill } from "../notices/ActionPill";
import { OfflineBand } from "../notices/OfflineBand";
import { useSafeAreaInsets } from "react-native-safe-area-context";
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
      const key = `${row.workspaceId ?? ""}:${row.id}`;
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

// Chats in a signed-in build, from the server's reads. A sample build feeds ChatsScreen its own sections instead
// (app/chats.tsx).
export function ServerChats() {
  const { current } = useWorkspaces();
  const { data, outbox, workspaces, choosingWorkspace, chooseWorkspace, cacheRows } = useAccount();
  const signIn = useSignIn();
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
  const groups = current ? state.value : null;
  const kept = useOutboxState(current ? outbox : null);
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
  const agentsIn = useAgentStates(useVisible());
  const sections = useMemo(() => {
    if (!current) return [];
    const marked = new Set(unsent ? unsent.split("\n") : []);
    const row = (group: ChatGroup) => {
      const agents = agentsIn(group.threadIds);
      return keepRow({
        ...chatRow(group),
        ...(marked.has(group.id) && { unsent: true }),
        ...(agents && rowAgents(group, agents)),
      });
    };
    const workspaceSections = groups
      ? SECTIONS.map((section) => ({
          ...section,
          rows: groups.filter((group) => sectionOf(group) === section.key).map(row),
        })).filter((section) => section.rows.length > 0)
      : null;
    return workspaceSections;
  }, [current, groups, unsent, keepRow, agentsIn]);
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
      if (data && !row.workspaceId) prefetchChat(data, row);
    },
    [data],
  );
  const [warmUnread] = useState(unreadPrefetch);
  const [pulling, setPulling] = useState(false);
  const refresh = useCallback(() => {
    if (!data) return;
    setPulling(true);
    void data.refresh(views.chats).finally(() => setPulling(false));
  }, [data]);
  useEffect(() => {
    if (current && sections && data) {
      warmUnread(data, sections);
    }
  }, [current, sections, data, warmUnread]);
  return (
    <ChatsScreen
      key={current?.id ?? "none"}
      current={current}
      sections={sections}
      otherSections={otherSections}
      onPressIn={current ? prefetch : undefined}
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
      failure={current && state.problem && !offline ? { label: failed, onRetry: retry } : null}
      refresh={data ? { refreshing: pulling, onRefresh: refresh } : undefined}
    />
  );
}

/** An agent's own chat already names it, so its row says "Working" while only that agent works there. */
function rowAgents(group: ChatGroup, { kind, name, agentId, text, finish }: AgentState) {
  const ends = finish !== undefined && { agentFinish: finish };
  if (
    agentId !== undefined &&
    group.channelWireId !== undefined &&
    agentIdForChannelWireId(group.channelWireId) === agentId
  )
    return {
      agentKind: kind,
      agentText: kind === "done" ? agentStateWords.doneHere : agentStateWords.workingHere,
      ...ends,
    };
  return {
    agentKind: kind,
    agentText: text,
    ...(name !== undefined && { agentName: name }),
    ...ends,
  };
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
  const initials = personInitials(group.name);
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

/** Up to two initials from a person's name, for their mark. */
const personInitials = (name: string): string =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => [...word][0]?.toUpperCase() ?? "")
    .join("");

// Built once, so a render never sends the header again.
const NO_HEADER = { headerShown: false };

/**
 * Chats from either source: the workspace's header, then each section's chats under a header that folds all of
 * them away, unread ones too. Key it by workspace, so one workspace's folded sections don't carry over to another.
 */
export function ChatsScreen({
  current,
  sections,
  otherSections,
  failure,
  notice,
  refresh,
  onPressIn,
  onSwitchWorkspace,
}: {
  current: PhoneWorkspace | null;
  /** Null while the chats are read. */
  sections: readonly ChatSection[] | null;
  /** Collapsible sections for other eligible workspaces. */
  otherSections?: readonly OtherWorkspaceSection[];
  /** Why the chats could not be read, with Try again. */
  failure?: { readonly label: string; onRetry(): void } | null;
  /** Between the header and the list: why no workspace is open, or the sample's band. */
  notice?: ReactNode;
  /** Pull to refresh: reads the chats again, with the spinner while that read runs. */
  refresh?: { readonly refreshing: boolean; onRefresh(): void };
  /** A finger is on a chat's row, before it opens. */
  onPressIn?: (row: ChatRowData) => void;
  /** Switches to another workspace (from "Open to load chats" or a cached chat row). */
  onSwitchWorkspace?: (workspaceId: string) => void;
}) {
  const theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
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
        toggled,
      }),
    [sections, otherSections, toggled],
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
      ) : sections ? (
        <EmptyLine text={workspaceWords.noChats} />
      ) : (
        <HoldRow />
      ),
    [failure, sections],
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
      <ChatsHeader workspace={current} scrolled={scrolled} />
      {notice}
      {showList ? (
        <Sight>
          <LegendList
            data={items}
            keyExtractor={keyOf}
            getItemType={typeOf}
            estimatedItemSize={44}
            recycleItems
            scrollEventThrottle={32}
            onScroll={onScroll}
            contentContainerStyle={{ paddingTop: 0, paddingBottom: insets.bottom + 24 }}
            {...(refresh ?? {})}
            renderItem={renderItem}
          />
        </Sight>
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
