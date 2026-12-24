import { StyleSheet, Text, View } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { useTheme } from "../theme";
import type { AgentState } from "./agentState";

// A dot that breathes while an agent works, and stays still under Reduce Motion.
const BREATHE = {
  animationName: { from: { opacity: 1 }, to: { opacity: 0.3 } },
  animationDuration: "900ms",
  animationIterationCount: "infinite",
  animationDirection: "alternate",
  animationTimingFunction: "ease-in-out",
} as const;

/** What a chat or Room card says of its agents. The row or card reads it to VoiceOver with its own name. */
export function AgentStateLabel({ kind, name, text }: AgentState) {
  const theme = useTheme();
  const reduced = useReducedMotion();
  const color = kind === "needs-you" ? theme.danger : kind === "working" ? theme.ink : theme.muted;
  return (
    <View style={styles.label}>
      {kind === "working" ? (
        <Animated.View style={[styles.dot, { backgroundColor: color }, !reduced && BREATHE]} />
      ) : null}
      {name ? (
        <Text numberOfLines={1} style={[styles.text, styles.name, { color }]}>
          {name}
        </Text>
      ) : null}
      <Text
        numberOfLines={1}
        style={[styles.text, { color, fontWeight: kind === "ended" ? "400" : "600" }]}
      >
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  label: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  text: { fontSize: 15, flexShrink: 1 },
  // A long name gives way first, so what the agent is doing stays in sight.
  name: { fontWeight: "600", flexShrink: 1_000 },
});
