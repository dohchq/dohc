import { collectionWords } from "@dohc/interface-words/collections";
import { Search, X } from "../icons";
import { StyleSheet, TextInput, View } from "react-native";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { SpringPressable } from "../SpringPressable";

/** The relay refuses Collection queries longer than 200 characters. */
export const COLLECTION_SEARCH_MAX_LENGTH = 200;

export function CollectionSearchBar({
  value,
  onChangeText,
  onSubmit,
  onClear,
  accessibilityLabel = collectionWords.searchRecords,
}: {
  value: string;
  onChangeText(text: string): void;
  onSubmit(): void;
  onClear(): void;
  accessibilityLabel?: string;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.bar, { backgroundColor: theme.field }]}>
      <Search size={18} color={theme.subtle} strokeWidth={2} />
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={collectionWords.searchRecords}
        placeholderTextColor={theme.subtle}
        returnKeyType="search"
        onSubmitEditing={onSubmit}
        autoCorrect={false}
        maxLength={COLLECTION_SEARCH_MAX_LENGTH}
        accessibilityLabel={accessibilityLabel}
        style={[styles.input, { color: theme.ink }]}
      />
      {value.length > 0 ? (
        <SpringPressable
          onPress={onClear}
          android_ripple={ripple(theme, true)}
          style={({ pressed }) => [styles.clear, pressOpacity(pressed, 0.85)]}
          accessibilityRole="button"
          accessibilityLabel={collectionWords.clearSearch}
        >
          <X size={18} color={theme.subtle} strokeWidth={2} />
        </SpringPressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginHorizontal: 16,
    marginTop: 4,
    marginBottom: 8,
    paddingLeft: 12,
    paddingRight: 4,
    minHeight: TOUCH,
    borderRadius: 10,
  },
  input: { flex: 1, fontSize: 16, paddingVertical: 8 },
  clear: { width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center" },
});
