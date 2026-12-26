import type { ComponentProps } from "react";
import { SpringPressable } from "../SpringPressable";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";

export function HeaderIcon(
  props: Pick<
    ComponentProps<typeof SpringPressable>,
    "onPress" | "disabled" | "accessibilityLabel" | "children"
  >,
) {
  const theme = useTheme();
  return (
    <SpringPressable
      {...props}
      hitSlop={8}
      android_ripple={ripple(theme, true)}
      accessibilityRole="button"
      style={({ pressed }) => [
        { minWidth: TOUCH, minHeight: TOUCH, alignItems: "center", justifyContent: "center" },
        pressOpacity(pressed, 0.7),
      ]}
    />
  );
}
