import { useRef, type ComponentRef } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { Keyframe, ReduceMotion, useReducedMotion } from "react-native-reanimated";
import { CircleCheck } from "../icons";
import { useTheme } from "../theme";
import type { AgentState } from "./agentState";
import { useFinishBeat } from "./useAgentStates";

// A dot that breathes while an agent works, and stays still under Reduce Motion.
const BREATHE = {
  animationName: { from: { opacity: 1 }, to: { opacity: 0.3 } },
  animationDuration: "900ms",
  animationIterationCount: "infinite",
  animationDirection: "alternate",
  animationTimingFunction: "ease-in-out",
} as const;

// A finished job's check comes up past its size and settles.
const ARRIVE = new Keyframe({
  0: { opacity: 0, transform: [{ scale: 0.4 }] },
  55: { opacity: 1, transform: [{ scale: 1.25 }] },
  100: { opacity: 1, transform: [{ scale: 1 }] },
})
  .duration(420)
  .reduceMotion(ReduceMotion.System);

/** What a chat or Room card says of its agents. The row or card reads it to VoiceOver with its own name. */
export function AgentStateLabel({ kind, name, text, finish }: AgentState) {
  const view = useRef<ComponentRef<typeof View>>(null);
  const fresh = useFinishBeat(finish, view);
  const theme = useTheme();
  const reduced = useReducedMotion();
  const color = kind === "needs-you" ? theme.danger : kind === "done" ? theme.success : theme.ink;
  return (
    <View ref={view} style={styles.label}>
      {kind === "working" ? (
        <Animated.View
          key="working"
          style={[styles.dot, { backgroundColor: color }, !reduced && BREATHE]}
        />
      ) : kind === "done" ? (
        // Its own key, or it would take over a view that has already entered: the dot's, or an earlier finish's.
        <Animated.View key={`done-${finish}`} entering={fresh ? ARRIVE : undefined}>
          <CircleCheck size={17} color={color} strokeWidth={2.2} />
        </Animated.View>
      ) : null}
      {name ? (
        <Text numberOfLines={1} style={[styles.text, styles.name, { color }]}>
          {name}
        </Text>
      ) : null}
      <Text numberOfLines={1} style={[styles.text, { color }]}>
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  label: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  text: { fontSize: 15, fontWeight: "600", flexShrink: 1 },
  // A long name gives way first, so what the agent is doing stays in sight.
  name: { flexShrink: 1_000 },
});
