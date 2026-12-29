import { confirmWords } from "@dohc/interface-words/confirmations";
import { useEffect, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions } from "react-native";
import Animated, { FadeIn, ReduceMotion, SlideInDown } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useHoldsLinks } from "./captureLink";
import { showSheetWith, type Choices } from "./confirm";
import { Check } from "./icons";
import { ENTER_MS, MOVE_MS } from "./motion";
import { useTheme } from "./theme";
import { ripple, TOUCH } from "./touch";

// Android's menu: a Material bottom sheet of the choices, one row each, a destructive one in danger. A tap outside it or
// Back cancels. `choose` in src/confirm.ts asks through it; the host lives at the app's root.
interface Asked {
  readonly choices: Choices;
  answer(index: number | null): void;
}

const SCRIM_IN = FadeIn.duration(ENTER_MS).reduceMotion(ReduceMotion.System);
const SHEET_IN = SlideInDown.duration(MOVE_MS).reduceMotion(ReduceMotion.System);

export function ChoiceSheetHost() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const [asked, setAsked] = useState<Asked | null>(null);
  const activeRef = useRef<Asked | null>(null);
  // A second menu asked while one shows replaces it, and the first is cancelled.
  useEffect(() => {
    const replace = (next: Asked | null) => {
      const previous = activeRef.current;
      activeRef.current = next;
      setAsked(next);
      previous?.answer(null);
    };
    const off = showSheetWith(
      (choices, answer) => replace({ choices, answer }),
      () => replace(null),
    );
    return () => {
      off();
      const pending = activeRef.current;
      activeRef.current = null;
      pending?.answer(null);
    };
  }, []);
  useHoldsLinks(asked !== null);
  if (!asked) return null;
  const answer = (index: number | null) => {
    if (activeRef.current !== asked) return;
    activeRef.current = null;
    setAsked(null);
    asked.answer(index);
  };
  const { title, message, options } = asked.choices;
  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={() => answer(null)}
    >
      <Animated.View
        entering={SCRIM_IN}
        style={[StyleSheet.absoluteFill, { backgroundColor: theme.scrim }]}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={() => answer(null)}
          accessibilityRole="button"
          accessibilityLabel={confirmWords.cancel}
        />
      </Animated.View>
      <Animated.View
        entering={SHEET_IN}
        style={[
          styles.sheet,
          {
            backgroundColor: theme.raised,
            paddingBottom: insets.bottom + 8,
            maxHeight: windowHeight * 0.85,
          },
        ]}
        accessibilityViewIsModal
      >
        <ScrollView bounces={false} keyboardShouldPersistTaps="handled">
          {title ? (
            <Text style={[styles.title, { color: theme.muted }]} accessibilityRole="header">
              {title}
            </Text>
          ) : null}
          {message ? <Text style={[styles.message, { color: theme.muted }]}>{message}</Text> : null}
          {options.map((option, index) => (
            <Pressable
              key={`${index}:${option.label}`}
              onPress={() => answer(index)}
              android_ripple={ripple(theme)}
              accessibilityRole="button"
              accessibilityState={
                option.selected === undefined ? undefined : { selected: option.selected }
              }
              style={styles.row}
            >
              <Text
                style={[styles.label, { color: option.destructive ? theme.danger : theme.ink }]}
              >
                {option.label}
              </Text>
              {option.selected ? <Check size={20} color={theme.accent} strokeWidth={2} /> : null}
            </Pressable>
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
    paddingTop: 20,
    elevation: 8,
  },
  title: { fontSize: 14, fontWeight: "600", paddingHorizontal: 24, paddingBottom: 4 },
  message: { fontSize: 15, lineHeight: 20, paddingHorizontal: 24, paddingBottom: 8 },
  row: {
    minHeight: TOUCH + 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 24,
    paddingVertical: 12,
  },
  label: { flex: 1, fontSize: 17 },
});
