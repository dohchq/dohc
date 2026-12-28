import { useMounted } from "../useMounted";
import { chatWords } from "@dohc/interface-words/notices";
import { haptics } from "../haptics";
import { SymbolView, type SymbolViewProps } from "expo-symbols";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View, type ViewInstance } from "react-native";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";
import { useBackCloses } from "../backCloses";
import type { CanvasLayout } from "../canvas/connected/model";
import { roomPictures } from "../canvas/room/room";
import { ActionPill } from "../notices/ActionPill";
import type { EvidenceScope } from "../notices/decisionStack";
import { QuestionPictures } from "../notices/QuestionPictures";
import { useTheme, type Theme } from "../theme";
import { RipplePressable } from "../RipplePressable";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";
import { decisionWord } from "./decisionAnswers";
import { PollDrafts, stagedChoice, type PollDraft, type PollSelection } from "./pollDrafts";
import { RevealAboveComposer } from "./revealAboveComposer";
import type { Decision, Message } from "./types";
import type { AnswerActions } from "./useOutbox";
import { symbolFallback } from "../symbolFallback";
import { WIDE_GIVE } from "../SpringPressable";

const EMPTY_DRAFT: PollDraft = { selection: null, otherText: "" };

/** Only a confirmed owner Room supplies a scope. Ordinary chats have none. */
export const RoomEvidence = createContext<
  (EvidenceScope & { cards: CanvasLayout["cards"] }) | null
>(null);

// Under a message that asks a question or a poll: whether it's answered, a poll's choices in its author's own words,
// an inline custom answer option, and Answer on a question without choices. Selecting a poll choice stages it until
// Send answer is tapped so scrolling taps never send by accident.
export function DecisionCard({
  message,
  decision,
  answers,
  draftKey,
  keepsDraft = false,
  noticePreviewOpen = false,
}: {
  message: Message;
  decision: Decision;
  answers?: AnswerActions;
  /** Overrides the draft store key, e.g. to scope a Notice's poll draft to its open visit. */
  draftKey?: string;
  /** Leaves the draft in its store when another answer wins, for the screen to show. */
  keepsDraft?: boolean;
  /** Needs you shows its pictures above the card and owns Back while inspecting one. */
  noticePreviewOpen?: boolean;
}) {
  const theme = useTheme();
  const { state, options, details } = decision;
  const open = state.kind === "open";
  const canAnswer = answers !== undefined && !answers.blocked && open;
  const chosen = "chosen" in state ? state.chosen : null;
  const status = statusOf(decision, theme);
  const problem = answers?.problems.get(message.id);
  const drafts = useContext(PollDrafts);
  const room = useContext(RoomEvidence);
  const [roomPreviewOpen, setRoomPreviewOpen] = useState(false);
  const pictures = useMemo(() => {
    if (
      !room ||
      !open ||
      options.length !== 2 ||
      message.author.kind !== "agent" ||
      message.deleted ||
      message.local ||
      !message.attachments?.length
    )
      return null;
    return (
      <QuestionPictures
        key={message.id}
        scope={room}
        attachments={message.attachments}
        compare
        onInspect={setRoomPreviewOpen}
        frames={roomPictures(room.cards, message, options)}
      />
    );
  }, [room, open, options, message]);
  const key = draftKey ?? message.id;
  const [draft, setDraft] = useState<PollDraft>(
    () => (open ? drafts?.get(key) : undefined) ?? EMPTY_DRAFT,
  );
  const { selection, otherText, notes } = draft;
  const [addingNote, setAddingNote] = useState(false);
  const [otherError, setOtherError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const mountedRef = useMounted();
  const draftKeyRef = useRef(key);
  draftKeyRef.current = key;
  const shouldFocusField = useRef(false);
  const reveal = useContext(RevealAboveComposer);
  const actionsRef = useRef<ViewInstance>(null);

  useEffect(() => {
    shouldFocusField.current = false;
    setAddingNote(false);
    setOtherError(null);
    setSubmitting(false);
    if (state.kind !== "open") {
      if (!keepsDraft) drafts?.clear(key);
      setDraft(EMPTY_DRAFT);
      return;
    }
    setDraft(drafts?.get(key) ?? EMPTY_DRAFT);
  }, [drafts, key, state.kind, keepsDraft]);

  const choice = stagedChoice(draft);
  const stagedOption = choice && options.includes(choice.option) ? choice.option : null;
  const otherSelected = selection?.kind === "other";
  const editing =
    otherSelected || (stagedOption !== null && (addingNote || choice?.note !== undefined));
  const selectedAnswer = otherSelected || stagedOption !== null;
  useEffect(() => {
    if (!editing || !reveal) return;
    const subscription = KeyboardEvents.addListener("keyboardDidShow", () => {
      if (actionsRef.current) reveal(actionsRef.current);
    });
    return () => subscription.remove();
  }, [editing, reveal]);

  const updateDraft = (next: PollDraft) => {
    setDraft(next);
    drafts?.set(key, next);
  };

  const editField = (text: string) => {
    if (otherSelected) {
      updateDraft({ ...draft, otherText: text });
      if (otherError) setOtherError(null);
    } else if (stagedOption !== null) {
      setAddingNote(true);
      const next = notes?.filter(({ option }) => option !== stagedOption) ?? [];
      if (text) next.push({ option: stagedOption, text });
      updateDraft({ ...draft, notes: next });
    }
  };

  const selectOption = (option: string) => {
    if (submitting) return;
    haptics.tick();
    shouldFocusField.current = false;
    setAddingNote(false);
    setOtherError(null);
    const next: PollSelection | null = stagedOption === option ? null : { kind: "option", option };
    updateDraft({ ...draft, selection: next });
  };

  const toggleOther = () => {
    if (submitting) return;
    haptics.tick();
    setAddingNote(false);
    setOtherError(null);
    if (otherSelected && otherText.trim().length === 0) {
      shouldFocusField.current = false;
      updateDraft({ ...draft, selection: null });
      void KeyboardController.dismiss();
      return;
    }
    shouldFocusField.current = true;
    updateDraft({ ...draft, selection: { kind: "other" } });
  };

  const cancelSelection = () => {
    if (submitting) return;
    shouldFocusField.current = false;
    setAddingNote(false);
    setOtherError(null);
    updateDraft(EMPTY_DRAFT);
    void KeyboardController.dismiss();
  };
  useBackCloses(
    canAnswer && selection !== null && !roomPreviewOpen && !noticePreviewOpen,
    cancelSelection,
  );

  const send = async (run: () => Promise<boolean> | void) => {
    const currentKey = key;
    setSubmitting(true);
    try {
      const sent = await run();
      if (!mountedRef.current || draftKeyRef.current !== currentKey || sent === false) return;
      void KeyboardController.dismiss();
      drafts?.clear(currentKey);
      setDraft(EMPTY_DRAFT);
      setAddingNote(false);
      setOtherError(null);
    } finally {
      if (mountedRef.current && draftKeyRef.current === currentKey) setSubmitting(false);
    }
  };
  const submitAnswer = () => {
    if (!canAnswer || submitting || selection === null) return;
    if (choice) {
      if (stagedOption === null) return;
      return send(() => answers.choose(message, choice.option, choice.body));
    }
    const trimmed = otherText.trim();
    if (!trimmed) return setOtherError(chatWords.writeAnswerFirst);
    return send(() => answers.answerFreeForm(message, trimmed));
  };
  const declinePoll = () => {
    if (canAnswer && !submitting) return send(() => answers.decline(message));
  };

  return (
    <View style={styles.card}>
      {pictures}
      <View style={styles.status} accessible accessibilityLabel={status.label}>
        <SymbolView
          name={status.symbol}
          size={15}
          tintColor={status.color}
          fallback={symbolFallback(status.symbol, 15, status.color)}
        />
        <Text style={[styles.statusText, { color: status.color }]}>{status.label}</Text>
      </View>
      {options.length > 0 ? (
        <View style={styles.options}>
          {options.map((option, index) => {
            const selected = canAnswer ? stagedOption === option : chosen === option;
            const pending = !canAnswer && selected && state.kind === "answering";
            const savedSelected = !canAnswer && selected && !pending;
            const detail = details[index];
            const color = savedSelected
              ? theme.bg
              : canAnswer || selected
                ? theme.ink
                : theme.muted;
            return (
              <RipplePressable
                give={WIDE_GIVE}
                key={option}
                radius={14}
                disabled={!canAnswer || submitting}
                onPress={() => selectOption(option)}
                android_ripple={canAnswer && !submitting ? ripple(theme) : undefined}
                accessibilityRole="button"
                accessibilityLabel={detail ? `${option}. ${detail}` : option}
                accessibilityState={{
                  selected,
                  busy: pending || submitting,
                  disabled: !canAnswer || submitting,
                }}
                style={({ pressed }) => [
                  styles.option,
                  {
                    backgroundColor: savedSelected
                      ? theme.accent
                      : pending || (canAnswer && selected)
                        ? theme.mine
                        : "transparent",
                    borderColor: selected ? theme.accent : theme.outline,
                  },
                  !savedSelected &&
                    !pending &&
                    !(canAnswer && selected) &&
                    pressFill(theme, pressed),
                  // On its way: the border dashes, beside the button's busy state, as a pending reaction's does.
                  pending && styles.pending,
                ]}
              >
                {canAnswer ? (
                  <View
                    style={[
                      styles.radio,
                      {
                        borderColor: selected ? theme.accent : theme.subtle,
                        backgroundColor: selected ? theme.accent : "transparent",
                      },
                    ]}
                  >
                    {selected ? (
                      <View style={[styles.radioDot, { backgroundColor: theme.bg }]} />
                    ) : null}
                  </View>
                ) : savedSelected ? (
                  <SymbolView
                    name="checkmark"
                    size={14}
                    weight="bold"
                    tintColor={theme.bg}
                    fallback={symbolFallback("checkmark", 14, theme.bg)}
                  />
                ) : null}
                <View style={styles.optionWords}>
                  <Text style={[styles.optionText, { color }]}>{option}</Text>
                  {detail ? (
                    <Text
                      style={[
                        styles.optionDetail,
                        { color: savedSelected ? theme.bg : theme.muted },
                      ]}
                    >
                      {detail}
                    </Text>
                  ) : null}
                </View>
              </RipplePressable>
            );
          })}
          {canAnswer ? (
            <RipplePressable
              give={WIDE_GIVE}
              radius={14}
              disabled={submitting}
              onPress={toggleOther}
              android_ripple={!submitting ? ripple(theme) : undefined}
              accessibilityRole="button"
              accessibilityLabel={chatWords.yourOwnAnswer}
              accessibilityState={{ selected: otherSelected, disabled: submitting }}
              style={({ pressed }) => [
                styles.option,
                {
                  backgroundColor: otherSelected ? theme.mine : "transparent",
                  borderColor: otherSelected ? theme.accent : theme.outline,
                },
                !otherSelected && pressFill(theme, pressed),
              ]}
            >
              <View
                style={[
                  styles.radio,
                  {
                    borderColor: otherSelected ? theme.accent : theme.subtle,
                    backgroundColor: otherSelected ? theme.accent : "transparent",
                  },
                ]}
              >
                {otherSelected ? (
                  <View style={[styles.radioDot, { backgroundColor: theme.bg }]} />
                ) : null}
              </View>
              <View style={styles.optionWords}>
                <Text
                  style={[styles.optionText, { color: otherSelected ? theme.ink : theme.muted }]}
                >
                  {chatWords.yourOwnAnswer}
                </Text>
              </View>
            </RipplePressable>
          ) : null}
          {canAnswer && stagedOption !== null && !editing ? (
            <RipplePressable
              radius={12}
              clipStyle={styles.addNote}
              disabled={submitting}
              onPress={() => {
                shouldFocusField.current = true;
                setAddingNote(true);
              }}
              android_ripple={!submitting ? ripple(theme) : undefined}
              accessibilityRole="button"
              accessibilityLabel={chatWords.addAnswerNote}
              accessibilityState={{ disabled: submitting }}
              style={({ pressed }) => [
                styles.quietButton,
                styles.addNote,
                pressFill(theme, pressed),
              ]}
            >
              <Text style={[styles.quietButtonText, { color: theme.accent }]}>
                {chatWords.addAnswerNote}
              </Text>
            </RipplePressable>
          ) : null}
          {editing && (canAnswer || (keepsDraft && open && answers)) ? (
            <View style={styles.otherField}>
              <TextInput
                key={JSON.stringify([key, stagedOption])}
                value={otherSelected ? otherText : (choice?.note ?? "")}
                editable={!submitting}
                onChangeText={editField}
                placeholder={otherSelected ? chatWords.writeYourOwnAnswer : chatWords.answerNote}
                placeholderTextColor={theme.subtle}
                accessibilityLabel={otherSelected ? chatWords.yourOwnAnswer : chatWords.answerNote}
                multiline
                textAlignVertical="top"
                autoFocus={shouldFocusField.current}
                style={[
                  styles.otherInput,
                  {
                    color: theme.ink,
                    backgroundColor: theme.bg,
                    borderColor: otherError ? theme.danger : theme.accent,
                  },
                ]}
              />
              {otherError ? (
                <Text style={[styles.text, { color: theme.danger }]} accessibilityRole="alert">
                  {otherError}
                </Text>
              ) : null}
            </View>
          ) : null}
          {canAnswer ? (
            <View
              ref={actionsRef}
              onLayout={() => {
                if (selectedAnswer && actionsRef.current) reveal?.(actionsRef.current);
              }}
              style={styles.pollActions}
            >
              <RipplePressable
                radius={12}
                disabled={submitting}
                onPress={() => void declinePoll()}
                android_ripple={!submitting ? ripple(theme) : undefined}
                accessibilityRole="button"
                accessibilityLabel={chatWords.decline}
                accessibilityState={{ disabled: submitting }}
                style={({ pressed }) => [styles.quietButton, pressFill(theme, pressed)]}
              >
                <Text style={[styles.quietButtonText, { color: theme.muted }]}>
                  {chatWords.decline}
                </Text>
              </RipplePressable>
              <View style={styles.pollActionsGap} />
              {selection !== null ? (
                <RipplePressable
                  radius={12}
                  disabled={submitting}
                  onPress={cancelSelection}
                  android_ripple={!submitting ? ripple(theme) : undefined}
                  accessibilityRole="button"
                  accessibilityLabel={chatWords.cancel}
                  accessibilityState={{ disabled: submitting }}
                  style={({ pressed }) => [styles.quietButton, pressFill(theme, pressed)]}
                >
                  <Text style={[styles.quietButtonText, { color: theme.muted }]}>
                    {chatWords.cancel}
                  </Text>
                </RipplePressable>
              ) : null}
              <RipplePressable
                radius={TOUCH / 2}
                disabled={submitting || !selectedAnswer}
                onPress={() => void submitAnswer()}
                android_ripple={
                  !submitting && selectedAnswer ? ripple(theme, false, theme.bg) : undefined
                }
                accessibilityRole="button"
                accessibilityLabel={chatWords.sendAnswer}
                accessibilityState={{
                  disabled: submitting || !selectedAnswer,
                  busy: submitting,
                }}
                style={({ pressed }) => [
                  styles.submitButton,
                  { backgroundColor: theme.accent },
                  submitting || !selectedAnswer ? styles.disabled : pressOpacity(pressed, 0.85),
                ]}
              >
                <Text style={[styles.submitButtonText, { color: theme.bg }]}>
                  {chatWords.sendAnswer}
                </Text>
              </RipplePressable>
            </View>
          ) : null}
        </View>
      ) : answers && (open || state.kind === "held") ? (
        <View style={styles.actions}>
          <ActionPill
            label={chatWords.answer}
            disabled={!canAnswer}
            onPress={() => answers.answer(message)}
          />
        </View>
      ) : null}
      {state.kind === "lost" && state.winner ? (
        <View
          style={[styles.winner, { borderLeftColor: theme.line }]}
          accessible
          accessibilityLabel={`${state.winner.name}. ${state.winner.body}`}
        >
          <Text style={[styles.winnerName, { color: theme.ink }]}>{state.winner.name}</Text>
          <Text style={[styles.text, { color: theme.muted }]} numberOfLines={3}>
            {state.winner.body}
          </Text>
        </View>
      ) : null}
      {state.kind === "lost" && state.replySent ? (
        <Text style={[styles.text, { color: theme.muted }]}>{chatWords.answerLost}</Text>
      ) : null}
      {problem ? (
        <Text style={[styles.text, { color: theme.danger }]} accessibilityRole="alert">
          {problem}
        </Text>
      ) : null}
    </View>
  );
}

/** The card's status line. A lost answer whose winner a read doesn't show says only Answered, naming nobody. */
export function statusOf(
  decision: Decision,
  theme: Theme,
): { label: string; symbol: SymbolViewProps["name"]; color: string } {
  const label = decisionWord(decision);
  switch (decision.state.kind) {
    case "open":
    case "held":
      return { label, symbol: "questionmark.circle", color: theme.warning };
    case "answering":
      return { label, symbol: "ellipsis.circle", color: theme.muted };
    case "answered":
      return decision.state.declined
        ? { label, symbol: "minus.circle", color: theme.subtle }
        : { label, symbol: "checkmark.circle", color: theme.success };
    case "lost":
      return { label, symbol: "checkmark.circle", color: theme.success };
  }
}

const styles = StyleSheet.create({
  card: { gap: 8, marginTop: 8 },
  status: { flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start" },
  statusText: { fontSize: 15, fontWeight: "600" },
  options: { gap: 8 },
  option: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: TOUCH,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: 1,
    overflow: "hidden",
  },
  radio: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  radioDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  addNote: { alignSelf: "flex-start" },
  otherField: { gap: 6 },
  otherInput: {
    minHeight: TOUCH,
    maxHeight: 120,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    fontSize: 17,
    lineHeight: 22,
  },
  pollActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 6,
    marginTop: 2,
  },
  pollActionsGap: { flexGrow: 1 },
  // Neither button grows: in a row that wraps, Android's clip has room to spare, which a grown button would fill.
  quietButton: {
    flexGrow: 0,
    minHeight: TOUCH,
    minWidth: TOUCH,
    paddingHorizontal: 10,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  quietButtonText: { fontSize: 16, fontWeight: "500" },
  submitButton: {
    flexGrow: 0,
    minHeight: TOUCH,
    minWidth: TOUCH,
    paddingHorizontal: 16,
    borderRadius: TOUCH / 2,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  submitButtonText: { fontSize: 16, fontWeight: "600" },
  disabled: { opacity: 0.45 },
  pending: { borderStyle: "dashed" },
  optionWords: { flexShrink: 1, gap: 2 },
  optionText: { fontSize: 17, fontWeight: "600" },
  optionDetail: { fontSize: 15, lineHeight: 20 },
  actions: { flexDirection: "row" },
  winner: { gap: 2, paddingLeft: 10, borderLeftWidth: 3 },
  winnerName: { fontSize: 15, fontWeight: "600" },
  text: { fontSize: 17, lineHeight: 22 },
});
