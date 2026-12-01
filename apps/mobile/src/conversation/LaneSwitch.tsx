import { chatWords } from "@dohc/interface-words/notices";
import * as Haptics from "expo-haptics";
import { Pressable, StyleSheet, Text, useColorScheme, View } from "react-native";
import { useTheme } from "../theme";
import { ripple, slopTo } from "../touch";

export type Lane = "posts" | "chat";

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
        {(["posts", "chat"] as const).map((value) => (
          <Pressable
            key={value}
            accessibilityRole="tab"
            accessibilityState={{ selected: lane === value }}
            hitSlop={slopTo(SEGMENT)}
            android_ripple={ripple(theme)}
            onPress={() => {
              if (lane === value) return;
              void Haptics.selectionAsync();
              onChoose(value);
            }}
            style={[styles.segment, lane === value && { backgroundColor: raised }]}
          >
            <Text
              style={[
                styles.label,
                lane === value ? { color: theme.ink, fontWeight: "600" } : { color: theme.muted },
              ]}
            >
              {value === "posts" ? chatWords.postsLane : chatWords.chatLane}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 16, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  track: { flexDirection: "row", borderRadius: 9, padding: 2 },
  segment: {
    flex: 1,
    height: SEGMENT,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  label: { fontSize: 15 },
});
