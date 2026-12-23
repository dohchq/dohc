import type { ComponentProps } from "react";
import { Platform, Pressable, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";
import { SpringPressable, usePressSpring } from "./SpringPressable";

type Props = ComponentProps<typeof SpringPressable> & {
  radius: number;
  clipStyle?: StyleProp<ViewStyle>;
};

/**
 * A rounded SpringPressable whose ripple keeps to its corners. Android draws a ripple outside the Pressable's own clip,
 * so the clip is on a wrapper with the same touch slop, which the Pressable fills; `clipStyle` places it, and it springs
 * as one with the ripple. iOS has no wrapper.
 */
export function RipplePressable(props: Props) {
  const { radius, clipStyle, ...own } = props;
  return Platform.OS === "android" ? <Clipped {...props} /> : <SpringPressable {...own} />;
}

function Clipped({ radius, clipStyle, give, ...props }: Props) {
  const { style, hitSlop } = props;
  const { spring, handlers } = usePressSpring(props, give);
  return (
    <Animated.View
      hitSlop={hitSlop ?? undefined}
      style={[{ borderRadius: radius, overflow: "hidden" }, clipStyle, spring]}
    >
      <Pressable
        {...props}
        {...handlers}
        // It fills its clip unless its own style sets flexGrow (a flex shorthand does not override it).
        style={(state) => [{ flexGrow: 1 }, typeof style === "function" ? style(state) : style]}
      />
    </Animated.View>
  );
}
