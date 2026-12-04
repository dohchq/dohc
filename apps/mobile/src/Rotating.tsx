import { useEffect, type ReactNode } from "react";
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
  useEffect(() => {
    turn.value = withSpring(degrees, SETTLE);
  }, [degrees, turn]);
  const turned = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }));
  return <Animated.View style={[style, turned]}>{children}</Animated.View>;
}
