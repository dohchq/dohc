import { CollectionSearchBar } from "./CollectionSearchBar";
import { collectionWords } from "@dohc/interface-words/collections";
import { haptics } from "../haptics";
import { Check, X } from "../icons";
import { useCallback, useEffect, useRef, useState } from "react";
import { FlatList, Platform, StyleSheet, Text, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ProblemLine } from "../account/ProblemLine";
import { shownProblem } from "../server/client";
import type {
  RecordCursor,
  RecordId,
  RelationOption,
  RelationOptionsPage,
} from "../server/phoneCollections";
import type { ReadProblem } from "../server/workspaceData";
import { useTheme } from "../theme";
import { pressFill, pressOpacity, ripple, slopTo, TOUCH } from "../touch";
import { RowPressable } from "../useRowPress";
import { EmptyLine, HoldRow } from "../workspace/ListStates";
import { useProblemText } from "../workspace/useView";
import { SpringPressable } from "../SpringPressable";

export interface RelationPickerProps {
  readonly name: string;
  readonly many: boolean;
  readonly selected: readonly RecordId[];
  readonly labels: Readonly<Record<string, string>>;
  readonly load: (
    search: string,
    after: RecordCursor | null,
    signal: AbortSignal,
  ) => Promise<RelationOptionsPage>;
  readonly onChange: (next: readonly RecordId[], labels: Readonly<Record<string, string>>) => void;
}

export function RelationPicker(props: RelationPickerProps) {
  const { name, many, selected, labels, load, onChange } = props;
  const insets = useSafeAreaInsets();
  const theme = useTheme();
  const problemText = useProblemText();
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<readonly RelationOption[]>([]);
  const [next, setNext] = useState<RecordCursor | null>(null);
  const [reading, setReading] = useState<"first" | "more" | null>("first");
  const [problem, setProblem] = useState<ReadProblem | null>(null);
  const [searchUnsupported, setSearchUnsupported] = useState(false);
  const [limitError, setLimitError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const known = useRef<Record<string, string>>({ ...labels });

  const fetchPage = useCallback(
    async (term: string, after: RecordCursor | null) => {
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      setReading(after ? "more" : "first");
      setProblem(null);
      try {
        const page = await load(term, after, abort.signal);
        if (abortRef.current !== abort || abort.signal.aborted) return;
        for (const opt of page.options) known.current[JSON.stringify(opt.value)] = opt.label;
        setOptions((cur) => {
          if (!after) return page.options;
          const seen = new Set(cur.map((item) => JSON.stringify(item.value)));
          return [...cur, ...page.options.filter((item) => !seen.has(JSON.stringify(item.value)))];
        });
        setNext(page.next);
        setSearchUnsupported(page.searchUnsupported);
        setReading(null);
      } catch (error) {
        const cause = shownProblem(error);
        if (abortRef.current !== abort || abort.signal.aborted || cause === null) return;
        setProblem(cause);
        setReading(null);
      }
    },
    [load],
  );
  useEffect(() => {
    const timer = setTimeout(() => void fetchPage(search.trim(), null), search ? 200 : 0);
    return () => clearTimeout(timer);
  }, [search, fetchPage]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const pickedKeys = new Set(selected.map((item) => JSON.stringify(item)));
  const toggle = (value: RecordId, label?: string) => {
    const key = JSON.stringify(value);
    if (label) known.current[key] = label;
    const on = pickedKeys.has(key);
    if (!on && many && selected.length >= 100) {
      setLimitError(collectionWords.tooManyRelations);
      haptics.refused();
      return;
    }
    setLimitError(null);
    haptics.toggled(!on);
    const updated = on
      ? selected.filter((item) => JSON.stringify(item) !== key)
      : many
        ? [...selected, value]
        : [value];
    const pickedLabels: Record<string, string> = {};
    for (const item of updated) {
      const k = JSON.stringify(item);
      if (Object.hasOwn(known.current, k)) pickedLabels[k] = known.current[k]!;
    }
    onChange(updated, pickedLabels);
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      <CollectionSearchBar
        value={search}
        onChangeText={setSearch}
        placeholder={collectionWords.searchField(name)}
        onSubmit={() => void fetchPage(search.trim(), null)}
        onClear={() => setSearch("")}
      />
      <KeyboardAvoidingView
        style={styles.container}
        behavior={Platform.OS === "android" ? "padding" : undefined}
        automaticOffset
      >
        <FlatList
          data={options}
          keyExtractor={(item) => JSON.stringify(item.value)}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
          ListHeaderComponent={
            <>
              {selected.length > 0 ? (
                <View style={styles.selected}>
                  {selected.map((item) => {
                    const key = JSON.stringify(item);
                    const label = known.current[key] ?? String(item);
                    return (
                      <SpringPressable
                        key={key}
                        onPress={() => toggle(item)}
                        hitSlop={slopTo(36)}
                        android_ripple={ripple(theme)}
                        style={({ pressed }) => [
                          styles.chip,
                          { backgroundColor: theme.panel2, borderColor: theme.line },
                          pressOpacity(pressed, 0.7),
                        ]}
                        accessibilityRole="button"
                        accessibilityLabel={`${collectionWords.remove} ${label}`}
                      >
                        <Text style={[styles.chipText, { color: theme.ink }]} numberOfLines={1}>
                          {label}
                        </Text>
                        <X size={15} color={theme.muted} strokeWidth={2} />
                      </SpringPressable>
                    );
                  })}
                </View>
              ) : null}
              {limitError ? (
                <Text style={[styles.error, { color: theme.danger }]} accessibilityRole="alert">
                  {limitError}
                </Text>
              ) : null}
              {problem ? (
                <View style={styles.pad}>
                  <ProblemLine
                    text={`${collectionWords.findFailed(name)} ${problemText(problem)}`}
                    onRetry={() => void fetchPage(search.trim(), null)}
                  />
                </View>
              ) : null}
            </>
          }
          renderItem={({ item }) => {
            const on = pickedKeys.has(JSON.stringify(item.value));
            return (
              <RowPressable
                onPress={() => toggle(item.value, item.label)}
                android_ripple={ripple(theme)}
                style={({ pressed }) => [
                  styles.row,
                  { borderColor: theme.line },
                  pressFill(theme, pressed),
                ]}
                accessibilityRole={many ? "checkbox" : "radio"}
                accessibilityState={many ? { checked: on } : { selected: on }}
              >
                <Text style={[styles.rowText, { color: theme.ink }]} numberOfLines={2}>
                  {item.label}
                </Text>
                {on ? <Check size={20} color={theme.accent} strokeWidth={2} /> : null}
              </RowPressable>
            );
          }}
          ListEmptyComponent={
            reading === "first" ? (
              <HoldRow />
            ) : problem ? undefined : searchUnsupported ? (
              <EmptyLine text={collectionWords.searchUnsupported} />
            ) : (
              <EmptyLine
                text={search.trim() ? collectionWords.noMatches : collectionWords.noRecords}
              />
            )
          }
          ListFooterComponent={reading === "more" ? <HoldRow /> : undefined}
          onEndReached={() => {
            if (next && reading === null) void fetchPage(search.trim(), next);
          }}
          onEndReachedThreshold={0.5}
        />
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  selected: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 36,
    maxWidth: "100%",
    paddingHorizontal: 12,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: { fontSize: 15, flexShrink: 1 },
  error: { fontSize: 14, paddingHorizontal: 16, paddingBottom: 8 },
  pad: { paddingHorizontal: 16 },
  row: {
    minHeight: TOUCH,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowText: { fontSize: 17, flex: 1 },
});
