import { StyleSheet, Text, View } from "react-native";

// The initial's size for each mark size.
const INITIAL_SIZE = { 28: 14, 32: 15 } as const;

/**
 * A workspace's mark: its initial in white on its colour, a fill from `workspaceMarkFills`. Decorative: the control or
 * row it sits in names the workspace. A dimmed mark keeps its colour, faded, so it still reads as that workspace.
 */
export function WorkspaceMark({
  color,
  initial,
  size = 32,
  dimmed = false,
}: {
  color: string;
  initial: string;
  size?: keyof typeof INITIAL_SIZE;
  dimmed?: boolean;
}) {
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.mark,
        { width: size, height: size, backgroundColor: color },
        dimmed ? styles.dimmed : null,
      ]}
    >
      <Text style={[styles.initial, { fontSize: INITIAL_SIZE[size] }]} allowFontScaling={false}>
        {initial}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  mark: { borderRadius: 8, alignItems: "center", justifyContent: "center" },
  initial: { color: "#fff", fontWeight: "700" },
  dimmed: { opacity: 0.45 },
});
