import { useEffect, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  type GestureResponderEvent,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";

// React Native presses a row the moment a finger lands, and cancels it for a scroll only after its 130 ms minimum, so
// on iOS a row's pressed look waits past that, and a tap quicker than the wait flashes it. Android's ripple starts at
// press-in, so there press-in waits instead, and the row's own press-in, a prefetch, runs at touch-down.
const SHOW_AFTER_MS = 150;
const FLASH_MS = 100;
const ios = Platform.OS === "ios";

type Handler = (event: GestureResponderEvent) => void;

/** A press in a scrolling list: on Android its ripple waits out a scroll's start, and `prefetch` runs at touch-down. */
export const delayedPress = (prefetch?: Handler) =>
  ios ? { onPressIn: prefetch } : { unstable_pressDelay: 100, onTouchStart: prefetch };

/** A row in a scrolling list: its pressed look, and handlers that wrap the row's own. */
export function useRowPress(own: { onPressIn?: Handler | null; onPress?: Handler | null }) {
  const [pressed, setPressed] = useState(false);
  const shown = useRef(false);
  const flashing = useRef(false);
  const pressedInAt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const later = (run: () => void, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(run, ms);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const handlers = {
    ...(ios ? {} : delayedPress(own.onPressIn ?? undefined)),
    onPressIn(event: GestureResponderEvent) {
      pressedInAt.current = event.nativeEvent.timestamp;
      if (ios) {
        shown.current = false;
        flashing.current = false;
        setPressed(false);
        later(() => {
          shown.current = true;
          setPressed(true);
        }, SHOW_AFTER_MS);
        own.onPressIn?.(event);
      }
    },
    onPressOut(event: GestureResponderEvent) {
      if (!ios || flashing.current || event.nativeEvent.timestamp < pressedInAt.current) return;
      clearTimeout(timer.current);
      setPressed(false);
    },
    onPress(event: GestureResponderEvent) {
      if (ios && !shown.current) {
        flashing.current = true;
        setPressed(true);
        later(() => {
          flashing.current = false;
          setPressed(false);
        }, FLASH_MS);
      }
      own.onPress?.(event);
    },
  };
  return { pressed, handlers };
}

/** A Pressable row in a scrolling list, for rows built where a hook can't run. */
export function RowPressable({
  onPressIn,
  onPress,
  style,
  ...props
}: Omit<PressableProps, "style" | "onPressOut" | "onTouchStart" | "unstable_pressDelay"> & {
  style: (state: { pressed: boolean }) => StyleProp<ViewStyle>;
}) {
  const press = useRowPress({ onPressIn, onPress });
  return <Pressable {...props} {...press.handlers} style={style({ pressed: press.pressed })} />;
}
