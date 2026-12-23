import { Platform, type PressableAndroidRippleConfig, type ViewStyle } from "react-native";
import type { Theme } from "./theme";

// The smallest touch target: 44 pt on iOS, Material's 48 dp on Android.
export const TOUCH = Platform.OS === "android" ? 48 : 44;

// Press feedback. Android ripples: ink at 12%, bounded by the control, or round past an icon's edges when
// `borderless`, in the control's label colour on an accent fill. iOS's Pressable shows nothing, so a row or pill takes
// `pressFill` and an icon or text `pressOpacity`. A control never takes both, and Android takes neither. A button, icon or
// card also gives under the finger on both, through SpringPressable; a row in a list stays still.
export function ripple(
  theme: Theme,
  borderless = false,
  ink: string = theme.ink,
): PressableAndroidRippleConfig | undefined {
  return Platform.OS === "android" ? { color: `${ink}1f`, borderless } : undefined;
}

export function pressFill(theme: Theme, pressed: boolean): ViewStyle | null {
  return pressed && Platform.OS === "ios" ? { backgroundColor: theme.pressed } : null;
}

/** An icon or text control, or a surface whose own fill a grey would hide. An accent fill passes 0.85. */
export function pressOpacity(pressed: boolean, opacity = 0.6): ViewStyle | null {
  return pressed && Platform.OS === "ios" ? { opacity } : null;
}

// The vertical slop that brings a control `height` tall up to TOUCH.
export function slopTo(height: number): { top: number; bottom: number } {
  const extra = Math.max(0, (TOUCH - height) / 2);
  return { top: extra, bottom: extra };
}
