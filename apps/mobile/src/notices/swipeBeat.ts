import { useAnimatedReaction, useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptics } from "../haptics";

/** How far a Notice row slides before letting go does its swipe action, as the swipeable's thresholds. */
export const SWIPE_ARMS_AT = 64;

type Side = -1 | 0 | 1;

/**
 * Which side's swipe action is armed once the row is at `x`, or 0. A side arms on reaching the threshold and stays armed
 * until the row is back at rest or past it on the other side, so a wobble at the threshold or the spring back past it
 * arms nothing again.
 */
export function swipeArmed(armed: Side, x: number): Side {
  "worklet";
  const side: Side = x > 0 ? 1 : x < 0 ? -1 : 0;
  if (armed !== 0 && side === armed && Math.abs(x) >= 1) return armed;
  return Math.abs(x) >= SWIPE_ARMS_AT ? side : 0;
}

const tick = () => haptics.tick();

/** One tick each time a row's swipe action arms. Render it once per row, since both action slots share one offset. */
export function SwipeBeat({ translation }: { translation: SharedValue<number> }) {
  const armed = useSharedValue<Side>(0);
  useAnimatedReaction(
    () => translation.value,
    (x) => {
      const next = swipeArmed(armed.value, x);
      if (next !== 0 && next !== armed.value) scheduleOnRN(tick);
      armed.value = next;
    },
  );
  return null;
}
