import { ActivityIndicator, Platform, StyleSheet, Text } from "react-native";
import { RipplePressable } from "../RipplePressable";
import { useTheme } from "../theme";
import { pressOpacity, ripple } from "../touch";
import { WIDE_GIVE } from "../SpringPressable";

// Connect's full-width buttons: the accent fill for the step to take, or quiet text for the way back.
export function Button({
  label,
  onPress,
  disabled = false,
  busy,
  quiet = false,
  icon,
}: {
  label: string;
  onPress(): void;
  disabled?: boolean;
  quiet?: boolean;
  icon?: React.ReactNode;
  /** Its action is running: the word that says so, beside a spinner. It takes no tap until the action ends. */
  busy?: string;
}) {
  const theme = useTheme();
  const off = disabled || busy !== undefined;
  const dim = disabled && busy === undefined;
  const ink = quiet ? theme.ink : dim ? theme.subtle : theme.bg;
  return (
    <RipplePressable
      give={WIDE_GIVE}
      radius={12}
      accessibilityRole="button"
      accessibilityLabel={Platform.OS === "android" ? (busy ?? label) : busy}
      accessibilityState={{ disabled: off, busy: busy !== undefined }}
      disabled={off}
      onPress={onPress}
      android_ripple={ripple(theme, false, quiet ? theme.ink : theme.bg)}
      style={({ pressed }) => [
        styles.button,
        quiet ? null : { backgroundColor: dim ? theme.line : theme.accent },
        pressOpacity(pressed, quiet ? 0.6 : 0.85),
      ]}
    >
      {busy !== undefined ? <ActivityIndicator color={ink} /> : icon}
      <Text style={[styles.label, { color: ink }]}>{busy ?? label}</Text>
    </RipplePressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: 50,
    borderRadius: 12,
    overflow: "hidden",
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  label: { flexShrink: 1, fontSize: 17, fontWeight: "600", textAlign: "center" },
});
