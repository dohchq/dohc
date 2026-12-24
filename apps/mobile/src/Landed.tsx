import { useState, type ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import Animated, { Keyframe, ReduceMotion, useReducedMotion } from "react-native-reanimated";
import { EASE_SETTLE, EASE_SETTLE_CSS, MOVE_MS } from "./motion";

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

// The same cue for something as large as a card and already on screen, so it starts nearer to where it ends.
const SETTLES = {
  animationName: {
    from: { opacity: 0.6, transform: [{ scale: 0.96 }] },
    to: { opacity: 1, transform: [{ scale: 1 }] },
  },
  animationDuration: MOVE_MS,
  animationTimingFunction: EASE_SETTLE_CSS,
} as const;

/** Settles in place once, each time `landed` turns true. One that mounts already landed stays still. */
export function Settles({
  landed,
  style,
  children,
}: {
  landed: boolean;
  style?: ViewStyle;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const [still, setStill] = useState(landed);
  if (still && !landed) setStill(false);
  return (
    <Animated.View style={[style, landed && !still && !reduced ? SETTLES : null]}>
      {children}
    </Animated.View>
  );
}
