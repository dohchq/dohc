import { noticesWords } from "@dohc/interface-words/notices";
import { useRouter } from "expo-router";
import { useMemo, useSyncExternalStore } from "react";
import { StyleSheet, Text } from "react-native";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { useOutboxState } from "../conversation/useOutbox";
import { ChevronRight, CircleHelp } from "../icons";
import { NO_QUESTIONS, type OpenQuestionList } from "../server/openQuestions";
import { RipplePressable } from "../RipplePressable";
import { WIDE_GIVE } from "../SpringPressable";
import { useTheme } from "../theme";
import { pressFill, ripple, TOUCH } from "../touch";
import { answerLookup } from "./noticeAnswers";

const noSubscribe = () => () => undefined;
const none = () => NO_QUESTIONS;

/** The account's open questions, and how many still wait for the person, less those this phone's answers are on their way to. */
export function useNeedsYou(): OpenQuestionList & { readonly waiting: number } {
  const { questions, outbox } = useAccountStores();
  const signIn = useSignIn();
  const list = useSyncExternalStore(questions?.subscribe ?? noSubscribe, questions?.state ?? none);
  const outboxState = useOutboxState(outbox);
  return useMemo(() => {
    const answers = answerLookup(outboxState, { origin: signIn.origin, accountId: signIn.userId });
    const waiting = list.questions.filter(({ workspaceId, messageId }) =>
      answers(workspaceId, messageId).every(
        (record) => record.stage === "refused" || record.withheld,
      ),
    ).length;
    return { ...list, waiting };
  }, [list, outboxState, signIn]);
}

/** Opens the questions that wait for the person, over Notices' rows, while the server's latest list has any. */
export function NeedsYouRow() {
  const theme = useTheme();
  const router = useRouter();
  const { confirmed, waiting, truncated } = useNeedsYou();
  if (!confirmed || waiting === 0) return null;
  const label = noticesWords.questionsNeedYou(waiting, truncated);
  return (
    <RipplePressable
      give={WIDE_GIVE}
      radius={16}
      clipStyle={styles.clip}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => router.push("/needs-you")}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: theme.raised, borderColor: theme.line },
        pressFill(theme, pressed),
      ]}
    >
      <CircleHelp size={20} color={theme.warning} strokeWidth={2} />
      <Text style={[styles.label, { color: theme.ink }]}>{label}</Text>
      <ChevronRight size={18} color={theme.subtle} strokeWidth={2} />
    </RipplePressable>
  );
}

const styles = StyleSheet.create({
  clip: { marginHorizontal: 16, marginTop: 8, marginBottom: 4 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: TOUCH + 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 16,
    borderWidth: 1,
    overflow: "hidden",
  },
  label: { flex: 1, fontSize: 17, lineHeight: 22, fontWeight: "600" },
});
