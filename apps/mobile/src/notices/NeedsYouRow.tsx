import { noticesWords } from "@dohc/interface-words/notices";
import { useRouter } from "expo-router";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { useOutboxState } from "../conversation/useOutbox";
import { ChevronRight, CircleHelp } from "../icons";
import { NO_QUESTIONS, type OpenQuestionList } from "../server/openQuestions";
import { RipplePressable } from "../RipplePressable";
import { WIDE_GIVE } from "../SpringPressable";
import { useTheme } from "../theme";
import { pressFill, ripple, TOUCH } from "../touch";
import { answersStand, questionId } from "./decisionStack";
import type { AnswerDrafts } from "./answerDrafts";
import { answerLookup, outstandingQuestions } from "./noticeAnswers";

const noSubscribe = () => () => undefined;
const none = () => NO_QUESTIONS;
const noDrafts = () => 0;

export interface NeedsYou extends OpenQuestionList {
  /**
   * How many questions wait for the person: those the list names that no answer of theirs is settling, and those whose
   * answer on this phone wasn't sent, whatever the list says.
   */
  readonly waiting: number;
  readonly drafts: ReturnType<AnswerDrafts["summary"]>;
  /** The phone holds an answer that isn't settled, or can't read whether it does. */
  readonly outstanding: boolean;
}

/** The account's open questions, with where this phone's answers to them stand. */
export function useNeedsYou(): NeedsYou {
  const { questions, outbox, answerDrafts } = useAccountStores();
  const drafts = useSyncExternalStore(
    answerDrafts?.subscribe ?? noSubscribe,
    answerDrafts?.summary ?? noDrafts,
  );
  useEffect(() => {
    void answerDrafts?.load();
  }, [answerDrafts]);
  const signIn = useSignIn();
  const list = useSyncExternalStore(questions?.subscribe ?? noSubscribe, questions?.state ?? none);
  const outboxState = useOutboxState(outbox);
  return useMemo(() => {
    const scope = { origin: signIn.origin, accountId: signIn.userId };
    const answers = answerLookup(outboxState, scope);
    const unsettled = outstandingQuestions(outboxState, scope);
    // After a failed read, the list says nothing certain, but the phone still knows its own answers.
    const named = list.problem === null ? list.questions : [];
    const waiting = new Set(
      [...named, ...(typeof unsettled === "string" ? [] : unsettled)].flatMap((question) => {
        const stand = answersStand(answers(question.workspaceId, question.messageId));
        return stand === null || stand === "unsent" ? [questionId(question)] : [];
      }),
    );
    return {
      ...list,
      waiting: waiting.size,
      drafts,
      outstanding: unsettled.length > 0 || drafts !== 0,
    };
  }, [list, outboxState, signIn, drafts]);
}

/** Also keep Needs you reachable when the phone has drafts but the server lists no questions. */
export function NeedsYouRow() {
  const theme = useTheme();
  const router = useRouter();
  const { waiting, truncated, drafts } = useNeedsYou();
  const label =
    waiting > 0
      ? noticesWords.questionsNeedYou(waiting, truncated)
      : drafts === "read-failed"
        ? noticesWords.draftsUnavailable
        : drafts === "save-failed"
          ? noticesWords.draftNotSaved
          : typeof drafts === "number" && drafts > 0
            ? noticesWords.answerDrafts(drafts)
            : null;
  if (!label) return null;
  return (
    <View style={styles.inset}>
      <RipplePressable
        give={WIDE_GIVE}
        radius={16}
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
    </View>
  );
}

const styles = StyleSheet.create({
  inset: { marginHorizontal: 16, marginTop: 8, marginBottom: 4 },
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
