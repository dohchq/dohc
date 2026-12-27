import { collectionWords } from "@dohc/interface-words/collections";
import { useEffect, useState } from "react";
import { useBackCloses } from "../backCloses";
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
  placeholder = collectionWords.searchRecords,
  accessibilityLabel = placeholder,
}: {
  value: string;
  onChangeText(text: string): void;
  onSubmit(): void;
  onClear(): void;
  placeholder?: string;
  accessibilityLabel?: string;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.bar, { backgroundColor: theme.field }]}>
      <Search size={18} color={theme.subtle} strokeWidth={2} />
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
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

/**
 * A search bar that keeps its own text, so typing draws only the bar and not the records under it. `onSearch` hears
 * the text after a pause, or at once when it is submitted or cleared. Android's Back clears the text and calls
 * `onReset` while there is text or the records are `narrowed` another way.
 */
export function CollectionSearchField({
  applied,
  narrowed,
  onSearch,
  onReset,
  accessibilityLabel,
}: {
  /** The search the records show, which the field starts with. */
  applied: string;
  narrowed: boolean;
  onSearch(text: string): void;
  onReset(): void;
  accessibilityLabel: string;
}) {
  const [text, setText] = useState(applied);
  useEffect(() => {
    if (!text.trim()) {
      onSearch("");
      return;
    }
    const timer = setTimeout(() => onSearch(text), 200);
    return () => clearTimeout(timer);
  }, [text, onSearch]);
  useBackCloses(text !== "" || narrowed, () => {
    setText("");
    onReset();
  });
  return (
    <CollectionSearchBar
      value={text}
      onChangeText={setText}
      onSubmit={() => onSearch(text)}
      onClear={() => setText("")}
      accessibilityLabel={accessibilityLabel}
    />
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
  input: { flex: 1, fontSize: 17, paddingVertical: 8 },
  clear: { width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center" },
});
