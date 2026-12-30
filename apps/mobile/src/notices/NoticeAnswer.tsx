import { documentWords } from "@dohc/interface-words/documents";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { SymbolView } from "expo-symbols";
import { useContext, useMemo, useState, useSyncExternalStore, type Ref } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  StyleSheet,
  Text,
  View,
  type ViewInstance,
} from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useBackCloses } from "../backCloses";
import { ProblemLine } from "../account/ProblemLine";
import { Composer } from "../conversation/Composer";
import type { Lanes } from "../conversation/conversationWrites";
import { DecisionCard, statusOf } from "../conversation/DecisionCard";
import { haptics } from "../haptics";
import { Landed } from "../Landed";
import { LocalFooter } from "../conversation/MessageRow";
import { PollDrafts } from "../conversation/pollDrafts";
import { ReplyContext, replyLabel, type ReplyTo } from "../conversation/ReplyContext";
import type { Message } from "../conversation/types";
import type { AnswerActions } from "../conversation/useOutbox";
import { WakeState } from "../conversation/WakeState";
import { useTheme } from "../theme";
import type { NoticeAnswerView } from "./phoneNotice";
import type { EvidenceScope } from "./decisionStack";
import { linkedQuestion, QuestionEvidence } from "./QuestionEvidence";
import { QuestionPages } from "./QuestionPages";
import { QuestionPictures } from "./QuestionPictures";
import type { ChatAttachment } from "../server/workspaceReads";
import { symbolFallback } from "../symbolFallback";

// An agent's question in its Notice's row. Collapsed, the row shows where the question stands, in its one element.
// Expanded, as a group whose controls VoiceOver reaches one by one, it shows the whole question as a read verified it,
// a poll's choices (staged until Send answer, with Your own answer and Decline), or the field named "Answer <name>"
// with Send and Cancel reply, and this phone's answers that aren't saved, with Send, Copy and Discard. The name is
// the verified message's author's, never the Notice's sender's. The field's text is kept above the row, so a recycled
// row shows it again, and through a failed read, with Send off. It closes once the field cleared the answer the outbox
// kept, so text typed meanwhile stays.

/** Every answer is a reply, and never a post. */
const REPLY_LANES: Lanes = { post: false, send: true };
const noSubscribe = () => () => undefined;
const ready = () => "ready" as const;

/** Where the question stands, under a collapsed row's text. VoiceOver hears it in the row's label. */
export function AnswerStatus({ answer }: { answer: NoticeAnswerView }) {
  const theme = useTheme();
  const status = statusOf(answer.decision, theme);
  return (
    <View style={styles.status}>
      <SymbolView
        name={status.symbol}
        size={15}
        tintColor={status.color}
        fallback={symbolFallback(status.symbol, 15, status.color)}
      />
      <Text style={[styles.statusText, { color: status.color }]}>{status.label}</Text>
    </View>
  );
}

/**
 * `stackedAs` is the question's draft key on Needs you, whose card is the question: it stays in full, answered or not,
 * its draft outlives the visit, and Skip stands in for Cancel reply.
 */
export function NoticeAnswer({
  answer,
  stackedAs,
  landing = false,
  questionRef,
  inspecting,
  onInspect,
  evidence,
  attachments,
}: {
  answer: NoticeAnswerView;
  stackedAs?: string;
  /** Its answer has just gone, and the next question is about to take its place, so it offers no Discard. */
  landing?: boolean;
  /** The question's own element, for VoiceOver's focus. */
  questionRef?: Ref<ViewInstance>;
  inspecting?: boolean;
  onInspect?(open: boolean): void;
  evidence?: EvidenceScope | null;
  attachments?: readonly ChatAttachment[] | undefined;
}) {
  const theme = useTheme();
  const { question, decision, editing, actions } = answer;
  const [problem, setProblem] = useState<string | null>(null);
  const to: ReplyTo = { name: question?.authorName ?? "", excerpt: "", answers: true };
  // The card's choices name the question by its ID; the card needs nothing else of it.
  const asked = useMemo<Message>(
    () => ({
      id: question?.id ?? "",
      author: { id: "", name: question?.authorName ?? "", kind: "agent" },
      at: "",
      minute: 0,
      body: [],
    }),
    [question],
  );
  const submitChoice = async (body: string, option?: string): Promise<boolean> => {
    setProblem(null);
    const outcome = await answer.submit(body, option);
    if (outcome.kind === "kept") haptics.landed();
    const held = outcome.kind === "kept" || outcome.kind === "withheld";
    if (held) {
      setProblem(null);
      void KeyboardController.dismiss();
    }
    if (outcome.kind === "not-kept") {
      haptics.refused();
      setProblem(chatWords.notKept);
      AccessibilityInfo.announceForAccessibility(chatWords.notKept);
    }
    return held;
  };
  const choices: AnswerActions = {
    blocked: !answer.answerable || actions.blocked,
    problems: new Map<string, string>(problem !== null && question ? [[question.id, problem]] : []),
    choose: (_message, option, body) => submitChoice(body, option),
    answerFreeForm: (_message, body) => submitChoice(body),
    decline: () => submitChoice(chatWords.declineBody),
    answer: () => undefined,
  };
  const open = editing !== null && question !== null;
  const polls = decision.options.length > 0;
  const drafts = useContext(PollDrafts);
  const stacked = stackedAs !== undefined;
  const storage = answer.draftStorage;
  const status = useSyncExternalStore(storage?.subscribe ?? noSubscribe, storage?.state ?? ready);
  const text = open && !polls ? answer.draft() : "";
  const body = question?.body;
  const linked = useMemo(() => (stacked && body ? linkedQuestion(body) : null), [stacked, body]);
  const pollDraftKey = stackedAs ?? (open ? `notice:${editing}:${question.id}` : undefined);
  // Text left when another answer won, or before its question was read again.
  const fieldless = !open || (polls && choices.blocked && decision.state.kind !== "open");
  const left = stacked && fieldless && answer.marks.length === 0 ? answer.draft()?.trim() : "";
  const cancelPoll = () => {
    if (pollDraftKey) drafts?.clear(pollDraftKey);
    void KeyboardController.dismiss();
    answer.cancel();
  };
  useBackCloses(open && !stacked && (polls || text === null), polls ? cancelPoll : answer.cancel);
  return (
    <View style={styles.answer}>
      {question && (open || stacked) ? (
        <View
          ref={questionRef}
          accessible
          accessibilityLabel={`${question.authorName}. ${linked?.text ?? question.body}`}
          style={stacked ? styles.stacked : [styles.question, { borderLeftColor: theme.line }]}
        >
          <Text style={[styles.author, { color: theme.ink }]}>{question.authorName}</Text>
          <Text style={[styles.body, { color: theme.ink }]}>{linked?.text ?? question.body}</Text>
        </View>
      ) : null}
      {linked && evidence ? <QuestionEvidence scope={evidence} links={linked.links} /> : null}
      {stacked && evidence && attachments?.length ? (
        <>
          <QuestionPages key={stackedAs} scope={evidence} attachments={attachments} />
          <QuestionPictures
            scope={evidence}
            attachments={attachments}
            compare={decision.options.length === 2}
            onInspect={onInspect}
          />
        </>
      ) : null}
      {open && polls && !stacked ? <ReplyContext to={to} onCancel={cancelPoll} /> : null}
      <DecisionCard
        message={asked}
        decision={decision}
        {...(pollDraftKey ? { draftKey: pollDraftKey } : {})}
        keepsDraft={stacked}
        noticePreviewOpen={inspecting}
        {...(open && polls ? { answers: choices } : {})}
      />
      {left ? (
        <>
          <Text selectable style={[styles.body, { color: theme.ink }]}>
            {left}
          </Text>
          {answer.current && decision.state.kind !== "open" ? (
            <Text style={[styles.body, { color: theme.danger }]} accessibilityRole="alert">
              {chatWords.answerClosed}
            </Text>
          ) : null}
        </>
      ) : null}
      {answer.wakes ? (
        <WakeState
          wakes={answer.wakes.wakes}
          failed={answer.wakes.failed}
          onRetry={answer.wakes.retry}
        />
      ) : null}
      {stacked && !open && !decision.options.includes(answer.marks.at(-1)?.body ?? "")
        ? answer.marks.slice(-1).map((mark) => (
            <Landed key={mark.operationId}>
              <Text style={[styles.mine, { color: theme.ink, backgroundColor: theme.mine }]}>
                {mark.body}
              </Text>
            </Landed>
          ))
        : null}
      {(landing ? [] : answer.marks).map((mark) => (
        <LocalFooter
          key={mark.operationId}
          mark={mark}
          actions={actions}
          theme={theme}
          sendable={answer.sendable}
          discardsPending
        />
      ))}
      {text === null ? (
        <>
          <ReplyContext to={to} onCancel={() => answer.cancel()} />
          {status === "loading" ? (
            <ActivityIndicator size="small" accessibilityLabel={documentWords.loading} />
          ) : (
            <ProblemLine
              text={
                status === "read-failed"
                  ? noticesWords.draftsUnavailable
                  : noticesWords.draftDamaged
              }
              onRetry={status === "read-failed" ? () => void storage?.load() : undefined}
            />
          )}
        </>
      ) : open && !polls ? (
        <Composer
          key={editing}
          placeholder={replyLabel(to)}
          lanes={REPLY_LANES}
          blocked={actions.blocked || !answer.current ? "loading" : null}
          problem={null}
          replies
          replyTo={to}
          closed={answer.answerable || !answer.current ? null : chatWords.answerClosed}
          initialText={text}
          {...(stacked ? {} : { onCancelReply: answer.cancel })}
          onSubmit={(_kind, body) => answer.submit(body)}
          onText={answer.keepDraft}
          onCleared={() => {
            void KeyboardController.dismiss();
            answer.cancel();
          }}
          docked={false}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  answer: { gap: 6, marginTop: 6 },
  status: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: 4 },
  statusText: { fontSize: 15, fontWeight: "600" },
  question: { gap: 2, paddingLeft: 10, borderLeftWidth: 3 },
  stacked: { gap: 4 },
  mine: {
    alignSelf: "flex-end",
    fontSize: 17,
    lineHeight: 22,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 16,
    overflow: "hidden",
  },
  author: { fontSize: 15, fontWeight: "600" },
  body: { fontSize: 17, lineHeight: 22 },
});
