import { chatWords } from "@dohc/interface-words/notices";
import { haptics } from "../haptics";
import { SymbolView, type SymbolViewProps } from "expo-symbols";
import { useContext, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View, type ViewInstance } from "react-native";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";
import { useBackCloses } from "../backCloses";
import { ActionPill } from "../notices/ActionPill";
import { useTheme, type Theme } from "../theme";
import { RipplePressable } from "../RipplePressable";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";
import { decisionWord } from "./decisionAnswers";
import { PollDrafts, type PollSelection } from "./pollDrafts";
import { RevealAboveComposer } from "./revealAboveComposer";
import type { Decision, Message } from "./types";
import type { AnswerActions } from "./useOutbox";
import { symbolFallback } from "../symbolFallback";
import { WIDE_GIVE } from "../SpringPressable";

// Under a message that asks a question or a poll: whether it's answered, a poll's choices in its author's own words,
// an inline custom answer option, and Answer on a question without choices. Selecting a poll choice stages it until
// Send answer is tapped so scrolling taps never send by accident.
export function DecisionCard({
  message,
  decision,
  answers,
  draftKey,
  keepsDraft = false,
}: {
  message: Message;
  decision: Decision;
  answers?: AnswerActions;
  /** Overrides the draft store key, e.g. to scope a Notice's poll draft to its open visit. */
  draftKey?: string;
  /** Leaves the draft in its store when another answer wins, for the screen to show. */
  keepsDraft?: boolean;
}) {
  const theme = useTheme();
  const { state, options, details } = decision;
  const open = state.kind === "open";
  const canAnswer = answers !== undefined && !answers.blocked && open;
  const chosen = "chosen" in state ? state.chosen : null;
  const status = statusOf(decision, theme);
  const problem = answers?.problems.get(message.id);
  const drafts = useContext(PollDrafts);
  const key = draftKey ?? message.id;
  const initialDraft = open ? drafts?.get(key) : undefined;
  const [selection, setSelection] = useState<PollSelection | null>(
    () => initialDraft?.selection ?? null,
  );
  const [otherText, setOtherText] = useState(() => initialDraft?.otherText ?? "");
  const [otherError, setOtherError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const mountedRef = useRef(true);
  const draftKeyRef = useRef(key);
  draftKeyRef.current = key;
  const shouldFocusOther = useRef(false);
  const reveal = useContext(RevealAboveComposer);
  const actionsRef = useRef<ViewInstance>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    shouldFocusOther.current = false;
    setOtherError(null);
    setSubmitting(false);
    if (state.kind !== "open") {
      if (!keepsDraft) drafts?.clear(key);
      setSelection(null);
      setOtherText("");
      return;
    }
    const saved = drafts?.get(key);
    setSelection(saved?.selection ?? null);
    setOtherText(saved?.otherText ?? "");
  }, [drafts, key, state.kind, keepsDraft]);

  const stagedOption = selection?.kind === "option" ? selection.option : null;
  const otherSelected = selection?.kind === "other";
  const hasFreeForm = canAnswer && answers.answerFreeForm !== undefined;
  const hasDecline = canAnswer && answers.decline !== undefined;
  useEffect(() => {
    if (!otherSelected || !reveal) return;
    const subscription = KeyboardEvents.addListener("keyboardDidShow", () => {
      if (actionsRef.current) reveal(actionsRef.current);
    });
    return () => subscription.remove();
  }, [otherSelected, reveal]);

  const updateDraft = (nextSelection: PollSelection | null, nextOtherText: string) => {
    setSelection(nextSelection);
    setOtherText(nextOtherText);
    drafts?.set(key, { selection: nextSelection, otherText: nextOtherText });
  };

  const selectOption = (option: string) => {
    if (submitting) return;
    haptics.tick();
    shouldFocusOther.current = false;
    setOtherError(null);
    const next: PollSelection | null =
      selection?.kind === "option" && selection.option === option
        ? null
        : { kind: "option", option };
    updateDraft(next, otherText);
  };

  const toggleOther = () => {
    if (submitting) return;
    haptics.tick();
    setOtherError(null);
    if (otherSelected && otherText.trim().length === 0) {
      shouldFocusOther.current = false;
      updateDraft(null, otherText);
      void KeyboardController.dismiss();
      return;
    }
    shouldFocusOther.current = true;
    updateDraft({ kind: "other" }, otherText);
  };

  const cancelSelection = () => {
    if (submitting) return;
    shouldFocusOther.current = false;
    setOtherError(null);
    updateDraft(null, "");
    void KeyboardController.dismiss();
  };
  useBackCloses(canAnswer && selection !== null, cancelSelection);

  const submitAnswer = async () => {
    if (!canAnswer || submitting || selection === null) return;
    const currentKey = key;
    if (selection.kind === "option") {
      setSubmitting(true);
      try {
        const sent = await answers.choose(message, selection.option);
        if (!mountedRef.current || draftKeyRef.current !== currentKey) return;
        if (sent !== false) {
          void KeyboardController.dismiss();
          drafts?.clear(currentKey);
          setSelection(null);
        }
      } finally {
        if (mountedRef.current && draftKeyRef.current === currentKey) setSubmitting(false);
      }
      return;
    }
    const trimmed = otherText.trim();
    if (!trimmed) {
      setOtherError(chatWords.writeAnswerFirst);
      return;
    }
    if (!answers.answerFreeForm) return;
    setSubmitting(true);
    try {
      const sent = await answers.answerFreeForm(message, trimmed);
      if (!mountedRef.current || draftKeyRef.current !== currentKey) return;
      if (sent !== false) {
        void KeyboardController.dismiss();
        drafts?.clear(currentKey);
        setSelection(null);
        setOtherText("");
        setOtherError(null);
      }
    } finally {
      if (mountedRef.current && draftKeyRef.current === currentKey) setSubmitting(false);
    }
  };

  const declinePoll = async () => {
    if (!canAnswer || submitting || !answers.decline) return;
    const currentKey = key;
    setSubmitting(true);
    try {
      const sent = await answers.decline(message);
      if (!mountedRef.current || draftKeyRef.current !== currentKey) return;
      if (sent !== false) {
        void KeyboardController.dismiss();
        drafts?.clear(currentKey);
        setSelection(null);
        setOtherText("");
        setOtherError(null);
      }
    } finally {
      if (mountedRef.current && draftKeyRef.current === currentKey) setSubmitting(false);
    }
  };

  return (
    <View style={styles.card}>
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
          {hasFreeForm ? (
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
          {hasFreeForm && otherSelected ? (
            <View style={styles.otherField}>
              <TextInput
                value={otherText}
                editable={!submitting}
                onChangeText={(value) => {
                  updateDraft(selection, value);
                  if (otherError) setOtherError(null);
                }}
                placeholder={chatWords.writeYourOwnAnswer}
                placeholderTextColor={theme.subtle}
                accessibilityLabel={chatWords.yourOwnAnswer}
                multiline
                textAlignVertical="top"
                autoFocus={shouldFocusOther.current}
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
                if (otherSelected && actionsRef.current) reveal?.(actionsRef.current);
              }}
              style={styles.pollActions}
            >
              <View style={styles.pollActionsSide}>
                {hasDecline ? (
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
                ) : null}
              </View>
              <View style={styles.pollActionsSide}>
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
                  disabled={submitting || selection === null}
                  onPress={() => void submitAnswer()}
                  android_ripple={
                    !submitting && selection !== null ? ripple(theme, false, theme.bg) : undefined
                  }
                  accessibilityRole="button"
                  accessibilityLabel={chatWords.sendAnswer}
                  accessibilityState={{
                    disabled: submitting || selection === null,
                    busy: submitting,
                  }}
                  style={({ pressed }) => [
                    styles.submitButton,
                    { backgroundColor: theme.accent },
                    submitting || selection === null
                      ? styles.disabled
                      : pressOpacity(pressed, 0.85),
                  ]}
                >
                  <Text style={[styles.submitButtonText, { color: theme.bg }]}>
                    {chatWords.sendAnswer}
                  </Text>
                </RipplePressable>
              </View>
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
    justifyContent: "space-between",
    gap: 8,
    marginTop: 2,
  },
  pollActionsSide: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  quietButton: {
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
