import { chatWords } from "@dohc/interface-words/notices";
import * as Haptics from "expo-haptics";
import { useContext, useEffect, useRef, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, useColorScheme, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useTheme } from "../theme";
import { ripple, TOUCH } from "../touch";
import { ComposerBar } from "./revealAboveComposer";

export type Lane = "posts" | "chat";

const LANES = ["posts", "chat"] as const;

export function LaneSwitch({ lane, onChoose }: { lane: Lane; onChoose(lane: Lane): void }) {
  const theme = useTheme();
  const raised = useColorScheme() === "dark" ? theme.mine : theme.bg;
  return (
    <View style={[styles.row, { borderBottomColor: theme.line }]}>
      <View
        accessibilityRole="tablist"
        accessibilityLabel={chatWords.groupLanes}
        style={styles.tabs}
      >
        <View style={[styles.track, { backgroundColor: theme.field }]} />
        {LANES.map((value) => (
          <Pressable
            key={value}
            accessibilityRole="tab"
            accessibilityState={{ selected: lane === value }}
            android_ripple={ripple(theme)}
            onPress={() => {
              if (lane === value) return;
              void Haptics.selectionAsync();
              void KeyboardController.dismiss();
              onChoose(value);
            }}
            style={styles.tab}
          >
            <View style={[styles.segment, lane === value && { backgroundColor: raised }]}>
              <Text
                style={[
                  styles.label,
                  lane === value ? { color: theme.ink, fontWeight: "600" } : { color: theme.muted },
                ]}
              >
                {value === "posts" ? chatWords.postsLane : chatWords.chatLane}
              </Text>
            </View>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

export function LaneComposers({
  lane,
  onLayoutHeight,
  render,
}: {
  lane: Lane;
  onLayoutHeight(height: number): void;
  render(which: Lane, onLayoutHeight: (height: number) => void): ReactNode;
}) {
  const bar = useContext(ComposerBar);
  const heights = useRef<Partial<Record<Lane, number>>>({});
  const composers = LANES.map((which) =>
    render(which, (height) => {
      heights.current[which] = height;
      if (which === lane) onLayoutHeight(height);
    }),
  );
  const none = composers[LANES.indexOf(lane)] === null;
  useEffect(() => {
    const height = none ? 0 : heights.current[lane];
    if (height !== undefined) onLayoutHeight(height);
  }, [lane, none, onLayoutHeight]);
  return LANES.map((which, index) => (
    <View
      key={which}
      pointerEvents={which === lane ? "box-none" : "none"}
      accessibilityElementsHidden={which !== lane}
      importantForAccessibility={which === lane ? "auto" : "no-hide-descendants"}
      style={[StyleSheet.absoluteFill, which !== lane && styles.hidden]}
    >
      <ComposerBar.Provider value={which === lane ? bar : null}>
        {composers[index]}
      </ComposerBar.Provider>
    </View>
  ));
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  tabs: { flexDirection: "row" },
  track: { position: "absolute", left: 0, right: 0, top: 6, bottom: 6, borderRadius: 9 },
  tab: { flex: 1, minHeight: TOUCH, paddingVertical: 8, paddingHorizontal: 2 },
  segment: { flex: 1, borderRadius: 7, alignItems: "center", justifyContent: "center" },
  label: { fontSize: 15, paddingVertical: 4 },
  hidden: { opacity: 0 },
});
