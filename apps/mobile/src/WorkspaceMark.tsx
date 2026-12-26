import { StyleSheet, Text, View } from "react-native";

/**
 * A workspace's mark: its initial in white on its colour, a fill from `workspaceMarkFills`. Decorative: the control or
 * row it sits in names the workspace. A dimmed mark keeps its colour, faded, so it still reads as that workspace.
 */
export function WorkspaceMark({
  color,
  initial,
  dimmed = false,
}: {
  color: string;
  initial: string;
  dimmed?: boolean;
}) {
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.mark, { backgroundColor: color }, dimmed ? styles.dimmed : null]}
    >
      <Text style={styles.initial} allowFontScaling={false}>
        {initial}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  mark: { width: 32, height: 32, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  initial: { fontSize: 15, color: "#fff", fontWeight: "700" },
  dimmed: { opacity: 0.45 },
});
