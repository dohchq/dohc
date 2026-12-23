import { Check, CircleCheck, Copy, X } from "../icons";
import { useEffect, useState } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { Landed } from "../Landed";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { SpringPressable } from "../SpringPressable";

// Copy and × on a notice's title line, each a 44pt target that doesn't overlap the other. A Notice from the server
// takes Done there, a check in a circle, in place of ×. Without a dismiss label, that column stays empty so every copy
// button lines up.
export function TitleControls({
  copyLabel,
  onCopy,
  dismissLabel,
  onDismiss,
  done = false,
  style,
  demoCopied = false,
}: {
  copyLabel?: string;
  onCopy?(): void;
  dismissLabel?: string;
  onDismiss?(): void;
  /** The dismiss control is Done. */
  done?: boolean;
  style?: StyleProp<ViewStyle>;
  /** Design review only: copy once on mount, to shoot the check. */
  demoCopied?: boolean;
}) {
  const theme = useTheme();
  // A check stands in for the copy icon briefly after copying, as the desktop's button says "Copied".
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), demoCopied ? 60_000 : 1500);
    return () => clearTimeout(timer);
  }, [copied, demoCopied]);
  useEffect(() => {
    if (!demoCopied || !onCopy) return;
    const timer = setTimeout(() => {
      onCopy();
      setCopied(true);
    }, 1200);
    return () => clearTimeout(timer);
    // Once, on mount.
  }, []);
  return (
    <View style={[styles.controls, style]}>
      {copyLabel && onCopy ? (
        <SpringPressable
          onPress={() => {
            onCopy();
            setCopied(true);
          }}
          accessibilityRole="button"
          accessibilityLabel={copyLabel}
          android_ripple={ripple(theme, true)}
          style={pressedBox}
        >
          {copied ? (
            <Landed>
              <Check size={17} color={theme.subtle} strokeWidth={2.25} />
            </Landed>
          ) : (
            <Copy size={17} color={theme.subtle} strokeWidth={2} />
          )}
        </SpringPressable>
      ) : (
        <View style={styles.box} />
      )}
      {dismissLabel && onDismiss ? (
        <SpringPressable
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel={dismissLabel}
          android_ripple={ripple(theme, true)}
          style={pressedBox}
        >
          {done ? (
            <CircleCheck size={17} color={theme.subtle} strokeWidth={2} />
          ) : (
            <X size={17} color={theme.subtle} strokeWidth={2} />
          )}
        </SpringPressable>
      ) : (
        <View style={styles.box} />
      )}
    </View>
  );
}

const pressedBox = ({ pressed }: { pressed: boolean }) => [styles.box, pressOpacity(pressed, 0.5)];

const styles = StyleSheet.create({
  // The gap keeps the two controls' touch squares from overlapping.
  controls: { flexDirection: "row", gap: TOUCH - 22, marginTop: -0.5 },
  // Each control is a real TOUCH square; the negative margin keeps it laid out as 22pt, so the columns don't move.
  box: {
    width: TOUCH,
    height: TOUCH,
    margin: (22 - TOUCH) / 2,
    alignItems: "center",
    justifyContent: "center",
  },
});
