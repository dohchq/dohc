import type { ComponentProps } from "react";
import { Platform, Pressable, View, type StyleProp, type ViewStyle } from "react-native";

/**
 * A rounded Pressable whose ripple keeps to its corners. Android draws a ripple outside the Pressable's own clip, so the
 * clip is on a wrapper with the same touch slop, which the Pressable fills; `clipStyle` places it. iOS has no wrapper.
 */
export function RipplePressable({
  radius,
  clipStyle,
  ...props
}: ComponentProps<typeof Pressable> & { radius: number; clipStyle?: StyleProp<ViewStyle> }) {
  if (Platform.OS !== "android") return <Pressable {...props} />;
  const { style, hitSlop } = props;
  return (
    <View
      hitSlop={hitSlop ?? undefined}
      style={[{ borderRadius: radius, overflow: "hidden" }, clipStyle]}
    >
      <Pressable
        {...props}
        // It fills its clip unless its own style sets flexGrow (a flex shorthand does not override it).
        style={(state) => [{ flexGrow: 1 }, typeof style === "function" ? style(state) : style]}
      />
    </View>
  );
}
