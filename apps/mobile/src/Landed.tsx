import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import Animated, { Keyframe, ReduceMotion } from "react-native-reanimated";
import { EASE_SETTLE, MOVE_MS } from "./motion";

// The desktop's landed cue: what just appeared settles into place from a little smaller and fainter.
export const LANDED = new Keyframe({
  0: { opacity: 0.5, transform: [{ scale: 0.86 }] },
  100: { opacity: 1, transform: [{ scale: 1 }], easing: EASE_SETTLE },
})
  .duration(MOVE_MS)
  .reduceMotion(ReduceMotion.System);

/** Plays the landed cue once, when it mounts. */
export function Landed({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return (
    <Animated.View entering={LANDED} style={style}>
      {children}
    </Animated.View>
  );
}
