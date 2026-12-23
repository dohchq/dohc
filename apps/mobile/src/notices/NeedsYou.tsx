import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { Stack, useIsFocused, useRouter } from "expo-router";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  Platform,
  StyleSheet,
  Text,
  View,
  type ViewInstance,
} from "react-native";
import { KeyboardAwareScrollView, KeyboardController } from "react-native-keyboard-controller";
import Animated, { Keyframe, ReduceMotion, useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount, useSignIn } from "../account/AccountProvider";
import { workspaceName } from "../chats/workspaceName";
import { blockedBy } from "../conversation/conversationWrites";
import { createPollDraftStore, PollDrafts } from "../conversation/pollDrafts";
import { RISE } from "../conversation/Rise";
import { useLocalActions, useOutboxState } from "../conversation/useOutbox";
import { CircleMinus } from "../icons";
import { QUICK_MS } from "../motion";
import { readChats, readThread } from "../server/workspaceReads";
import { useTheme } from "../theme";
import { HoldRow, RetryRow } from "../workspace/ListStates";
import { ActionPill } from "./ActionPill";
import { AllClear } from "./AllClear";
import { allClear, createDecisionStack, type StackView } from "./decisionStack";
import { NoticeAnswer } from "./NoticeAnswer";
import { answerLookup, answerView, createNoticeEditor } from "./noticeAnswers";
import { useNotices } from "./NoticesState";
import { createNoticeTargets, type MessageTarget } from "./noticeWrites";
import { listedWorkspace } from "./phoneNotice";
import { shortAgo } from "./rowAccessibility";
import { SwipeRow, type SwipeRowMethods } from "./SwipeRow";

// Every open question the account's agents asked, one at a time (decisionStack.ts). Answering lands and brings the next;
// Skip, or a swipe left, keeps the question and its draft for later. It ends on Notices' All clear, and only when
// nothing is skipped, on its way, unsent or unread. Until then it says what's left.

function useDecisionStack() {
  const signIn = useSignIn();
  const { questions, outbox, workspaces } = useAccount();
  const { answered } = useNotices();
  const drafts = useContext(PollDrafts);
  const [ownDrafts] = useState(createPollDraftStore);
  const kept = drafts ?? ownDrafts;
  const outboxState = useOutboxState(outbox);
  const latest = useRef(workspaces);
  latest.current = workspaces;
  const made = useMemo(() => {
    if (!questions) return null;
    const scope = { origin: signIn.origin, accountId: signIn.userId };
    const answers = (target: MessageTarget) =>
      answerLookup(outbox.state(), scope)(target.workspaceId, target.messageId);
    const targets = createNoticeTargets({
      signIn,
      read: (workspaceId, threadId, signal) =>
        readThread(signIn.client, workspaceId, threadId, signal),
      readChats: (workspaceId, signal) => readChats(signIn.client, workspaceId, signal),
      onThread: (workspaceId, thread) => outbox.handoff(signIn, workspaceId, thread.messages),
    });
    const stack = createDecisionStack({
      list: questions,
      targets,
      outbox,
      answers,
      shows: (workspaceId) => {
        const list = latest.current;
        if (list.status !== "ready") return false;
        const entry = listedWorkspace(list.workspaces, workspaceId);
        return entry?.showOnPhone === true && entry.canOpen;
      },
      editor: () => editor,
      drafts: kept,
      onDone: answered,
    });
    const editor = createNoticeEditor({ signIn, outbox, verify: stack.verify, answers });
    return { stack, editor };
  }, [signIn, questions, outbox, kept, answered]);
  return { made, outboxState, drafts: kept, workspaces };
}

const noSubscribe = () => () => undefined;
const RESTING: StackView = { kind: "rest", skipped: 0, sending: 0, list: "failed" };

export function NeedsYou() {
  const theme = useTheme();
  const { bottom } = useSafeAreaInsets();
  const focused = useIsFocused();
  const reduced = useReducedMotion();
  const { made, outboxState, drafts, workspaces } = useDecisionStack();
  const view = useSyncExternalStore(
    made?.stack.subscribe ?? noSubscribe,
    made?.stack.state ?? (() => RESTING),
  );
  const visit = useSyncExternalStore(
    made?.editor.subscribe ?? noSubscribe,
    made?.editor.state ?? (() => null),
  );
  // Only on screen: a thread opened over it, or leaving, stops its reads. Its skips and drafts stay while it's open.
  useEffect(() => (focused ? made?.stack.start() : undefined), [focused, made]);
  // The workspaces show or hide apart from what the stack follows.
  useEffect(() => made?.stack.refresh(), [made, workspaces]);

  const clear = allClear(view);
  const met = useRef(false);
  if (view.kind === "question") met.current = true;
  useEffect(() => {
    if (clear) AccessibilityInfo.announceForAccessibility(noticesWords.allClear);
  }, [clear]);
  return (
    <>
      <Stack.Screen options={OPTIONS} />
      <KeyboardAwareScrollView
        style={{ backgroundColor: theme.bg }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        bottomOffset={16}
        contentContainerStyle={{ paddingBottom: 24 + (Platform.OS === "android" ? bottom : 0) }}
      >
        {made && view.kind === "question" ? (
          <Animated.View
            key={view.question.id}
            entering={reduced ? undefined : RISE}
            exiting={LEAVES}
          >
            <Card
              view={view}
              editing={visit?.noticeId === view.question.id ? visit : null}
              editor={made.editor}
              drafts={drafts}
              blocked={outboxState ? blockedBy(outboxState) !== null : true}
              onSkip={made.stack.skip}
              onRetry={made.stack.retry}
            />
          </Animated.View>
        ) : clear ? (
          <AllClear lands={met.current} />
        ) : view.kind === "rest" && made ? (
          <Rest view={view} onUnskip={made.stack.unskip} onRetry={made.stack.retry} />
        ) : null}
      </KeyboardAwareScrollView>
    </>
  );
}

function Card({
  view,
  editing,
  editor,
  drafts,
  blocked,
  onSkip,
  onRetry,
}: {
  view: Extract<StackView, { kind: "question" }>;
  editing: ReturnType<ReturnType<typeof createNoticeEditor>["state"]>;
  editor: ReturnType<typeof createNoticeEditor>;
  drafts: NonNullable<ReturnType<typeof createPollDraftStore>>;
  blocked: boolean;
  onSkip(): void;
  onRetry(): void;
}) {
  const theme = useTheme();
  const router = useRouter();
  const { workspaces, currentWorkspaceId, chooseWorkspace } = useAccount();
  const actions = useLocalActions(editor.recovery, blocked);
  const { question, standing } = view;
  const { id, workspaceId, threadId, messageId } = question;
  const swipe = useRef<SwipeRowMethods>(null);
  const open = useCallback(() => {
    chooseWorkspace(workspaceId);
    router.push({
      pathname: "/chat/[id]",
      params: { id: threadId, thread: "1", workspace: workspaceId, message: messageId },
    });
  }, [chooseWorkspace, router, workspaceId, threadId, messageId]);
  const base = answerView({
    noticeId: id,
    shown: view.shown,
    verified: view.verified,
    showing: true,
    named: question,
    answers: view.answers,
    editor,
    visit: editing,
    actions,
  });
  // The draft outlives the visit, so a skipped question shows it again.
  const answer = base && {
    ...base,
    draft: () => drafts.get(id)?.otherText ?? "",
    keepDraft: (text: string) => drafts.set(id, { selection: null, otherText: text }),
    cancel: () => {
      drafts.clear(id);
      base.cancel();
    },
  };
  // A card that has just shown its question takes VoiceOver, so the next is heard without a search.
  const card = useRef<ViewInstance>(null);
  const ready = view.shown !== null;
  useEffect(() => {
    if (!ready) return;
    const frame = requestAnimationFrame(() => {
      if (card.current) AccessibilityInfo.sendAccessibilityEvent(card.current, "focus");
    });
    return () => cancelAnimationFrame(frame);
  }, [ready]);
  const place =
    workspaces.status === "ready" && workspaceId !== currentWorkspaceId
      ? listedWorkspace(workspaces.workspaces, workspaceId)
      : undefined;
  const ago = shortAgo(Math.max(0, Math.floor((Date.now() - question.askedAtMs) / 60_000)));
  const landing = standing === "sending" || (standing === "done" && view.answers.length > 0);
  const surface = { backgroundColor: theme.raised, borderColor: theme.line };
  return (
    <View style={styles.stack}>
      <View style={[styles.card, surface]}>
        <SwipeRow
          ref={swipe}
          onDismiss={() => {
            void KeyboardController.dismiss();
            onSkip();
          }}
          onGone={nothing}
          returning={false}
          heldOpen={false}
          leftIcon={null}
          rightIcon={<CircleMinus size={22} color={theme.ink} strokeWidth={2} />}
        >
          <View ref={card} style={[styles.inside, { backgroundColor: theme.raised }]}>
            {answer && ready ? (
              <NoticeAnswer answer={answer} stackedAs={id} />
            ) : standing === "unread" ? (
              <>
                <Text style={[styles.line, { color: theme.ink }]}>
                  {noticesWords.questionReadFailed}
                </Text>
                <RetryRow label={noticesWords.questionReadFailed} onRetry={onRetry} />
              </>
            ) : (
              <HoldRow />
            )}
            <Text style={[styles.meta, { color: theme.subtle }]}>
              {place ? `${workspaceName(place)} · ${ago}` : ago}
            </Text>
            {landing ? null : (
              <View style={styles.actions}>
                <ActionPill label={noticesWords.skip} onPress={() => swipe.current?.dismiss()} />
                <ActionPill label={noticesWords.open} onPress={open} />
              </View>
            )}
          </View>
        </SwipeRow>
      </View>
      {view.more ? <View style={[styles.under, surface]} /> : null}
    </View>
  );
}

/** What keeps the stack from All clear once no question is left to show. */
function Rest({
  view,
  onUnskip,
  onRetry,
}: {
  view: Extract<StackView, { kind: "rest" }>;
  onUnskip(): void;
  onRetry(): void;
}) {
  const theme = useTheme();
  const { skipped, sending, list } = view;
  if (skipped === 0 && sending === 0 && list === "checking") return <HoldRow />;
  const line = (text: string): ReactNode => (
    <Text style={[styles.restText, { color: theme.ink }]}>{text}</Text>
  );
  return (
    <View style={styles.rest}>
      {sending > 0 ? line(chatWords.answersSending(sending)) : null}
      {skipped > 0 ? (
        <>
          {line(noticesWords.skippedQuestions(skipped))}
          <ActionPill label={noticesWords.showSkipped} onPress={onUnskip} />
        </>
      ) : null}
      {list === "cut" ? line(noticesWords.moreQuestions) : null}
      {list === "failed" ? (
        <>
          {line(noticesWords.questionsReadFailed)}
          <ActionPill label={noticesWords.tryAgain} onPress={onRetry} />
        </>
      ) : null}
    </View>
  );
}

const nothing = () => undefined;
const OPTIONS = { title: noticesWords.needsYou };

/** An answered card lifts away as the next rises. */
const LEAVES = new Keyframe({
  0: { opacity: 1, transform: [{ translateY: 0 }] },
  100: { opacity: 0, transform: [{ translateY: -24 }] },
})
  .duration(QUICK_MS)
  .reduceMotion(ReduceMotion.System);

const styles = StyleSheet.create({
  stack: { paddingHorizontal: 16, paddingTop: 12 },
  card: { borderRadius: 20, borderWidth: 1, overflow: "hidden", zIndex: 1 },
  inside: { padding: 16, gap: 8 },
  under: {
    height: 24,
    marginTop: -14,
    marginHorizontal: 14,
    borderRadius: 18,
    borderWidth: 1,
    opacity: 0.7,
  },
  line: { fontSize: 17, lineHeight: 22 },
  meta: { fontSize: 13, fontVariant: ["tabular-nums"] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 },
  rest: { alignItems: "center", gap: 12, paddingTop: 160, paddingHorizontal: 32 },
  restText: { fontSize: 17, lineHeight: 22, textAlign: "center" },
});
