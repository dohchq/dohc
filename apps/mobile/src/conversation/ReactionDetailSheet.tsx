import { documentWords } from "@dohc/interface-words/documents";
import { chatWords } from "@dohc/interface-words/notices";
import { useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, { FadeIn, ReduceMotion, SlideInDown } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useHoldsLinks } from "../captureLink";
import { haptics } from "../haptics";
import { X } from "../icons";
import { EASE_SETTLE, ENTER_MS, MOVE_MS } from "../motion";
import { useTheme } from "../theme";
import { pressFill, pressOpacity, ripple, slopTo, TOUCH } from "../touch";
import type { Reaction } from "./types";
import { SpringPressable } from "../SpringPressable";

// Who reacted to a message, one emoji at a time, as the desktop's reaction pill titles them. Its emojis sit in a row
// above the names, so the person can switch between them. A tap outside, Close, or Back closes it.

const SCRIM_IN = FadeIn.duration(ENTER_MS).reduceMotion(ReduceMotion.System);
const SHEET_IN = SlideInDown.duration(MOVE_MS)
  .easing(EASE_SETTLE)
  .reduceMotion(ReduceMotion.System);

export function ReactionDetailSheet({
  reactions,
  emoji,
  onClose,
}: {
  /** The message's reactions that name who reacted. */
  reactions: readonly Reaction[];
  /** The emoji it opens at. */
  emoji: string;
  onClose(): void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [shown, setShown] = useState(emoji);
  const current = reactions.find((reaction) => reaction.emoji === shown) ?? reactions[0];
  useHoldsLinks(current !== undefined);
  if (!current) return null;
  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <Animated.View
        entering={SCRIM_IN}
        style={[StyleSheet.absoluteFill, { backgroundColor: theme.scrim }]}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={documentWords.close}
        />
      </Animated.View>
      <Animated.View
        entering={SHEET_IN}
        accessibilityViewIsModal
        style={[
          styles.sheet,
          {
            backgroundColor: theme.raised,
            paddingBottom: insets.bottom + 12,
            maxHeight: height * 0.7,
          },
        ]}
      >
        <View style={styles.top}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            accessibilityRole="tablist"
            contentContainerStyle={styles.pills}
            style={styles.shrink}
          >
            {reactions.map((reaction) => {
              const selected = reaction.emoji === current.emoji;
              return (
                <SpringPressable
                  key={reaction.emoji}
                  onPress={() => {
                    if (selected) return;
                    haptics.tick();
                    setShown(reaction.emoji);
                  }}
                  hitSlop={slopTo(32)}
                  android_ripple={ripple(theme)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  accessibilityLabel={chatWords.reaction(
                    reaction.emoji,
                    reaction.count,
                    reaction.mine === true,
                  )}
                  style={({ pressed }) => [
                    styles.pill,
                    {
                      backgroundColor: selected ? theme.mine : theme.reaction,
                      borderColor: selected ? theme.accent : theme.reactionLine,
                    },
                    pressFill(theme, pressed && !selected),
                  ]}
                >
                  <Text style={styles.emoji}>{reaction.emoji}</Text>
                  <Text style={[styles.count, { color: selected ? theme.accent : theme.ink }]}>
                    {reaction.count}
                  </Text>
                </SpringPressable>
              );
            })}
          </ScrollView>
          <SpringPressable
            onPress={onClose}
            hitSlop={{ ...slopTo(32), left: 6, right: 6 }}
            android_ripple={ripple(theme, true)}
            accessibilityRole="button"
            accessibilityLabel={documentWords.close}
            style={({ pressed }) => [styles.close, pressOpacity(pressed)]}
          >
            <X size={18} color={theme.muted} strokeWidth={2.25} />
          </SpringPressable>
        </View>
        <ScrollView bounces={false} contentContainerStyle={styles.names}>
          {(current.authors ?? []).map((name, index) => (
            <Text
              key={`${index}:${name}`}
              style={[styles.name, { color: theme.ink, borderBottomColor: theme.line }]}
              numberOfLines={1}
            >
              {name}
            </Text>
          ))}
        </ScrollView>
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingTop: 16,
    elevation: 8,
    shadowColor: "#1c1b18",
    shadowOpacity: 0.12,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: -2 },
  },
  top: { flexDirection: "row", alignItems: "center", paddingLeft: 20, paddingRight: 12, gap: 8 },
  shrink: { flexShrink: 1 },
  pills: { flexDirection: "row", gap: 6, paddingVertical: 6 },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    minHeight: 32,
    borderRadius: 16,
    borderWidth: 1,
  },
  emoji: { fontSize: 17 },
  count: { fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] },
  close: {
    width: TOUCH - 8,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
    marginLeft: "auto",
  },
  names: { paddingHorizontal: 20, paddingTop: 8 },
  name: {
    fontSize: 17,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});
