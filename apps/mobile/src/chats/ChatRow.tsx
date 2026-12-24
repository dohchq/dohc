import { chatWords as messageWords } from "@dohc/interface-words/notices";
import { SymbolView } from "expo-symbols";
import { CircleAlert } from "../icons";
import { memo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AgentMark } from "../AgentMark";
import { AgentStateLabel } from "../agents/AgentStateLabel";
import { spokenState } from "../agents/agentState";
import { markColor, useTheme, type Theme } from "../theme";
import { chatWords, countText } from "./chatLabels";
import type { ChatRowData } from "./types";
import { symbolFallback } from "../symbolFallback";
import { ripple, TOUCH } from "../touch";
import { useRowPress } from "../useRowPress";

// One line per chat, as in Slack: the leading mark says what it is, bright and bold says unread, grey says read, and the
// bell says muted.
export const ChatRow = memo(function ChatRow({
  row,
  onPress,
  onPressIn,
}: {
  row: ChatRowData;
  onPress(row: ChatRowData): void;
  onPressIn?: (row: ChatRowData) => void;
}) {
  const theme = useTheme();
  const press = useRowPress({
    onPressIn: () => onPressIn?.(row),
    onPress: () => onPress(row),
  });
  // An agent that gave no name is "Agent", as on the desktop.
  const name = row.kind === "agent" && row.name.trim() === "" ? chatWords.unnamedAgent : row.name;
  const tone = textTone(row, theme);
  const quiet = Boolean(row.muted);
  return (
    <Pressable
      {...press.handlers}
      android_ripple={ripple(theme)}
      style={[styles.row, press.pressed && { backgroundColor: theme.panel2 }]}
      accessibilityRole="button"
      accessibilityLabel={`${name}${row.kind === "agent" ? (row.connected ? ", connected agent" : ", agent") : ""}${row.unread ? ", unread" : ""}${row.count ? `, ${row.count} new` : ""}${row.agentKind && row.agentText ? `, ${spokenState({ kind: row.agentKind, name: row.agentName, text: row.agentText })}` : ""}${row.muted ? ", muted" : ""}${row.unsent ? `, ${messageWords.unsentInChat}` : ""}`}
    >
      <Leading row={row} theme={theme} pressed={press.pressed} />
      <Text
        numberOfLines={1}
        style={[styles.name, { color: tone, fontWeight: row.unread && !quiet ? "700" : "400" }]}
      >
        {name}
      </Text>
      {row.agentKind && row.agentText ? (
        <View style={styles.agent}>
          <AgentStateLabel
            kind={row.agentKind}
            name={row.agentName}
            text={row.agentText}
            finish={row.agentFinish}
          />
        </View>
      ) : null}
      {row.unsent ? (
        <View style={styles.trailing}>
          <CircleAlert size={17} color={theme.danger} strokeWidth={2} />
        </View>
      ) : null}
      {row.muted ? (
        <View style={styles.trailing}>
          <SymbolView
            name="bell.slash"
            size={15}
            tintColor={theme.subtle}
            fallback={symbolFallback("bell.slash", 15, theme.subtle)}
          />
        </View>
      ) : null}
      {row.unread && !quiet && !row.count ? (
        <View style={styles.trailing}>
          <View style={[styles.dot, { backgroundColor: theme.ink }]} />
        </View>
      ) : null}
      {row.count ? (
        <Count
          count={row.count}
          addressed={row.kind === "person" || row.kind === "agent"}
          theme={theme}
        />
      ) : null}
    </Pressable>
  );
});

function Leading({ row, theme, pressed }: { row: ChatRowData; theme: Theme; pressed: boolean }) {
  if (row.kind === "group" || row.kind === "comment") {
    const tone = textTone(row, theme);
    const bold = row.unread && !row.muted;
    return (
      <View style={styles.lead}>
        <SymbolView
          name={row.kind === "group" ? "number" : "doc.text"}
          size={17}
          weight={bold ? "bold" : "regular"}
          tintColor={tone}
          fallback={symbolFallback(
            row.kind === "group" ? "number" : "doc.text",
            17,
            tone,
            bold ? 2.75 : 2,
          )}
        />
      </View>
    );
  }
  if (row.kind === "agent")
    return (
      <View style={styles.lead}>
        <AgentMark hue={row.agentHue} connected={row.connected} size={30} />
      </View>
    );
  return (
    <View style={styles.lead}>
      <View style={[styles.person, { backgroundColor: row.hue ?? markColor(row.id) }]}>
        <Text style={styles.initials} allowFontScaling={false}>
          {row.initials}
        </Text>
      </View>
      {row.online ? (
        <View
          style={[
            styles.presence,
            { backgroundColor: theme.presence, borderColor: pressed ? theme.panel2 : theme.bg },
          ]}
        />
      ) : null}
    </View>
  );
}

function textTone(row: ChatRowData, theme: Theme) {
  if (row.muted) return theme.subtle;
  return row.unread ? theme.ink : theme.muted;
}

// The desktop's unread count in its two tones: ink when you were addressed (a person or your agent), quiet for
// a group you only follow. Past 99 it says 99+.
function Count({ count, addressed, theme }: { count: number; addressed: boolean; theme: Theme }) {
  return (
    <View style={[styles.count, { backgroundColor: addressed ? theme.ink : theme.quietCount }]}>
      <Text style={[styles.countText, { color: addressed ? theme.bg : theme.ink }]}>
        {countText(count)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: TOUCH,
    paddingHorizontal: 16,
  },
  lead: { width: 30, height: 30, alignItems: "center", justifyContent: "center" },
  person: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  initials: { color: "#fff", fontSize: 11, fontWeight: "700" },
  presence: {
    position: "absolute",
    right: -1,
    bottom: -1,
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 2,
  },
  name: { flex: 1, fontSize: 17 },
  // The name keeps at least half the row, whatever an agent is called.
  agent: { maxWidth: "50%", flexShrink: 1 },
  // Trailing marks (count, bell, section chevron) share one centre line.
  trailing: { width: 20, alignItems: "center" },
  dot: { width: 8, height: 8, borderRadius: 4 },
  count: {
    minWidth: 18,
    minHeight: 18,
    borderRadius: 9,
    paddingHorizontal: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  countText: { fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] },
});
