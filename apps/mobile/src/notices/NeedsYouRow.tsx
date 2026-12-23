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
import { answersStand } from "./decisionStack";
import { answerLookup, outstandingQuestions } from "./noticeAnswers";

const noSubscribe = () => () => undefined;
const none = () => NO_QUESTIONS;

export interface NeedsYou extends OpenQuestionList {
  /** How many listed questions still wait for the person: none of their answers is on its way or saved. */
  readonly waiting: number;
  /** The phone holds an answer that isn't settled, whatever the list says. */
  readonly outstanding: boolean;
}

/** The account's open questions, with where this phone's answers to them stand. */
export function useNeedsYou(): NeedsYou {
  const { questions, outbox } = useAccountStores();
  const signIn = useSignIn();
  const list = useSyncExternalStore(questions?.subscribe ?? noSubscribe, questions?.state ?? none);
  const outboxState = useOutboxState(outbox);
  return useMemo(() => {
    const scope = { origin: signIn.origin, accountId: signIn.userId };
    const answers = answerLookup(outboxState, scope);
    const waiting = list.questions.filter(({ workspaceId, messageId }) => {
      const stand = answersStand(answers(workspaceId, messageId));
      return stand === null || stand === "unsent";
    }).length;
    return { ...list, waiting, outstanding: outstandingQuestions(outboxState, scope).length > 0 };
  }, [list, outboxState, signIn]);
}

/** Opens the questions that wait for the person, over Notices' rows, while the server's last list has any. */
export function NeedsYouRow() {
  const theme = useTheme();
  const router = useRouter();
  const { problem, waiting, truncated } = useNeedsYou();
  // It stays while the list is read again, and goes once a read fails.
  if (problem !== null || waiting === 0) return null;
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
        { backgroundColor: theme.raised, borderColor: theme.raisedLine },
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
