import { noticesWords } from "@dohc/interface-words/notices";
import { StyleSheet, Text, View } from "react-native";
import { confirm } from "../confirm";
import { useTheme } from "../theme";
import { useMounted } from "../useMounted";
import { ActionPill } from "./ActionPill";
import type { AnswerDrafts } from "./answerDrafts";

/** The draft key is opaque here. Never reconstruct a question or show its old option labels. */
export function DraftRecovery({
  ids,
  drafts,
  discard,
}: {
  ids: readonly string[];
  drafts: AnswerDrafts;
  discard: AnswerDrafts["discard"];
}) {
  const theme = useTheme();
  const mounted = useMounted();
  if (!ids.length) return null;
  const body = [styles.body, { color: theme.ink }];
  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={[body, styles.heading]}>
        {noticesWords.answerDrafts(ids.length)}
      </Text>
      <Text style={[styles.body, { color: theme.subtle }]}>{noticesWords.draftRecovery}</Text>
      {ids.map((id) => {
        const draft = drafts.get(id);
        if (!draft && !drafts.damaged(id)) return null;
        const choice = draft?.selection?.kind === "option";
        const remove = async () => {
          const agreed = await confirm({
            title: noticesWords.discardDraftTitle,
            message: noticesWords.discardDraftMessage,
            confirm: noticesWords.discardDraft,
            destructive: true,
          });
          if (agreed && mounted.current) discard(id, draft);
        };
        return (
          <View key={id} style={[styles.card, { borderColor: theme.outline }]}>
            {!draft ? (
              <Text style={body}>{noticesWords.draftDamaged}</Text>
            ) : choice || draft.notes?.length ? (
              <Text style={body}>{noticesWords.draftChoice}</Text>
            ) : !draft.otherText.trim() ? (
              <Text style={body}>{noticesWords.draftEmpty}</Text>
            ) : null}
            {draft?.otherText ? (
              <Text selectable style={body}>
                {draft.otherText}
              </Text>
            ) : null}
            {draft?.notes?.map(({ text }, index) => (
              <Text key={index} selectable style={body}>
                {text}
              </Text>
            ))}
            <View style={styles.actions}>
              <ActionPill
                label={noticesWords.discardDraft}
                destructive
                onPress={() => void remove()}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 10, paddingHorizontal: 16, paddingTop: 24 },
  heading: { fontWeight: "600" },
  body: { fontSize: 17, lineHeight: 22 },
  card: { gap: 12, padding: 16, borderRadius: 20, borderWidth: 1 },
  actions: { flexDirection: "row" },
});
