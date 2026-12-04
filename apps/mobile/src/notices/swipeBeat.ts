import { useAnimatedReaction, useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptics } from "../haptics";

/** How far a Notice row slides before letting go does its swipe action, as the swipeable's thresholds. */
export const SWIPE_ARMS_AT = 64;

/**
 * Whether a row's swipe action is armed once the row is at `x`. It arms on reaching the threshold and stays armed until
 * the row is back at rest, so a wobble at the threshold or the spring back past it arms nothing again.
 */
export function swipeArmed(armed: boolean, x: number): boolean {
  "worklet";
  return Math.abs(x) >= (armed ? 1 : SWIPE_ARMS_AT);
}

const tick = () => haptics.tick();

/** One tick each time a row's swipe action arms. Render it once per row, since both action slots share one offset. */
export function SwipeBeat({ translation }: { translation: SharedValue<number> }) {
  const armed = useSharedValue(false);
  useAnimatedReaction(
    () => translation.value,
    (x) => {
      const next = swipeArmed(armed.value, x);
      if (next && !armed.value) scheduleOnRN(tick);
      armed.value = next;
    },
  );
  return null;
}
