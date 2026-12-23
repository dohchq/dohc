import { documentWords } from "@dohc/interface-words/documents";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { memo, useCallback, useMemo, useState } from "react";
import {
  FlatList,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ListRenderItem,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { copyText } from "../copy";
import { Copy, X } from "../icons";
import { useShowToast } from "../notices/Toast";
import { useTheme, type Theme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import type { ParsedCsv } from "./csvParse";
import { SpringPressable } from "../SpringPressable";

const LINE = 20;
const PAD_Y = 12;
const PAD_X = 12;
// Columns fit their widest text among the header and first rows, in the average width of a 15 pt character.
const CHAR = 8;
const SAMPLE_ROWS = 50;
const MIN_COL = 72;
const MAX_COL = 240;
const NUMERIC = /^-?\$?[\d,]+(?:\.\d+)?%?$/;

type Row = readonly string[];
type Layout = { readonly widths: readonly number[]; readonly height: number };

/** A CSV or TSV file as a table: a header that stays in place over rows that scroll, wider tables sideways. */
export function CsvTable({ parsed }: { parsed: ParsedCsv }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const showToast = useShowToast();
  const { fontScale } = useWindowDimensions();
  const [selected, setSelected] = useState<string | null>(null);
  const layout = useMemo<Layout>(() => {
    const sample = [parsed.headers, ...parsed.rows.slice(0, SAMPLE_ROWS)];
    const widths = parsed.headers.map((_, column) => {
      const chars = Math.max(...sample.map((row) => row[column]!.length));
      return Math.min(MAX_COL, Math.max(MIN_COL, chars * CHAR + 2 * PAD_X)) * fontScale;
    });
    return { widths, height: Math.ceil(LINE * fontScale) + 2 * PAD_Y };
  }, [parsed, fontScale]);
  const copy = useCallback(
    (value: string) => {
      copyText(value);
      showToast({ tone: "success", title: documentWords.copied });
    },
    [showToast],
  );
  const renderItem = useCallback<ListRenderItem<Row>>(
    ({ item, index }) => (
      <TableRow
        cells={item}
        layout={layout}
        theme={theme}
        background={index % 2 === 1 ? theme.panel : theme.bg}
        onSelect={setSelected}
        onCopy={copy}
      />
    ),
    [layout, theme, copy],
  );
  const getItemLayout = useCallback(
    (_: unknown, index: number) => ({
      length: layout.height,
      offset: layout.height * index,
      index,
    }),
    [layout.height],
  );
  const bottomBar = selected !== null || parsed.truncated;
  return (
    <View style={[styles.flex, { backgroundColor: theme.bg }]}>
      <ScrollView horizontal style={styles.flex} contentContainerStyle={styles.scrollContent}>
        <View style={styles.table}>
          <TableRow
            cells={parsed.headers}
            layout={layout}
            theme={theme}
            background={theme.panel}
            header
          />
          <FlatList
            data={parsed.rows}
            renderItem={renderItem}
            keyExtractor={rowKey}
            getItemLayout={getItemLayout}
            initialNumToRender={30}
            windowSize={7}
            style={styles.flex}
            contentContainerStyle={bottomBar ? undefined : { paddingBottom: insets.bottom }}
          />
        </View>
      </ScrollView>
      {selected !== null ? (
        <View
          style={[
            styles.bar,
            {
              backgroundColor: theme.raised,
              borderTopColor: theme.line,
              paddingBottom: parsed.truncated ? 8 : Math.max(10, insets.bottom),
            },
          ]}
        >
          <Text selectable numberOfLines={3} style={[styles.selectedText, { color: theme.ink }]}>
            {selected}
          </Text>
          <SpringPressable
            onPress={() => copy(selected)}
            android_ripple={ripple(theme, true)}
            accessibilityRole="button"
            accessibilityLabel={workspaceWords.copyCell}
            style={({ pressed }) => [styles.barAction, pressOpacity(pressed)]}
          >
            <Copy size={16} color={theme.ink} strokeWidth={2} />
          </SpringPressable>
          <SpringPressable
            onPress={() => setSelected(null)}
            android_ripple={ripple(theme, true)}
            accessibilityRole="button"
            accessibilityLabel={documentWords.close}
            style={({ pressed }) => [styles.barAction, pressOpacity(pressed)]}
          >
            <X size={16} color={theme.muted} strokeWidth={2} />
          </SpringPressable>
        </View>
      ) : null}
      {parsed.truncated ? (
        <View
          style={[
            styles.footerWrap,
            {
              backgroundColor: theme.panel,
              borderTopColor: theme.line,
              paddingBottom: Math.max(10, insets.bottom),
            },
          ]}
        >
          <Text style={[styles.footer, { color: theme.subtle }]}>
            {workspaceWords.csvTruncated(parsed.rows.length)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const rowKey = (_: Row, index: number) => String(index);

const TableRow = memo(function TableRow({
  cells,
  layout,
  theme,
  background,
  header = false,
  onSelect,
  onCopy,
}: {
  cells: Row;
  layout: Layout;
  theme: Theme;
  background: string;
  header?: boolean;
  onSelect?: (value: string) => void;
  onCopy?: (value: string) => void;
}) {
  return (
    <View
      style={[
        styles.row,
        { height: layout.height, backgroundColor: background, borderColor: theme.line },
      ]}
    >
      {cells.map((value, column) => (
        <Text
          key={column}
          numberOfLines={1}
          ellipsizeMode="tail"
          accessibilityRole={header ? "header" : undefined}
          onPress={onSelect && value ? () => onSelect(value) : undefined}
          onLongPress={onCopy && value ? () => onCopy(value) : undefined}
          accessibilityActions={onCopy && value ? COPY_ACTIONS : undefined}
          onAccessibilityAction={
            onCopy && value
              ? (event) => {
                  if (event.nativeEvent.actionName === "copy") onCopy(value);
                }
              : undefined
          }
          style={[
            styles.cell,
            {
              width: layout.widths[column],
              color: theme.ink,
              borderColor: theme.line,
            },
            header ? styles.headerCell : NUMERIC.test(value) && styles.numeric,
          ]}
        >
          {value}
        </Text>
      ))}
    </View>
  );
});

const COPY_ACTIONS = [{ name: "copy", label: workspaceWords.copyCell }];

const styles = StyleSheet.create({
  flex: { flex: 1 },
  scrollContent: { minWidth: "100%", flexGrow: 1 },
  table: { flexGrow: 1 },
  row: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
  cell: {
    fontSize: 15,
    // React Native scales the line with the text size, as the row height does.
    lineHeight: LINE,
    paddingHorizontal: PAD_X,
    paddingVertical: PAD_Y,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  headerCell: { fontWeight: "600" },
  numeric: { fontVariant: ["tabular-nums"] },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 14,
    paddingRight: 4,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  selectedText: { flex: 1, fontSize: 14, lineHeight: 19, marginRight: 4 },
  barAction: { width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center" },
  footerWrap: {
    paddingHorizontal: PAD_X,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footer: { fontSize: 13 },
});
