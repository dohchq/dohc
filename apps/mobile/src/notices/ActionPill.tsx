import { Platform, StyleSheet, Text } from "react-native";
import { RipplePressable } from "../RipplePressable";
import { useTheme } from "../theme";
import { pressOpacity, ripple, slopTo } from "../touch";

// A worded action under a notice, toast or band: a 32pt outlined pill whose touch area reaches TOUCH tall through its
// slop, so the pill's row keeps its spacing while the whole height takes the tap. In a row too narrow for it, as beside
// Copy and × at the largest text sizes on a narrow phone, the pill shrinks and its label wraps.
export function ActionPill({
  label,
  onPress,
  disabled: off = false,
  busy = false,
  destructive = false,
  accessibilityLabel,
}: {
  label: string;
  onPress?(): void;
  disabled?: boolean;
  /** Its action is under way: the pill takes no tap until it ends. */
  busy?: boolean;
  destructive?: boolean;
  accessibilityLabel?: string;
}) {
  const theme = useTheme();
  const disabled = off || busy;
  const ink = disabled ? theme.subtle : destructive ? theme.danger : theme.ink;
  const border = !disabled && destructive ? theme.danger : theme.outline;
  return (
    <RipplePressable
      radius={16}
      clipStyle={styles.clip}
      accessibilityRole="button"
      accessibilityLabel={
        Platform.OS === "android" ? (accessibilityLabel ?? label) : accessibilityLabel
      }
      accessibilityState={{ disabled, busy }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={slopTo(32)}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [
        styles.pill,
        { borderColor: border },
        pressOpacity(pressed, destructive ? 0.9 : 0.7),
      ]}
    >
      <Text style={[styles.label, { color: ink }]}>{label}</Text>
    </RipplePressable>
  );
}

const styles = StyleSheet.create({
  clip: { flexShrink: 1 },
  pill: {
    // Its own height, not the clip's: in a column that has room to spare, as on an empty Home, a pill that grew would
    // fill it, sharing the height with the pills beside it.
    flexGrow: 0,
    flexShrink: 1,
    overflow: "hidden",
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 16,
    borderWidth: 1,
    justifyContent: "center",
  },
  label: { fontSize: 14, fontWeight: "600", textAlign: "center" },
});
