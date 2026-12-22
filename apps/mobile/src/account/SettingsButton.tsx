import { accountWords } from "@dohc/interface-words/account";
import { useRouter } from "expo-router";
import { StyleSheet, Text, View } from "react-native";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { useSignIn } from "./AccountProvider";
import { SpringPressable } from "../SpringPressable";

export function SettingsButton() {
  const theme = useTheme();
  const router = useRouter();
  const { email } = useSignIn();
  return (
    <SpringPressable
      style={({ pressed }) => [styles.action, pressOpacity(pressed)]}
      android_ripple={ripple(theme, true)}
      onPress={() => router.push("/settings")}
      accessibilityRole="button"
      accessibilityLabel={accountWords.settings}
    >
      <Mark color={theme.accent} ink={theme.bg} initial={[...email][0]?.toUpperCase() ?? ""} />
    </SpringPressable>
  );
}

type MarkProps = { color: string; ink: string; initial: string; size?: number };

export function Mark({ color, ink, initial, size = 34 }: MarkProps) {
  const circle = { backgroundColor: color, width: size, height: size, borderRadius: size / 2 };
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.me, circle]}
    >
      <Text
        style={[styles.initial, { color: ink, fontSize: Math.round(size * 0.36) }]}
        allowFontScaling={false}
      >
        {initial}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  action: { width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center" },
  me: { alignItems: "center", justifyContent: "center" },
  initial: { fontWeight: "700" },
});
