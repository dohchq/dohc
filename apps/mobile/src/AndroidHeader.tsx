import { workspaceWords } from "@dohc/interface-words/workspace";
import type { NativeStackHeaderProps } from "expo-router/native-stack";
import { ArrowLeft, type LucideIcon } from "./icons";
import { StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SpringPressable } from "./SpringPressable";
import { useAccessibilityTextSize } from "./textScale";
import { useTheme } from "./theme";
import { ripple, TOUCH } from "./touch";

// A native-sized bar for utilities with the same actions as their iOS toolbar.
export function AndroidHeader({ options, back, navigation }: NativeStackHeaderProps) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const props = { tintColor: theme.ink, canGoBack: back !== undefined };
  const title = typeof options.title === "string" ? options.title : "";
  const right = options.headerRight?.(props);
  const separate = useAccessibilityTextSize() && !!right && !!title;
  const heading = (
    <Text
      style={[styles.title, !separate && styles.inline, { color: theme.ink }]}
      numberOfLines={1}
      accessibilityRole="header"
    >
      {title}
    </Text>
  );
  return (
    <View style={[styles.bar, { paddingTop: insets.top + 6, backgroundColor: theme.bg }]}>
      <View style={styles.actions}>
        {back ? (
          <HeaderButton icon={ArrowLeft} label={workspaceWords.back} onPress={navigation.goBack} />
        ) : null}
        {options.headerLeft?.(props)}
        {separate ? <View style={styles.inline} /> : heading}
        {right ? <View style={styles.right}>{right}</View> : null}
      </View>
      {separate ? heading : null}
    </View>
  );
}

/** A header button on Android: a label, or an icon named by its label. iOS draws its own in the system bar. */
export function HeaderButton({
  label,
  icon: Icon,
  onPress,
}: {
  label: string;
  icon?: LucideIcon;
  onPress(): void;
}) {
  const theme = useTheme();
  return (
    <SpringPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={[styles.button, Icon ? null : styles.textButton]}
      android_ripple={ripple(theme, Icon !== undefined)}
    >
      {Icon ? (
        <Icon size={24} color={theme.ink} strokeWidth={2} />
      ) : (
        <Text style={[styles.label, { color: theme.accent }]}>{label}</Text>
      )}
    </SpringPressable>
  );
}

const styles = StyleSheet.create({
  bar: {
    paddingLeft: 16,
    paddingRight: 6,
    paddingBottom: 8,
  },
  actions: { flexDirection: "row", alignItems: "center", gap: 4 },
  inline: { flex: 1 },
  right: { flexShrink: 1 },
  title: { fontSize: 22, lineHeight: 28, fontWeight: "500" },
  button: {
    minWidth: TOUCH,
    minHeight: TOUCH,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  textButton: {
    flexShrink: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  label: { fontSize: 15, fontWeight: "600" },
});
