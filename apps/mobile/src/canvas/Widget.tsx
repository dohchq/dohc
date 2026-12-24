import { documentWords } from "@dohc/interface-words/documents";
import { canvasWords } from "@dohc/interface-words/workspace";
import { ActivityIndicator, StyleSheet, Text, View, useColorScheme } from "react-native";
import {
  AppWindow,
  CircleAlert,
  File,
  FileText,
  Globe,
  MessageSquare,
  PenTool,
  Table2,
} from "../icons";
import { AgentStateLabel } from "../agents/AgentStateLabel";
import { spokenState, type AgentState } from "../agents/agentState";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import type { WidgetChange } from "./sources/changes";
import type { useCanvasSources } from "./sources/useCanvasSources";
import { SpringPressable, WIDE_GIVE } from "../SpringPressable";

export type Source = ReturnType<ReturnType<typeof useCanvasSources>["source"]> | { kind: "room" };

const icons = {
  app: AppWindow,
  browser: Globe,
  file: File,
  page: FileText,
  sketch: PenTool,
  list: Table2,
  room: MessageSquare,
  unavailable: CircleAlert,
};
const hues = {
  app: "indigo",
  browser: "teal",
  file: "amber",
  page: "blue",
  sketch: "plum",
  list: "teal",
  room: "rust",
} as const;

export function widgetInfo(source: Source, theme: ReturnType<typeof useTheme>) {
  const { kind } = source;
  const Icon = kind === "loading" ? null : icons[kind];
  const ink = kind === "unavailable" || kind === "loading" ? theme.muted : theme.hues[hues[kind]];
  const name =
    kind === "room"
      ? canvasWords.room
      : "name" in source
        ? source.name
        : kind === "loading"
          ? documentWords.loading
          : canvasWords.unavailable;
  return {
    name: source.kind === "list" && source.presentation ? name + " · " + source.presentation : name,
    Icon,
    ink,
  };
}

export const widgetBackground = (
  note: boolean | undefined,
  dark: boolean,
  theme: ReturnType<typeof useTheme>,
) => (note ? (dark ? "#493528" : "#fff2d7") : dark ? theme.panel : "#fffefa");

export function Widget({
  source,
  sticky,
  compact,
  agents,
  change,
  onPress,
}: {
  source: Source;
  sticky?: boolean;
  compact?: boolean;
  /** What the agents in a Room are doing, where other cards name their kind. */
  agents?: AgentState | null;
  /** Its file changed since this person last looked. It takes the kind's place, so the widget keeps its height. */
  change?: WidgetChange | null;
  onPress(): void;
}) {
  const theme = useTheme();
  const dark = useColorScheme() === "dark";
  const { kind } = source;
  const { name, Icon, ink } = widgetInfo(source, theme);
  const web = source.kind === "browser" ? source : null;
  const disabled = kind === "loading" || web?.desktop === true;
  const list = source.kind === "list" ? source : null;
  const caption = list
    ? list.caption
    : web &&
      [web.name !== web.host ? web.host : null, web.desktop ? canvasWords.desktop : null]
        .filter(Boolean)
        .join(" · ");
  const note = sticky && kind === "page";
  const type =
    list?.presentation ??
    ("name" in source ? (note ? canvasWords.note : canvasWords[source.kind]) : null);
  const changed = change && "name" in source ? canvasWords.changedSince(change.by) : null;
  return (
    <SpringPressable
      give={compact ? 0 : WIDE_GIVE}
      accessibilityRole="button"
      accessibilityLabel={[name, caption, changed, agents && spokenState(agents)]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint={kind === "unavailable" ? canvasWords.retryWidget : (type ?? undefined)}
      disabled={disabled}
      accessibilityState={{ busy: kind === "loading", disabled }}
      onPress={onPress}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [
        compact ? styles.line : styles.widget,
        {
          borderColor: theme.line,
          backgroundColor: compact ? theme.bg : widgetBackground(note, dark, theme),
        },
        pressOpacity(pressed, 0.7),
      ]}
    >
      <View style={styles.heading}>
        {Icon ? (
          <Icon size={compact ? 22 : 24} strokeWidth={1.8} color={ink} />
        ) : (
          <ActivityIndicator color={theme.muted} />
        )}
        {changed && !compact ? (
          <>
            <View style={[styles.dot, { backgroundColor: ink }]} />
            <Text numberOfLines={2} style={[styles.kind, styles.changed, { color: theme.ink }]}>
              {changed}
            </Text>
          </>
        ) : !compact && type ? (
          <Text style={[styles.kind, { color: theme.muted }]}>{type}</Text>
        ) : null}
        {agents ? <AgentStateLabel {...agents} /> : null}
      </View>
      <View style={{ flexShrink: 1 }}>
        <Text style={[styles.name, { color: kind === "unavailable" ? theme.muted : theme.ink }]}>
          {compact ? name : (list?.name ?? name)}
        </Text>
        {caption ? <Text style={[styles.kind, { color: theme.muted }]}>{caption}</Text> : null}
      </View>
    </SpringPressable>
  );
}

const styles = StyleSheet.create({
  widget: {
    flexGrow: 1,
    justifyContent: "space-between",
    minHeight: 112,
    gap: 26,
    padding: 16,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    boxShadow: "0 3px 9px rgba(35,29,20,0.07)",
  },
  line: {
    minHeight: TOUCH + 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingVertical: 12,
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  heading: { flexDirection: "row", alignItems: "center", gap: 9 },
  kind: { fontSize: 15, flexShrink: 1 },
  // A second line reaches into the gaps around the heading, so the cards below stay where they are.
  changed: { fontWeight: "600", marginVertical: -6 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  name: { fontSize: 18, fontWeight: "600", flexShrink: 1 },
});
