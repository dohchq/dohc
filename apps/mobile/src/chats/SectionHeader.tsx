import { SymbolView } from "expo-symbols";
import { memo } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { Rotating } from "../Rotating";
import { useTheme } from "../theme";
import { symbolFallback } from "../symbolFallback";
import { pressFill, ripple, slopTo } from "../touch";
import { useRowPress } from "../useRowPress";

// Slack's section header, quieter than the chats under it: the name on the left, the chevron on the right.
export const SectionHeader = memo(function SectionHeader({
  title,
  collapsed,
  unread,
  first,
  onToggle,
}: {
  title: string;
  collapsed: boolean;
  unread: boolean;
  first: boolean;
  onToggle(): void;
}) {
  const theme = useTheme();
  const press = useRowPress({ onPress: onToggle });
  return (
    <Pressable
      {...press.handlers}
      style={[styles.header, { marginTop: first ? 6 : 10 }, pressFill(theme, press.pressed)]}
      hitSlop={slopTo(36)}
      android_ripple={ripple(theme)}
      accessibilityRole="button"
      accessibilityState={{ expanded: !collapsed }}
      accessibilityLabel={`${title}${collapsed && unread ? ", has unread" : ""}`}
    >
      <Text style={[styles.title, { color: collapsed && unread ? theme.ink : theme.muted }]}>
        {title}
      </Text>
      <Rotating degrees={collapsed ? -90 : 0} style={styles.trailing}>
        <SymbolView
          name="chevron.down"
          size={12}
          weight="medium"
          tintColor={theme.muted}
          fallback={symbolFallback("chevron.down", 12, theme.muted)}
        />
      </Rotating>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 36,
    paddingHorizontal: 16,
  },
  title: { fontSize: 15, fontWeight: "600" },
  trailing: { width: 20, alignItems: "center" },
});
