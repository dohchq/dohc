import { useState, type ComponentProps } from "react";
import { Pressable, type GestureResponderEvent } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { PRESS_DOWN, PRESS_UP } from "./motion";

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

type Props = ComponentProps<typeof Pressable>;

/** How much of its size a control gives. One as wide as the screen moves its edges as far with less. */
const GIVE = 0.06;
export const WIDE_GIVE = 0.02;

/**
 * A press's look on a button: it gives a little under the finger and springs back. A CSS transition, so it runs
 * natively, turns around wherever a new touch finds it, and costs a list of rows no worklets. Still under Reduce Motion.
 */
export function usePressSpring(
  { onPressIn, onPressOut }: Pick<Props, "onPressIn" | "onPressOut">,
  give = GIVE,
) {
  const [pressed, setPressed] = useState(false);
  const reduced = useReducedMotion();
  return {
    pressed,
    spring:
      reduced || give === 0
        ? null
        : { transform: [{ scale: pressed ? 1 - give : 1 }], ...(pressed ? PRESS_DOWN : PRESS_UP) },
    handlers: {
      onPressIn(event: GestureResponderEvent) {
        setPressed(true);
        onPressIn?.(event);
      },
      onPressOut(event: GestureResponderEvent) {
        setPressed(false);
        onPressOut?.(event);
      },
    },
  };
}

/** A Pressable for a button, pill, icon or card, with `usePressSpring`'s look. A row in a list keeps its fill instead. */
export function SpringPressable({ style, give, ...props }: Props & { give?: number }) {
  const { pressed, spring, handlers } = usePressSpring(props, give);
  return (
    <AnimatedPressable
      {...props}
      {...handlers}
      style={[typeof style === "function" ? style({ pressed }) : style, spring]}
    />
  );
}
