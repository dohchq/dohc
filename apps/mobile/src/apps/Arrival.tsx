import { useCallback, useRef, type ReactNode } from "react";
import { AppState } from "react-native";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { haptics } from "../haptics";

/** An arriving app gives a little, then comes home. */
const GIVE = { scale: 0.97, duration: 110 } as const;
const LAND = { duration: 320, dampingRatio: 0.62 } as const;

/** The app's page says the app is on screen; `onTop` is whether its screen is, too. */
export type OnShown = (onTop: boolean) => void;

/**
 * An app the person just approved lands with one rich beat as its page says it's on screen, and never again. It is in
 * sight from the start, so an app whose server is too old to say so is only without the moment.
 */
export function Arrival({
  approved,
  children,
}: {
  approved: boolean;
  children(onShown: OnShown): ReactNode;
}) {
  const arrived = useRef(!approved);
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  const land = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const onShown = useCallback<OnShown>(
    (onTop) => {
      if (arrived.current) return;
      // Out of sight, it arrives without the moment, which doesn't wait for the person to return.
      arrived.current = true;
      if (!onTop || AppState.currentState !== "active") return;
      haptics.finished();
      if (!reduced)
        scale.value = withSequence(
          withTiming(GIVE.scale, { duration: GIVE.duration }),
          withSpring(1, LAND),
        );
    },
    [reduced, scale],
  );
  return (
    <Animated.View style={[{ flex: 1 }, approved && !reduced && land]}>
      {children(onShown)}
    </Animated.View>
  );
}
