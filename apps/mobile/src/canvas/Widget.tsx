import { documentWords } from "@dohc/interface-words/documents";
import { canvasWords } from "@dohc/interface-words/workspace";
import { ActivityIndicator, StyleSheet, Text, View, useColorScheme } from "react-native";
import {
  AppWindow,
  ChevronRight,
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
  onShowChange,
}: {
  source: Source;
  sticky?: boolean;
  compact?: boolean;
  /** What the agents in a Room are doing, where other cards name their kind. */
  agents?: AgentState | null;
  /** Its file changed since this person last looked. It takes the kind's place, so the widget keeps its height. */
  change?: WidgetChange | null;
  onPress(): void;
  /** Opens what changed, from the label that says it did. */
  onShowChange?(): void;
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
  const label = changed && !compact && (
    <>
      <View style={[styles.dot, { backgroundColor: ink }]} />
      <Text numberOfLines={2} style={[styles.kind, styles.changed, { color: theme.ink }]}>
        {changed}
      </Text>
      <ChevronRight size={16} strokeWidth={2.2} color={theme.muted} />
    </>
  );
  const card = (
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
          <Icon size={compact ? 22 : ICON} strokeWidth={1.8} color={ink} />
        ) : (
          <ActivityIndicator color={theme.muted} />
        )}
        {label ? (
          // Holds the label's place. The one that shows lies over the card, so a tap and a screen reader find it.
          <View style={[styles.change, onShowChange && styles.unseen]}>{label}</View>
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
  if (compact) return card;
  return (
    <View style={styles.holder}>
      {card}
      {label && onShowChange ? (
        <View pointerEvents="box-none" style={styles.over}>
          <SpringPressable
            accessibilityRole="button"
            accessibilityLabel={canvasWords.showChange(changed ?? "", name)}
            onPress={onShowChange}
            // A full touch target that stays in the card's top half, so a tap on its middle still opens the work.
            hitSlop={{ top: PAD, bottom: 8, left: 6, right: PAD }}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [styles.change, pressOpacity(pressed, 0.7)]}
          >
            {label}
          </SpringPressable>
        </View>
      ) : null}
    </View>
  );
}

const PAD = 16;
const ICON = 24;

const styles = StyleSheet.create({
  holder: { flexGrow: 1 },
  widget: {
    flexGrow: 1,
    justifyContent: "space-between",
    minHeight: 112,
    gap: 26,
    padding: PAD,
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
  // The heading's label again, over the card. A tap beside it reaches the card.
  over: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    padding: PAD,
    paddingLeft: PAD + ICON + 9,
  },
  change: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    flexShrink: 1,
    minHeight: ICON,
  },
  unseen: { opacity: 0 },
  kind: { fontSize: 15, flexShrink: 1 },
  // A second line reaches into the gaps around the heading, so the cards below stay where they are.
  changed: { fontWeight: "600", marginVertical: -6 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  name: { fontSize: 18, fontWeight: "600", flexShrink: 1 },
});
