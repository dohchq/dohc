import { useRouter } from "expo-router";
import { SymbolView } from "expo-symbols";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { ArrowLeft } from "../icons";
import { StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Mark, SettingsButton } from "../account/SettingsButton";
import { sampleBuild } from "../sampleBuild";
import { useTheme } from "../theme";
import { waitingToSend } from "../demo";
import type { PhoneWorkspace } from "./types";
import { useWorkspaceMenu } from "./workspaceMenu";
import { symbolFallback } from "../symbolFallback";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { WorkspaceMark } from "../WorkspaceMark";
import { SpringPressable } from "../SpringPressable";

// The sample's "you", in a sample build only (src/sampleBuild.ts).
// src/routes.test.ts reads the next statement as text, on one line.
// oxfmt-ignore
const sampleMe = __DEV__ || process.env.EXPO_PUBLIC_DOHC_SAMPLE === "1" ? (require("./sample") as typeof import("./sample")).sampleMe : null;

export function ChatsHeader({
  workspace,
  scrolled,
}: {
  workspace: PhoneWorkspace | null;
  scrolled: boolean;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const openMenu = useWorkspaceMenu(workspace, waitingToSend);
  return (
    // A hairline appears once the list scrolls under the header, as in Mail and Messages.
    <View
      style={[
        styles.bar,
        {
          paddingTop: insets.top + 6,
          backgroundColor: theme.bg,
          borderBottomColor: scrolled ? theme.line : "transparent",
        },
      ]}
    >
      <SpringPressable
        accessibilityRole="button"
        accessibilityLabel={workspaceWords.back}
        onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))}
        android_ripple={ripple(theme, true)}
        style={({ pressed }) => [styles.action, pressOpacity(pressed)]}
      >
        <SymbolView
          name="chevron.left"
          size={22}
          tintColor={theme.ink}
          fallback={<ArrowLeft size={24} color={theme.ink} />}
        />
      </SpringPressable>
      {workspace ? (
        <SpringPressable
          style={({ pressed }) => [styles.workspace, pressOpacity(pressed)]}
          android_ripple={ripple(theme)}
          onPress={() => (sampleBuild ? void openMenu() : router.push("/workspaces"))}
          accessibilityRole="button"
          accessibilityLabel={
            sampleBuild
              ? `${workspace.name}. Workspace menu`
              : `Workspace: ${workspace.name}. Switch workspace`
          }
        >
          <WorkspaceMark color={workspace.color} initial={workspace.initial} />
          <Text style={[styles.name, { color: theme.ink }]} numberOfLines={1}>
            {workspace.name}
          </Text>
          <SymbolView
            name="chevron.down"
            size={13}
            weight="semibold"
            tintColor={theme.muted}
            style={styles.chevron}
            fallback={symbolFallback("chevron.down", 13, theme.muted)}
          />
        </SpringPressable>
      ) : (
        <View />
      )}
      <View style={styles.actions}>
        {sampleMe ? (
          // The sample has no Settings: nothing to press, so it isn't a button.
          <View accessible accessibilityRole="image" accessibilityLabel="You" style={styles.action}>
            <Mark color={sampleMe.hue} ink="#fff" initial={sampleMe.initials} />
          </View>
        ) : (
          <SettingsButton />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: 4,
    paddingRight: 10,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  workspace: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    flex: 1,
    minHeight: TOUCH,
    borderRadius: 8,
  },
  name: { fontSize: 22, fontWeight: "700", flexShrink: 1 },
  chevron: { marginLeft: -3 },
  actions: { flexDirection: "row", alignItems: "center" },
  action: { width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center" },
});
