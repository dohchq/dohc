import {
  chatWords,
  noticesWords,
  relativeTime,
  spokenRelativeTime,
} from "@dohc/interface-words/notices";
import { Stack, useIsFocused, useRouter } from "expo-router";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AccessibilityInfo,
  AppState,
  Platform,
  StyleSheet,
  Text,
  View,
  type ViewInstance,
} from "react-native";
import {
  KeyboardAwareScrollView,
  KeyboardController,
  useKeyboardState,
} from "react-native-keyboard-controller";
import Animated, {
  Keyframe,
  ReduceMotion,
  useReducedMotion,
  withDelay,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount, useSignIn } from "../account/AccountProvider";
import { workspaceName } from "../chats/workspaceName";
import { blockedBy } from "../conversation/conversationWrites";
import { PollDrafts, type PollDraftStore } from "../conversation/pollDrafts";
import { useLocalActions, useOutboxState } from "../conversation/useOutbox";
import { CircleMinus } from "../icons";
import { QUICK_MS, SETTLE } from "../motion";
import { readChats, readThread } from "../server/workspaceReads";
import type { WorkspaceList } from "../server/workspaceList";
import { useTheme } from "../theme";
import { HoldRow } from "../workspace/ListStates";
import { ActionPill } from "./ActionPill";
import { AllClear } from "./AllClear";
import type { AnswerDrafts } from "./answerDrafts";
import { allClear, createDecisionStack, questionRoute, type StackView } from "./decisionStack";
import { DraftRecovery } from "./DraftRecovery";
import { NoticeAnswer } from "./NoticeAnswer";
import {
  answerLookup,
  answerView,
  createNoticeEditor,
  outstandingQuestions,
  type AnswerVisit,
  type NoticeEditor,
} from "./noticeAnswers";
import { useNotices } from "./NoticesState";
import { createNoticeTargets, type MessageTarget } from "./noticeWrites";
import { listedWorkspace } from "./phoneNotice";
import { SwipeRow, type SwipeRowMethods } from "./SwipeRow";

// Every open question the account's agents asked, one at a time (decisionStack.ts). Answering lands and brings the next;
// Skip, or a swipe left, keeps the question and its draft for later. It ends on Notices' All clear, and only when
// nothing is skipped, on its way, unsent or unread. Until then it says what's left.

function canShow(list: WorkspaceList, workspaceId: string) {
  if (list.status !== "ready" || list.pending.has(workspaceId)) return false;
  const entry = listedWorkspace(list.workspaces, workspaceId);
  return entry?.showOnPhone === true && entry.canOpen;
}

function useDecisionStack() {
  const signIn = useSignIn();
  const { questions, outbox, workspaces, reloadWorkspaces, answerDrafts: drafts } = useAccount();
  const { answered } = useNotices();
  if (!questions || !drafts) throw new Error("Needs you needs a signed-in account's Notices");
  const latest = useRef(workspaces);
  latest.current = workspaces;
  const made = useMemo(() => {
    const scope = { origin: signIn.origin, accountId: signIn.userId };
    let lookup: ReturnType<typeof answerLookup> | null = null;
    let of: ReturnType<typeof outbox.state> | null = null;
    const answers = (target: MessageTarget) => {
      const state = outbox.state();
      if (state !== of || !lookup) lookup = answerLookup((of = state), scope);
      return lookup(target.workspaceId, target.messageId);
    };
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
      outstanding: () => outstandingQuestions(outbox.state(), scope),
      shows: (workspaceId) => canShow(latest.current, workspaceId),
      onUnplaced: reloadWorkspaces,
      onRetry: () => {
        reloadWorkspaces();
        outbox.wake();
      },
      editor: () => editor,
      drafts,
      onDone: answered,
    });
    const editor = createNoticeEditor({ signIn, outbox, verify: stack.verify, answers });
    return { stack, editor };
  }, [signIn, questions, outbox, drafts, answered, reloadWorkspaces]);
  useEffect(() => () => made.editor.stop(), [made]);
  return { ...made, outbox, drafts, workspaces };
}

/** Whether the app is in front, or only behind Control Center or a system sheet. */
function useForeground() {
  const [front, setFront] = useState(AppState.currentState !== "background");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) =>
      setFront(next !== "background"),
    );
    return () => subscription.remove();
  }, []);
  return front;
}

export function NeedsYou() {
  const theme = useTheme();
  const { bottom } = useSafeAreaInsets();
  const shown = useIsFocused();
  const front = useForeground();
  const reduced = useReducedMotion();
  const { stack, editor, outbox, drafts, workspaces } = useDecisionStack();
  const outboxState = useOutboxState(outbox);
  const view = useSyncExternalStore(stack.subscribe, stack.state);
  const visit = useSyncExternalStore(editor.subscribe, editor.state);
  const storage = useSyncExternalStore(drafts.subscribe, drafts.state);
  const loaded = storage === "ready" || storage === "save-failed";
  useEffect(() => {
    if (!shown || !front) return;
    void drafts.load();
    return () => void drafts.save();
  }, [drafts, shown, front]);
  // Only on screen: a chat opened over it, the background, or leaving stops its reads. Its skips and drafts stay.
  useEffect(
    () => (shown && front && loaded ? stack.start() : undefined),
    [shown, front, loaded, stack],
  );
  // The workspaces show or hide apart from what the stack follows.
  useEffect(() => stack.refresh(), [stack, workspaces]);

  const clear = storage === "ready" && allClear(view);
  const met = useRef(false);
  if (view.kind === "question") met.current = true;
  // The card that had VoiceOver has gone, so what's left is said.
  const said =
    view.kind === "question" || !loaded
      ? ""
      : [
          ...(clear ? [noticesWords.allClear] : restLines(view)),
          ...(view.recovery.length ? [noticesWords.answerDrafts(view.recovery.length)] : []),
        ].join(" ");
  useEffect(() => {
    if (said) AccessibilityInfo.announceForAccessibility(said);
  }, [said]);
  return (
    <>
      <Stack.Screen options={OPTIONS} />
      <KeyboardAwareScrollView
        style={{ backgroundColor: theme.bg }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        onScrollBeginDrag={dismissKeyboardOnDrag}
        bottomOffset={UNDER_FIELD}
        contentContainerStyle={{ paddingBottom: 24 + (Platform.OS === "android" ? bottom : 0) }}
      >
        {storage === "read-failed" || storage === "save-failed" ? (
          <View style={styles.stack}>
            <Text style={[styles.line, { color: theme.danger }]} accessibilityRole="alert">
              {storage === "read-failed"
                ? noticesWords.draftsUnavailable
                : noticesWords.draftNotSaved}
            </Text>
            <ActionPill
              label={noticesWords.tryAgain}
              onPress={() => void (loaded ? drafts.save() : drafts.load())}
            />
          </View>
        ) : null}
        {!loaded ? (
          storage === "loading" ? (
            <HoldRow />
          ) : null
        ) : view.kind === "question" ? (
          <Animated.View
            key={view.question.id}
            entering={reduced ? undefined : RISES}
            exiting={LEAVES}
          >
            <Card
              view={view}
              visible={shown && front}
              editing={visit?.noticeId === view.question.id ? visit : null}
              editor={editor}
              drafts={drafts}
              blocked={outboxState ? blockedBy(outboxState) !== null : true}
              onSkip={stack.skip}
              onRetry={stack.retry}
            />
          </Animated.View>
        ) : clear ? (
          <AllClear lands={met.current} />
        ) : (
          <Animated.View key="rest" entering={reduced ? undefined : RISES}>
            <Rest view={view} onUnskip={stack.unskip} onRetry={stack.retry} />
          </Animated.View>
        )}
        {loaded && shown && front ? (
          <DraftRecovery ids={view.recovery} drafts={drafts} discard={stack.discard} />
        ) : null}
      </KeyboardAwareScrollView>
    </>
  );
}

function Card({
  view,
  visible,
  editing,
  editor,
  drafts,
  blocked,
  onSkip,
  onRetry,
}: {
  view: Extract<StackView, { kind: "question" }>;
  visible: boolean;
  editing: AnswerVisit | null;
  editor: NoticeEditor;
  drafts: AnswerDrafts;
  blocked: boolean;
  onSkip(id: string): void;
  onRetry(): void;
}) {
  const theme = useTheme();
  const router = useRouter();
  const { workspaces, currentWorkspaceId, chooseWorkspace } = useAccount();
  const actions = useLocalActions(editor.recovery, blocked);
  const { question, landing } = view;
  const { id, workspaceId, askedAtMs } = question;
  // An answered card keeps its height until it leaves, though its controls have gone.
  const [height, setHeight] = useState(0);
  // A swipe would fight the caret, and an answer on its way can't be put aside.
  const typing = useKeyboardState((state) => state.isVisible);
  const [inspecting, setInspecting] = useState(false);
  const swipe = useRef<SwipeRowMethods>(null);
  // The question is put aside once its card has flown, so the next doesn't rise over it.
  const flying = useRef(false);
  const open = useCallback(() => {
    chooseWorkspace(workspaceId);
    router.push(questionRoute(question, view.standing === "open" ? view.verified : null, drafts));
  }, [chooseWorkspace, router, workspaceId, question, view, drafts]);
  const base = answerView({
    noticeId: id,
    shown: view.shown,
    verified: view.verified,
    showing: view.placed,
    named: question,
    answers: view.answers,
    editor,
    visit: editing,
    actions,
  });
  // The draft outlives the visit, so a skipped question shows it again.
  // A late native edit or clear from a previous card must never replace the new visit's work.
  useLayoutEffect(() => (editing ? drafts.openField(id) : undefined), [drafts, editing, id]);
  const field = useMemo<PollDraftStore>(() => {
    const current = (key: string) =>
      key === id && editing !== null && editor.state() === editing && view.placed;
    return {
      get: (key) => (current(key) ? drafts.get(key) : undefined),
      set: (key, draft) => {
        if (current(key)) drafts.set(key, draft);
      },
      clear: (key) => {
        if (current(key)) drafts.clear(key);
      },
    };
  }, [drafts, editing, editor, id, view.placed]);
  const answer = base && {
    ...base,
    submit: (body: string, option?: string) => drafts.submit(id, base.submit, body, option),
    draft: () => field.get(id)?.otherText ?? "",
    keepDraft: (text: string) => field.set(id, { selection: null, otherText: text }),
    cancel: () => {
      if (editor.state() !== editing) return;
      field.clear(id);
      base.cancel();
    },
  };
  // The card can leave before a slow field says it cleared, which would leave the keyboard over the next one.
  useEffect(() => {
    if (landing) void KeyboardController.dismiss();
  }, [landing]);
  // A card that has risen with its question takes VoiceOver, so the next is heard without a search.
  const asked = useRef<ViewInstance>(null);
  const ready = view.shown !== null;
  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(() => {
      if (asked.current) AccessibilityInfo.sendAccessibilityEvent(asked.current, "focus");
    }, RISEN_MS);
    return () => clearTimeout(timer);
  }, [ready]);
  const entry =
    workspaces.status === "ready" && workspaceId !== currentWorkspaceId
      ? listedWorkspace(workspaces.workspaces, workspaceId)
      : undefined;
  const meta = (ago: (atMs: number) => string) =>
    [entry && workspaceName(entry), askedAtMs === null ? null : ago(askedAtMs)]
      .filter(Boolean)
      .join(" · ");
  const caption = meta(relativeTime);
  const surface = { backgroundColor: theme.bg, borderColor: theme.outline };
  return (
    <SwipeRow
      ref={swipe}
      enabled={!landing && !typing && !inspecting}
      onDismiss={(_height, travels) => {
        void KeyboardController.dismiss();
        if (travels) flying.current = true;
        else onSkip(id);
      }}
      onGone={() => {
        if (flying.current) onSkip(id);
        flying.current = false;
      }}
      returning={false}
      heldOpen={false}
      leftIcon={null}
      rightIcon={<CircleMinus size={22} color={theme.ink} strokeWidth={2} />}
    >
      <View style={[styles.stack, { backgroundColor: theme.bg }]}>
        <View
          style={[styles.card, surface, landing && { minHeight: height }]}
          onLayout={({ nativeEvent }) => {
            if (!landing) setHeight(nativeEvent.layout.height);
          }}
        >
          {answer ? (
            <PollDrafts value={field} key={JSON.stringify(answer.decision.options)}>
              <NoticeAnswer
                answer={answer}
                stackedAs={id}
                landing={landing}
                questionRef={asked}
                inspecting={inspecting}
                onInspect={setInspecting}
                attachments={view.verified?.question.attachments}
                evidence={
                  visible &&
                  workspaces.status === "ready" &&
                  !workspaces.problem &&
                  canShow(workspaces, workspaceId)
                    ? view.evidence
                    : null
                }
              />
            </PollDrafts>
          ) : view.unreadable ? null : (
            <HoldRow />
          )}
          {view.unreadable ? (
            <Text style={[styles.line, { color: theme.ink }]}>
              {noticesWords.questionReadFailed}
            </Text>
          ) : null}
          {caption ? (
            <Text
              style={[styles.meta, { color: theme.subtle }]}
              accessibilityLabel={meta(spokenRelativeTime)}
            >
              {caption}
            </Text>
          ) : null}
          {landing ? null : (
            <View style={styles.actions}>
              {view.unreadable ? (
                <ActionPill label={noticesWords.tryAgain} onPress={onRetry} />
              ) : null}
              <ActionPill label={noticesWords.skip} onPress={() => swipe.current?.dismiss()} />
              {view.placed ? <ActionPill label={noticesWords.open} onPress={open} /> : null}
            </View>
          )}
        </View>
        {view.more ? <View style={[styles.under, surface]} /> : null}
      </View>
    </SwipeRow>
  );
}

/** What the stack says once no question is left to show. */
function restLines(view: Extract<StackView, { kind: "rest" }>): readonly string[] {
  const { skipped, sending, list } = view;
  return [
    ...(sending > 0 ? [chatWords.answersSending(sending)] : []),
    ...(skipped > 0 ? [noticesWords.skippedQuestions(skipped)] : []),
    ...(list === "cut" ? [noticesWords.moreQuestions] : []),
    ...(list === "failed" ? [noticesWords.questionsReadFailed] : []),
  ];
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
  const lines = restLines(view);
  if (lines.length === 0) return view.list === "checking" ? <HoldRow /> : null;
  return (
    <View style={[styles.rest, view.recovery.length > 0 && styles.compact]}>
      {lines.map((line) => (
        <Text key={line} style={[styles.restText, { color: theme.ink }]}>
          {line}
        </Text>
      ))}
      <View style={styles.actions}>
        {view.skipped > 0 ? (
          <ActionPill label={noticesWords.showSkipped} onPress={onUnskip} />
        ) : null}
        {view.list === "failed" ? (
          <ActionPill label={noticesWords.tryAgain} onPress={onRetry} />
        ) : null}
      </View>
    </View>
  );
}

const dismissKeyboardOnDrag =
  Platform.OS === "android" ? () => void KeyboardController.dismiss() : undefined;
/** Room kept between the field and the keyboard, where a poll's Send answer sits. */
const UNDER_FIELD = 88;
/** Longer than a card takes to rise: VoiceOver can't land on one still fading in. */
const RISEN_MS = 600;
const OPTIONS = { title: noticesWords.needsYou };

/** The next card, or what's left, comes up from under the last once that one has lifted away. */
const RISES = () => {
  "worklet";
  return {
    initialValues: { opacity: 0, transform: [{ translateY: 72 }] },
    animations: {
      opacity: withDelay(QUICK_MS, withTiming(1, { duration: QUICK_MS })),
      transform: [{ translateY: withDelay(QUICK_MS, withSpring(0, { ...SETTLE, duration: 280 })) }],
    },
  };
};

/** An answered card lifts away. */
const LEAVES = new Keyframe({
  0: { opacity: 1, transform: [{ translateY: 0 }] },
  100: { opacity: 0, transform: [{ translateY: -24 }] },
})
  .duration(QUICK_MS)
  .reduceMotion(ReduceMotion.System);

const styles = StyleSheet.create({
  stack: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
  card: { borderRadius: 20, borderWidth: 1, padding: 16, gap: 8, zIndex: 1 },
  under: {
    height: 24,
    marginTop: -14,
    marginHorizontal: 14,
    borderRadius: 18,
    borderWidth: 1,
    opacity: 0.6,
  },
  line: { fontSize: 17, lineHeight: 22 },
  meta: { fontSize: 13, fontVariant: ["tabular-nums"] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 },
  rest: { alignItems: "center", gap: 12, paddingTop: 160, paddingHorizontal: 32 },
  compact: { paddingTop: 24 },
  restText: { fontSize: 17, lineHeight: 22, textAlign: "center" },
});
