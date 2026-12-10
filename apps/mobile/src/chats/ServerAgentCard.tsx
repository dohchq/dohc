import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStatus } from "../account/AccountProvider";
import { AgentMark } from "../AgentMark";
import { useTheme, type IdentityHue, type Theme } from "../theme";
import {
  AS_REPORTED,
  agentCard,
  agentCardLabel,
  agentCardWords,
  type AgentKind,
  type ReportedAgent,
} from "./agentCard";

type Params = {
  id?: string;
  name?: string;
  kind?: string;
  owner?: string;
  hue?: string;
  product?: string;
  version?: string;
  model?: string;
};

// An agent's card from a message's byline, in a signed-in build: the same small sheet as the sample's, from what the
// message carried. Signed out, or opened with no name, it closes rather than stand empty.
export function ServerAgentCard() {
  const theme = useTheme();
  const params = useLocalSearchParams<Params>();
  const { state } = useAccountStatus();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const name = params.name?.trim() ? params.name : undefined;
  const open = state.status === "signed-in" && name !== undefined;
  useEffect(() => {
    if (open || state.status === "loading") return;
    if (router.canGoBack()) router.back();
    else router.replace("/");
  }, [open, state.status, router]);
  if (!open || name === undefined) return null;
  const kind = agentKind(params.kind);
  const hue = identityHue(theme, params.hue);
  const reported = reportedAgent(params);
  const card = agentCard({
    name,
    named: name !== agentCardWords.unnamed,
    kind,
    ...(params.owner ? { owner: params.owner } : {}),
    ...(reported ? { reported } : {}),
  });
  return (
    <View
      style={[
        styles.sheet,
        { paddingBottom: 12 + (Platform.OS === "android" ? insets.bottom : 0) },
      ]}
      accessible
      accessibilityLabel={agentCardLabel(card)}
    >
      <AgentMark hue={hue} connected={kind !== "own"} size={36} />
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

function agentKind(kind: string | undefined): AgentKind {
  return kind === "connected" || kind === "own" ? kind : "unknown";
}

function identityHue(theme: Theme, hue: string | undefined): IdentityHue | undefined {
  return hue !== undefined && Object.hasOwn(theme.hues, hue) ? (hue as IdentityHue) : undefined;
}

function reportedAgent({ product, version, model }: Params): ReportedAgent | undefined {
  if (!product && !version && !model) return undefined;
  return {
    ...(product ? { product } : {}),
    ...(version ? { version } : {}),
    ...(model ? { model } : {}),
  };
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
