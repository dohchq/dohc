import type { ReactNode } from "react";
import Animated, { useReducedMotion, withSpring, withTiming } from "react-native-reanimated";
import { QUICK_MS, SETTLE } from "../motion";

/** From under the composer, whose bar covers the list's end. */
const BELOW = 56;

export const RISE = () => {
  "worklet";
  return {
    initialValues: { opacity: 0, transform: [{ translateY: BELOW }] },
    animations: {
      opacity: withTiming(1, { duration: QUICK_MS }),
      transform: [{ translateY: withSpring(0, SETTLE) }],
    },
  };
};

/** Brings a message this phone just sent up from the composer, once, as it mounts. */
export function Rise({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion();
  return <Animated.View entering={reduced ? undefined : RISE}>{children}</Animated.View>;
}
