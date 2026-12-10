import type { ReactNode } from "react";
import Animated, { Easing, Keyframe, ReduceMotion } from "react-native-reanimated";
import { MOVE_MS } from "./motion";

// The desktop's landed cue: what just appeared settles into place from a little smaller and fainter.
const LANDED = new Keyframe({
  0: { opacity: 0.5, transform: [{ scale: 0.86 }] },
  100: { opacity: 1, transform: [{ scale: 1 }], easing: Easing.bezier(0.2, 0.8, 0.3, 1) },
})
  .duration(MOVE_MS)
  .reduceMotion(ReduceMotion.System);

/** Plays the landed cue once, when it mounts. */
export function Landed({ children }: { children: ReactNode }) {
  return <Animated.View entering={LANDED}>{children}</Animated.View>;
}
