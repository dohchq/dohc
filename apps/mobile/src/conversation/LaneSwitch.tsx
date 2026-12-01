import { chatWords } from "@dohc/interface-words/notices";
import * as Haptics from "expo-haptics";
import { Pressable, StyleSheet, Text, useColorScheme, View } from "react-native";
import { useTheme } from "../theme";
import { ripple, slopTo } from "../touch";

export type Lane = "posts" | "chat";

const LANES = [
  ["posts", chatWords.postsLane],
  ["chat", chatWords.chatLane],
] as const;

const SEGMENT = 28;

export function LaneSwitch({ lane, onChoose }: { lane: Lane; onChoose(lane: Lane): void }) {
  const theme = useTheme();
  const raised = useColorScheme() === "dark" ? theme.mine : theme.bg;
  return (
    <View style={[styles.row, { borderBottomColor: theme.line }]}>
      <View
        accessibilityRole="tablist"
        accessibilityLabel={chatWords.groupLanes}
        style={[styles.track, { backgroundColor: theme.field }]}
      >
        {LANES.map(([value, label]) => {
          const chosen = lane === value;
          return (
            <Pressable
              key={value}
              accessibilityRole="tab"
              accessibilityState={{ selected: chosen }}
              hitSlop={slopTo(SEGMENT)}
              android_ripple={ripple(theme)}
              onPress={() => {
                if (chosen) return;
                void Haptics.selectionAsync();
                onChoose(value);
              }}
              style={[styles.segment, chosen && [styles.chosen, { backgroundColor: raised }]]}
            >
              <Text
                style={[
                  styles.label,
                  { color: chosen ? theme.ink : theme.muted },
                  chosen && styles.chosenLabel,
                ]}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    paddingHorizontal: 16,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  track: { flexDirection: "row", borderRadius: 9, padding: 2 },
  segment: {
    flex: 1,
    height: SEGMENT,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  chosen: {
    shadowColor: "#000",
    shadowOpacity: 0.12,
    shadowRadius: 2,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  label: { fontSize: 15 },
  chosenLabel: { fontWeight: "600" },
});
