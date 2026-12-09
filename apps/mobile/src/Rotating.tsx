import { useEffect, useRef, type ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { SETTLE } from "./motion";

/** Its child turned to `degrees`, settling there when the angle changes. Under Reduce Motion it jumps. */
export function Rotating({
  degrees,
  style,
  children,
}: {
  degrees: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const turn = useSharedValue(degrees);
  // The angle it last settled toward: the first render starts there, so mounting runs no spring.
  const target = useRef(degrees);
  useEffect(() => {
    if (target.current === degrees) return;
    target.current = degrees;
    turn.value = withSpring(degrees, SETTLE);
  }, [degrees, turn]);
  const turned = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }));
  return <Animated.View style={[style, turned]}>{children}</Animated.View>;
}
