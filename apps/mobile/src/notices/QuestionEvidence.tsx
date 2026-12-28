import { documentWords } from "@dohc/interface-words/documents";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { extractChatWorkReferenceTokens } from "@dohc/workspace-contracts/chat-mentions";
import { useLayoutEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useSignIn } from "../account/AccountProvider";
import { readRecordPreviews, type RecordPreview } from "../collections/recordPreview";
import { ChevronDown, ChevronRight, Link2 } from "../icons";
import { RipplePressable } from "../RipplePressable";
import type { SignIn } from "../server/account";
import { requestGenerations } from "../server/client";
import { appName } from "../server/phoneApps";
import { collectionOperations } from "../server/phoneCollections";
import { readLane } from "../server/readLane";
import { readWorkReferences } from "../server/workspaceReads";
import { useTheme } from "../theme";
import { pressFill, ripple, TOUCH } from "../touch";
import { ActionPill } from "./ActionPill";
import type { EvidenceScope } from "./decisionStack";

type Link = { reference: string; label: string };

/** Keep the agent's words and the order of its links. Repeats point to the same disclosure. */
export function linkedQuestion(body: string) {
  const tokens = extractChatWorkReferenceTokens(body);
  if (!tokens.length) return null;
  const links = new Map<string, Link>();
  for (const { reference } of tokens) {
    if (!links.has(reference))
      links.set(reference, { reference, label: noticesWords.numberedLink(links.size + 1) });
  }
  let text = "";
  let at = 0;
  for (const { reference, start, end } of tokens) {
    text +=
      body.slice(at, start) + (links.size === 1 ? chatWords.workLink : links.get(reference)!.label);
    at = end;
  }
  return { text: text + body.slice(at), links: [...links.values()] };
}

type Evidence = RecordPreview | string | null;

/** Owner reads only. Never borrow the open workspace's stores, navigation or cached values. */
async function readEvidence(
  signIn: SignIn,
  workspaceId: string,
  reference: string,
  signal: AbortSignal,
  current: () => boolean,
): Promise<Evidence> {
  const { client } = signIn;
  const { references } = await readWorkReferences(
    client,
    workspaceId,
    [reference],
    signal,
    "canvas",
  );
  let to = references[reference];
  if (!current() || to === undefined) return null;
  if (to === null) {
    // Canvas omits document records (files), Markdown collections and conversations.
    // Chat can map a missing record to its table, so only accept those omitted kinds.
    const chat = await readWorkReferences(client, workspaceId, [reference], signal);
    to = chat.references[reference];
    if (!current() || !to || !["file", "documentCollection", "thread", "chat"].includes(to.kind))
      return null;
  }
  switch (to.kind) {
    case "record": {
      let record: RecordPreview | null = null;
      await readRecordPreviews(
        collectionOperations(client, workspaceId, signal),
        [[reference, to]],
        current,
        (_, preview) => {
          record = preview;
        },
        "all",
      );
      return record;
    }
    case "documentCollection":
    case "file":
      return to.path;
    case "collection":
      return to.name ?? chatWords.workLinkCollection;
    case "app":
      return appName(to);
    case "thread":
      return chatWords.workLinkThread;
    case "chat":
      return chatWords.workLinkChat;
  }
}

/** Mounted for one expanded link on one confirmed list. A refresh drops even a successful old answer. */
function Details({
  workspaceId,
  reference,
  retry,
  height,
  remember,
}: {
  workspaceId: string;
  reference: string;
  retry(): void;
  height: number;
  remember(height: number): void;
}) {
  const theme = useTheme();
  const signIn = useSignIn();
  const [reads] = useState(() => requestGenerations());
  const [answer, setAnswer] = useState<{ signIn: SignIn; value: Evidence }>();
  useLayoutEffect(() => {
    if (!signIn.isCurrent()) return;
    const { id, signal } = reads.nextAbortable();
    const current = () => reads.isLatest(id) && signIn.isCurrent();
    const show = (value: Evidence) => {
      if (current()) setAnswer({ signIn, value });
    };
    void readLane(signIn)
      .screen(() => readEvidence(signIn, workspaceId, reference, signal, current), true)
      .then(show, () => show(null));
    return reads.abort;
  }, [signIn, workspaceId, reference, reads]);
  const value = answer?.signIn === signIn && signIn.isCurrent() ? answer.value : undefined;
  return (
    <View
      accessibilityLiveRegion="polite"
      style={[styles.details, value === undefined && { minHeight: height }]}
      onLayout={({ nativeEvent }) => {
        if (value !== undefined) remember(nativeEvent.layout.height);
      }}
    >
      {value === null ? (
        <View style={styles.failed}>
          <Text style={[styles.body, { color: theme.muted }]}>{chatWords.workLinkUnavailable}</Text>
          <ActionPill label={noticesWords.tryAgain} onPress={retry} />
        </View>
      ) : typeof value !== "object" ? (
        <Text style={[styles.body, { color: theme.ink }]}>{value ?? documentWords.loading}</Text>
      ) : (
        <>
          <View>
            <Text style={[styles.label, { color: theme.muted }]}>{value.table}</Text>
            <Text style={[styles.title, { color: theme.ink }]}>{value.name}</Text>
          </View>
          {value.details?.map(({ fieldId, label, value: text, highlighted }) => (
            <View key={fieldId} accessible style={styles.field}>
              <Text style={[styles.label, { color: theme.muted }]}>{label}</Text>
              <Text style={[styles.body, highlighted && styles.emphasis, { color: theme.ink }]}>
                {text}
              </Text>
            </View>
          ))}
        </>
      )}
    </View>
  );
}

export function QuestionEvidence({
  scope,
  links,
}: {
  scope: EvidenceScope;
  links: readonly Link[];
}) {
  const theme = useTheme();
  const [selected, select] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  // Hold the answer field still through the list's periodic recheck, keeping only the previous height.
  const [height, remember] = useState(0);
  return (
    <View style={[styles.panel, { backgroundColor: theme.panel }]}>
      <View style={styles.links}>
        {links.map(({ reference, label }) => {
          const expanded = selected === reference;
          const Chevron = expanded ? ChevronDown : ChevronRight;
          const title = links.length === 1 ? noticesWords.linkedWork : label;
          return (
            <RipplePressable
              key={reference}
              radius={12}
              clipStyle={styles.clip}
              accessibilityRole="button"
              accessibilityLabel={title}
              accessibilityState={{ expanded }}
              onPress={() => {
                remember(0);
                select(expanded ? null : reference);
              }}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [
                styles.link,
                expanded && links.length > 1 && { backgroundColor: theme.panel2 },
                pressFill(theme, pressed),
              ]}
            >
              <Link2 size={17} color={theme.muted} />
              <Text style={[styles.linkTitle, { color: theme.ink }]}>{title}</Text>
              <Chevron size={16} color={theme.muted} />
            </RipplePressable>
          );
        })}
      </View>
      {selected && links.some((link) => link.reference === selected) ? (
        <Details
          key={JSON.stringify([scope.workspaceId, scope.asOf, selected, attempt])}
          workspaceId={scope.workspaceId}
          reference={selected}
          retry={() => retry((count) => count + 1)}
          height={height}
          remember={remember}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { borderRadius: 12, marginVertical: 3 },
  links: { flexDirection: "row", flexWrap: "wrap" },
  clip: { flexGrow: 1, flexShrink: 1 },
  link: {
    flexDirection: "row",
    alignItems: "center",
    flexGrow: 1,
    flexShrink: 1,
    gap: 8,
    minHeight: TOUCH,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
  },
  linkTitle: { flexGrow: 1, flexShrink: 1, fontSize: 15, fontWeight: "600" },
  details: { paddingHorizontal: 12, paddingBottom: 12, gap: 10 },
  failed: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 },
  label: { fontSize: 14 },
  title: { fontSize: 18, fontWeight: "600" },
  field: { gap: 2 },
  body: { fontSize: 17, lineHeight: 22, flexShrink: 1 },
  emphasis: { fontWeight: "600" },
});
