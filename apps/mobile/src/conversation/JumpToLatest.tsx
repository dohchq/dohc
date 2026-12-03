import { chatWords } from "@dohc/interface-words/notices";
import type { LegendListRef } from "@legendapp/list/react-native";
import { SymbolView } from "expo-symbols";
import { ArrowDown } from "lucide-react-native";
import { useEffect, useState, type RefObject } from "react";
import { Pressable, StyleSheet } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../theme";
import { ripple, TOUCH } from "../touch";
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
        style={[styles.round, { backgroundColor: theme.panel, borderColor: theme.line }]}
      >
        <SymbolView
          name="arrow.down"
          size={17}
          weight="semibold"
          tintColor={theme.ink}
          fallback={<ArrowDown size={20} color={theme.ink} strokeWidth={2.25} />}
        />
      </Pressable>
    </KeyboardStickyView>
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
    elevation: 3,
    shadowColor: "#000",
    shadowOpacity: 0.12,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
});
