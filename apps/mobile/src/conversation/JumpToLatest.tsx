import { chatWords } from "@dohc/interface-words/notices";
import type { LegendListRef } from "@legendapp/list/react-native";
import { ArrowDown, ArrowUp } from "../icons";
import { useEffect, useState, type RefObject } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { haptics } from "../haptics";
import { useTheme } from "../theme";
import { pressOpacity, ripple, slopTo, TOUCH } from "../touch";
import type { Unread } from "./serverMessages";

import { dockOffset } from "./Composer";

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
      <Pressable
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
      </Pressable>
    </KeyboardStickyView>
  );
}

/**
 * The unread boundary as it stood when the conversation opened, kept while `key` stays, so the New line doesn't vanish
 * as the reader's read marks land. Taken from the first read `ready` says is current.
 */
export function useUnreadOnce(
  key: string,
  ready: boolean,
  find: () => Unread | null,
): Unread | null {
  const [kept, setKept] = useState<{ readonly key: string; readonly unread: Unread | null } | null>(
    null,
  );
  if (kept?.key === key) return kept.unread;
  if (!ready) {
    if (kept !== null) setKept(null);
    return null;
  }
  const unread = find();
  setKept({ key, unread });
  return unread;
}

/** Whether the New line has been on screen since `unread` was taken, or is still away above it. */
export interface UnreadSeen {
  readonly unread: Unread | null;
  readonly state: "away" | "seen";
}

/** Once seen, the line stays seen; an unchanged state keeps its object, so scrolling draws nothing. */
export function nextUnreadSeen(
  seen: UnreadSeen | null,
  unread: Unread | null,
  shows: boolean,
): UnreadSeen {
  if (seen?.unread === unread && (seen.state === "seen" || !shows)) return seen;
  return { unread, state: shows ? "seen" : "away" };
}

/** The desktop's New line, above the first message the reader hadn't read. */
export function NewLine() {
  const theme = useTheme();
  return (
    <View style={styles.newRow} accessible accessibilityRole="header" accessibilityLabel={NEW}>
      <View style={[styles.newRule, { backgroundColor: theme.line }]} />
      <Text style={[styles.newText, { color: theme.ink }]}>{NEW}</Text>
      <View style={[styles.newRule, { backgroundColor: theme.line }]} />
    </View>
  );
}

const NEW = "New";

/**
 * Over a chat's top, while its New line is above the screen and hasn't been seen: a press goes up to it. Mount it in a
 * view over the list, and drop it once the line shows or the press lands.
 */
export function JumpToUnread({ count, onPress }: { count: number; onPress(): void }) {
  const theme = useTheme();
  return (
    <View style={styles.unreadAnchor} pointerEvents="box-none">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Jump to ${count} new ${count === 1 ? "message" : "messages"}`}
        onPress={() => {
          haptics.tick();
          onPress();
        }}
        hitSlop={slopTo(36)}
        android_ripple={ripple(theme, true)}
        style={({ pressed }) => [
          styles.unreadPill,
          styles.shadow,
          { backgroundColor: theme.raised, borderColor: theme.raisedLine },
          pressOpacity(pressed),
        ]}
      >
        <ArrowUp size={15} color={theme.ink} strokeWidth={2.25} />
        <Text style={[styles.unreadText, { color: theme.ink }]}>{`${count} new`}</Text>
      </Pressable>
    </View>
  );
}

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
  unreadAnchor: { position: "absolute", top: 10, left: 0, right: 0, alignItems: "center" },
  unreadPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  unreadText: { fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] },
});
