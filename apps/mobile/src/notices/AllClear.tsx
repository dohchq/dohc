import { noticesWords } from "@dohc/interface-words/notices";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { Check } from "../icons";
import { Landed } from "../Landed";
import { useTheme } from "../theme";

/** The check over All clear. `lands` counts only as it mounts. */
export function AllClear({ lands }: { lands: boolean }) {
  const theme = useTheme();
  const [landing] = useState(lands);
  const check = <Check size={40} color={theme.subtle} strokeWidth={1.75} />;
  return (
    <View style={emptyStyles.empty}>
      {landing ? <Landed>{check}</Landed> : check}
      <Text style={[emptyStyles.emptyText, { color: theme.ink }]}>{noticesWords.allClear}</Text>
    </View>
  );
}

// As the sample's empty Notices: iOS's empty-content proportions, a little under the middle of the screen.
export const emptyStyles = StyleSheet.create({
  empty: { alignItems: "center", gap: 12, paddingTop: 200 },
  emptyText: { fontSize: 20, fontWeight: "600" },
});
