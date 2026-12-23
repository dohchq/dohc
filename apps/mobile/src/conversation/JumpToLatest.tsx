import { chatWords } from "@dohc/interface-words/notices";
import type { LegendListRef } from "@legendapp/list/react-native";
import { ArrowDown, ArrowUp } from "../icons";
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { StyleSheet, Text, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { haptics } from "../haptics";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { useLatest } from "../useLatest";
import { dockOffset } from "./Composer";
import {
  nextUnreadLatch,
  reconcileUnreadSeen,
  type ConversationItem,
  type Unread,
  type UnreadLatch,
  type UnreadSeen,
} from "./serverMessages";
import { SpringPressable } from "../SpringPressable";

// Over a chat's end, at the right, while the reader is scrolled up: a press goes back to the newest message.
// It rides the keyboard with the composer, `above` points over the screen's bottom. Mount it with its list.
export function JumpToLatest({
  list,
  above,
}: {
  list: RefObject<LegendListRef | null>;
  above: number;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  // Away while the list would not follow a new message to its end.
  const [away, setAway] = useState(false);
  useEffect(() => {
    const state = list.current?.getState();
    if (!state) return;
    setAway(!state.isWithinMaintainScrollAtEndThreshold);
    return state.listen("isWithinMaintainScrollAtEndThreshold", (near) => setAway(!near));
  }, [list]);
  if (!away) return null;
  return (
    <KeyboardStickyView
      offset={dockOffset(insets.bottom)}
      style={[styles.sticky, { bottom: above + 12 }]}
      pointerEvents="box-none"
    >
      <SpringPressable
        accessibilityRole="button"
        accessibilityLabel={chatWords.jumpToLatest}
        onPress={() => void list.current?.scrollToEnd({ animated: !reduced })}
        android_ripple={ripple(theme, true)}
        style={({ pressed }) => [
          styles.round,
          styles.shadow,
          { backgroundColor: theme.raised, borderColor: theme.raisedLine },
          pressOpacity(pressed),
        ]}
      >
        <ArrowDown size={20} color={theme.ink} strokeWidth={2.25} />
      </SpringPressable>
    </KeyboardStickyView>
  );
}

/**
 * The unread boundary as it stood when the conversation opened, kept while `key` stays, so the New line doesn't vanish
 * as the reader's read marks land. When `final` is false (as on a cached read that may miss newer messages), a found
 * boundary latches immediately before read marks run, while `null` waits for the live read.
 */
export function useUnreadOnce(
  key: string,
  ready: boolean,
  find: () => Unread | null,
  final = true,
): Unread | null {
  const [kept, setKept] = useState<UnreadLatch | null>(null);
  const { next, unread } = nextUnreadLatch(kept, key, ready, find, final);
  if (next !== kept) setKept(next);
  return unread;
}

/**
 * Tracks whether a conversation's New line is above the viewport and renders its `↑ N new` pill. Reconciles when
 * `unread` arrives after the list's initial viewability callback has already fired.
 */
export function useJumpToUnread(
  items: readonly ConversationItem[],
  unread: Unread | null,
  listRef: RefObject<LegendListRef | null>,
): {
  readonly trackViewable: (viewableItems: readonly { readonly item: ConversationItem }[]) => void;
  readonly pill: ReactNode;
} {
  const reduced = useReducedMotion();
  const unreadIndex = items.findIndex((item) => item.type === "unread");
  const tracksUnread = unread !== null && unreadIndex >= 0;
  const [unreadSeen, setUnreadSeen] = useState<UnreadSeen | null>(null);
  const viewableRef = useRef<ReadonlySet<string> | null>(null);
  const latest = useLatest({ items, unread, unreadIndex, tracksUnread });

  useEffect(() => {
    if (!tracksUnread || !unread || !viewableRef.current) return;
    const keys = viewableRef.current;
    setUnreadSeen((seen) => reconcileUnreadSeen(seen, unread, items, unreadIndex, keys));
  }, [tracksUnread, unread, items, unreadIndex]);

  const trackViewable = useCallback(
    (viewableItems: readonly { readonly item: ConversationItem }[]) => {
      const keys = new Set(viewableItems.map(({ item }) => item.key));
      viewableRef.current = keys;
      const current = latest.current;
      if (current.tracksUnread)
        setUnreadSeen((seen) =>
          reconcileUnreadSeen(seen, current.unread, current.items, current.unreadIndex, keys),
        );
    },
    [],
  );

  const pill =
    tracksUnread && unread && unreadSeen?.unread === unread && unreadSeen.state === "away" ? (
      <JumpToUnread
        count={unread.count}
        onPress={() => {
          setUnreadSeen({ unread, state: "seen" });
          void listRef.current?.scrollToIndex({
            index: unreadIndex,
            animated: !reduced,
            viewPosition: 0,
          });
        }}
      />
    ) : null;

  return { trackViewable, pill };
}

/** The desktop's New line, above the first message the reader hadn't read. */
export function NewLine() {
  const theme = useTheme();
  return (
    <View
      style={styles.newRow}
      accessible
      accessibilityRole="header"
      accessibilityLabel={chatWords.newMessages}
    >
      <View style={[styles.newRule, { backgroundColor: theme.line }]} />
      <Text style={[styles.newText, { color: theme.ink }]}>{chatWords.newMessages}</Text>
      <View style={[styles.newRule, { backgroundColor: theme.line }]} />
    </View>
  );
}

/**
 * Over a chat's top, while its New line is above the screen and hasn't been seen: a press goes up to it. Mount it in a
 * view over the list, and drop it once the line shows or the press lands.
 */
export function JumpToUnread({ count, onPress }: { count: number; onPress(): void }) {
  const theme = useTheme();
  return (
    <View style={styles.unreadAnchor} pointerEvents="box-none">
      <SpringPressable
        accessibilityRole="button"
        accessibilityLabel={chatWords.jumpToUnread(count)}
        onPress={() => {
          haptics.tick();
          onPress();
        }}
        android_ripple={ripple(theme, true)}
        style={({ pressed }) => [styles.unreadTouch, pressOpacity(pressed)]}
      >
        <View
          style={[
            styles.unreadPill,
            styles.shadow,
            { backgroundColor: theme.raised, borderColor: theme.raisedLine },
          ]}
        >
          <ArrowUp size={15} color={theme.ink} strokeWidth={2.25} />
          <Text style={[styles.unreadText, { color: theme.ink }]}>
            {chatWords.unreadPill(count)}
          </Text>
        </View>
      </SpringPressable>
    </View>
  );
}

const UNREAD_PILL_HEIGHT = 36;
const UNREAD_PAD = Math.ceil((TOUCH - UNREAD_PILL_HEIGHT) / 2);

const styles = StyleSheet.create({
  sticky: { position: "absolute", right: 16 },
  round: {
    width: TOUCH,
    height: TOUCH,
    borderRadius: TOUCH / 2,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  shadow: {
    elevation: 3,
    shadowColor: "#1c1b18",
    shadowOpacity: 0.12,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  newRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  newRule: { flex: 1, height: StyleSheet.hairlineWidth },
  newText: { fontSize: 12, fontWeight: "600" },
  unreadAnchor: {
    position: "absolute",
    top: 10 - UNREAD_PAD,
    left: 0,
    right: 0,
    alignItems: "center",
  },
  unreadTouch: {
    minHeight: TOUCH,
    paddingVertical: UNREAD_PAD,
    justifyContent: "center",
  },
  unreadPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: UNREAD_PILL_HEIGHT,
    paddingHorizontal: 14,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  unreadText: { fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] },
});
