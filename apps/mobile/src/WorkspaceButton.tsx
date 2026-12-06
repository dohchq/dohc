import { useRouter } from "expo-router";
import { SymbolView } from "expo-symbols";
import { StyleSheet, Text, View } from "react-native";
import { useWorkspaces } from "./chats/Workspaces";
import { RipplePressable } from "./RipplePressable";
import { sampleBuild } from "./sampleBuild";
import { useTheme } from "./theme";
import { symbolFallback } from "./symbolFallback";
import { pressOpacity, ripple, TOUCH } from "./touch";

// The workspace switcher, in the header as in Slack and Notion. A signed-in build opens the switcher sheet; the
// sample has none.
export function WorkspaceButton() {
  const theme = useTheme();
  const router = useRouter();
  const { current: workspace } = useWorkspaces();
  if (!workspace) return null;
  return (
    <RipplePressable
      radius={8}
      style={({ pressed }) => [styles.button, sampleBuild ? null : pressOpacity(pressed)]}
      android_ripple={sampleBuild ? undefined : ripple(theme)}
      onPress={sampleBuild ? undefined : () => router.push("/workspaces")}
      accessibilityRole="button"
      accessibilityLabel={`Workspace: ${workspace.name}. Switch workspace`}
    >
      <View style={[styles.mark, { backgroundColor: workspace.color }]}>
        <Text style={styles.initial} allowFontScaling={false}>
          {workspace.initial}
        </Text>
      </View>
      <SymbolView
        name="chevron.down"
        size={11}
        weight="bold"
        tintColor={theme.ink}
        fallback={symbolFallback("chevron.down", 11, theme.ink)}
      />
    </RipplePressable>
  );
}

const styles = StyleSheet.create({
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 4,
    minHeight: TOUCH,
    borderRadius: 8,
  },
  mark: { width: 28, height: 28, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  initial: { color: "#fff", fontSize: 14, fontWeight: "700" },
});
