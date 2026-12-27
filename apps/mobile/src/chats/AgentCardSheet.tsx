import * as Crypto from "expo-crypto";
import { Platform, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AgentMark } from "../AgentMark";
import type { Author } from "../conversation/types";
import { useTheme, type IdentityHue } from "../theme";
import { AS_REPORTED } from "@dohc/interface-words/notices";
import { agentCardLabel, type AgentCard } from "./agentCard";

// Shared sheet layout for SampleAgentCard and ServerAgentCard. It paints no background of its own, so the sheet's
// surface fills it to the bottom edge. Android's sheet reaches under the navigation bar, so its lines stop above it.
export function AgentCardSheet({
  card,
  hue,
  connected,
}: {
  card: AgentCard;
  hue?: IdentityHue;
  connected: boolean;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View
      style={[
        styles.sheet,
        { paddingBottom: 12 + (Platform.OS === "android" ? insets.bottom : 0) },
      ]}
      accessible
      accessibilityLabel={agentCardLabel(card)}
    >
      <AgentMark hue={hue} connected={connected} size={36} />
      <View style={styles.lines}>
        <Text style={[styles.name, { color: theme.ink }]}>
          {card.name}
          {card.nameAsReported ? (
            <Text style={[styles.line, { color: theme.muted }]}>{` ${noBreak(AS_REPORTED)}`}</Text>
          ) : null}
        </Text>
        {card.kindLine ? (
          <Text style={[styles.line, { color: theme.muted }]}>{card.kindLine}</Text>
        ) : null}
        {card.reported ? (
          <Text
            style={[styles.line, { color: theme.muted }]}
          >{`${card.reported} ${noBreak(AS_REPORTED)}`}</Text>
        ) : null}
      </View>
    </View>
  );
}

// In-memory handoff for tapped server agent badges scoped to the active workspace store instance, so external deep
// links or workspace/account switches cannot reopen or forge a card from another context.
const RECENT_CARDS = new Map<string, { readonly author: Author; readonly instance: number }>();
const MAX_CARDS = 16;

export function rememberAgentCard(author: Author, instance: number): string {
  for (const [key, entry] of RECENT_CARDS) {
    if (entry.instance !== instance) RECENT_CARDS.delete(key);
  }
  const key = Crypto.randomUUID();
  RECENT_CARDS.set(key, { author, instance });
  if (RECENT_CARDS.size > MAX_CARDS) {
    const oldest = RECENT_CARDS.keys().next().value;
    if (oldest !== undefined) RECENT_CARDS.delete(oldest);
  }
  return key;
}

export function readAgentCard(
  key: string | undefined,
  instance: number | undefined,
): Author | undefined {
  if (!key || instance === undefined) return undefined;
  const entry = RECENT_CARDS.get(key);
  if (!entry) return undefined;
  if (entry.instance !== instance) {
    RECENT_CARDS.delete(key);
    return undefined;
  }
  return entry.author;
}

// "(as reported)" never breaks: the rest of a line may wrap anywhere, the mark stays whole.
function noBreak(text: string): string {
  return text.replace(/ /g, "\u00a0");
}

const styles = StyleSheet.create({
  sheet: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    paddingHorizontal: 20,
    paddingTop: 24,
  },
  lines: { flex: 1, gap: 4 },
  name: { fontSize: 17, fontWeight: "600", lineHeight: 22 },
  line: { fontSize: 15, fontWeight: "400", lineHeight: 20 },
});
