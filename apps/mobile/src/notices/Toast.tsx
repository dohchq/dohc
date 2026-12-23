import { noticesWords } from "@dohc/interface-words/notices";
import { CircleCheck, TriangleAlert } from "../icons";
import { createContext, useContext, useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, {
  FadeIn,
  FadeOut,
  Keyframe,
  ReduceMotion,
  useReducedMotion,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { LANDED } from "../Landed";
import { useLineClamp } from "../textScale";
import { useTheme } from "../theme";
import type { SenderKind } from "./phoneNotice";
import { ActionPill } from "./ActionPill";
import { SenderMark } from "./SenderMark";
import { TitleControls } from "./TitleControls";
import { toastBottomOffset } from "./toastPosition";
import { copyText } from "../copy";
import { demoMode } from "../demo";
import { EASE_SETTLE, ENTER_MS, QUICK_MS } from "../motion";

export interface ToastMessage {
  /** Names what the toast is about, so a later success can take it back. */
  readonly id?: string;
  readonly tone: "success" | "failure";
  readonly title: string;
  /** The title in full, when the one shown is cut to fit. Copy hands this out. */
  readonly fullTitle?: string;
  /** Fewer title lines than the usual 4, for a title written to fit them. */
  readonly titleLines?: number;
  readonly body?: string;
  readonly action?: { readonly label: string; onPress?(): void };
  /** A sent notice's toast carries its row's sender mark; without one, a failure is held on this phone. */
  readonly sender?: SenderKind;
  /** Its action is the only Undo for a change: it stays until closed, on Notices too. */
  readonly holdsUndo?: boolean;
  /** Work that just reached the workspace: it settles in as a new card does, once. */
  readonly landed?: boolean;
  /** A workspace switch clears this message even when it is waiting behind Undo. */
  readonly workspaceId?: string;
  /** A screen revealing work behind this toast can reserve its measured height. */
  readonly onHeight?: (height: number) => void;
}

// Any screen shows a toast through this; the root layout owns the one on screen.
export const ShowToast = createContext<(message: ToastMessage) => void>(() => {});
export const useShowToast = () => useContext(ShowToast);
/** Closes the toast on screen if it's the one with this id. */
export const HideToast = createContext<(id: string) => void>(() => {});
export const useHideToast = () => useContext(HideToast);
/** A focused docked composer reports its height and keyboard lift so toasts sit above it. */
export interface ToastDock {
  readonly height: number;
  readonly openedOffset: number;
}
export const NO_TOAST_DOCK: ToastDock = { height: 0, openedOffset: 0 };
export const ToastDockValue = createContext<ToastDock>(NO_TOAST_DOCK);
export const SetToastDock = createContext<(dock: ToastDock) => () => void>(() => () => {});

// How long a success stays before it fades; failures, and a toast holding the only Undo, stay until closed. Same as
// the desktop.
const FADING_TOAST_MS = 6000;
let lastLanded: string | undefined;

// The desktop's toast on a phone: bottom, full width in 16pt gutters above the active dock.
// Copy and × on the title line, worded actions on a row under the text. Closing it keeps its row in Notices.
export function Toast({ message, onClose }: { message: ToastMessage; onClose(): void }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const dock = useContext(ToastDockValue);
  const keyboardHeight = useKeyboardState((keyboard) => (keyboard.isVisible ? keyboard.height : 0));
  const success = message.tone === "success";
  // A toast's text column is narrower than a row's, so its title gets a fourth line. A tap shows the rest.
  const titleLines = useLineClamp(message.titleLines ?? 4);
  const bodyLines = useLineClamp(3);
  const [open, setOpen] = useState(false);
  const { onHeight } = message;
  useEffect(() => () => onHeight?.(0), [onHeight]);
  const toggle = () => setOpen((value) => !value);
  const fades = success && !message.holdsUndo;
  const reduced = useReducedMotion();
  // Notices or an Undo can take the toast down and bring it back, which is not another landing.
  const [lands] = useState(() => message.landed === true && message.id !== lastLanded);
  useEffect(() => {
    if (lands) lastLanded = message.id;
  }, [lands, message.id]);
  useEffect(() => {
    if (!fades) return;
    const timer = setTimeout(onClose, FADING_TOAST_MS);
    return () => clearTimeout(timer);
  }, [fades, onClose]);
  return (
    <Animated.View
      onLayout={onHeight ? (event) => onHeight(event.nativeEvent.layout.height) : undefined}
      entering={reduced ? FADE_IN : lands ? LANDED : RISE_IN}
      exiting={FADE_OUT}
      style={[
        styles.toast,
        {
          bottom: toastBottomOffset({
            bottomInset: insets.bottom,
            dockHeight: dock.height,
            dockOpenedOffset: dock.openedOffset,
            keyboardHeight,
          }),
          backgroundColor: theme.raised,
          borderColor: theme.raisedLine,
        },
      ]}
      accessibilityRole="alert"
    >
      <View
        pointerEvents="none"
        style={[styles.highlight, { backgroundColor: theme.toastHighlight }]}
      />
      <View style={styles.titleLine}>
        {message.sender ? (
          <SenderMark kind={message.sender} failed={message.tone === "failure"} />
        ) : (
          <View style={styles.mark}>
            {success ? (
              <CircleCheck size={18} color={theme.success} strokeWidth={2} />
            ) : (
              <TriangleAlert size={18} color={theme.danger} strokeWidth={2} />
            )}
          </View>
        )}
        <Text
          style={[styles.title, { color: theme.ink }]}
          numberOfLines={open ? undefined : titleLines}
          onPress={toggle}
          suppressHighlighting
        >
          {message.title}
        </Text>
        <TitleControls
          copyLabel={success ? undefined : noticesWords.copyErrorDetails}
          onCopy={() =>
            copyText([message.fullTitle ?? message.title, message.body].filter(Boolean).join("\n"))
          }
          onDismiss={onClose}
          demoCopied={demoMode === "toast-copied"}
          style={styles.controls}
          dismissLabel={
            success ? noticesWords.dismissWorkspaceNotice : noticesWords.dismissWorkspaceError
          }
        />
      </View>
      {message.body ? (
        <Text
          style={[styles.body, { color: theme.muted }]}
          numberOfLines={open ? undefined : bodyLines}
          onPress={toggle}
          suppressHighlighting
        >
          {message.body}
        </Text>
      ) : null}
      {message.action ? (
        <View style={styles.actions}>
          {/* Close first: an action that shows a new toast (Undo, Try again) must not have it cleared by this close. */}
          <ActionPill
            label={message.action.label}
            onPress={() => {
              const action = message.action;
              onClose();
              action?.onPress?.();
            }}
          />
        </View>
      ) : null}
    </Animated.View>
  );
}

// A 6pt rise as it fades in; under Reduce Motion, the fade alone.
const RISE_IN = new Keyframe({
  0: { opacity: 0, transform: [{ translateY: 6 }] },
  100: { opacity: 1, transform: [{ translateY: 0 }], easing: EASE_SETTLE },
})
  .duration(ENTER_MS)
  .reduceMotion(ReduceMotion.Never);
const FADE_IN = FadeIn.duration(ENTER_MS).reduceMotion(ReduceMotion.Never);
const FADE_OUT = FadeOut.duration(QUICK_MS).reduceMotion(ReduceMotion.Never);

// The mark column is 30pt, as in a Notices row; text lines up after it and the 10pt gap.
const TEXT_INSET = 40;

const styles = StyleSheet.create({
  toast: {
    position: "absolute",
    left: 16,
    right: 16,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 2,
    shadowColor: "#1c1b18",
    shadowOpacity: 0.14,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    // Android draws no shadow* styles; it lifts the toast as a Material snackbar.
    elevation: 6,
  },
  // Dark mode's lit top edge, inside the border and clear of the corners.
  highlight: {
    position: "absolute",
    top: 0,
    left: 16,
    right: 16,
    height: StyleSheet.hairlineWidth,
  },
  titleLine: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  mark: { width: 30, height: 30, alignItems: "center", justifyContent: "center" },
  // As in a row: the title's first line, the mark and the controls share one centre.
  title: { flex: 1, fontSize: 16, fontWeight: "600", lineHeight: 21, marginTop: 4.5 },
  controls: { marginTop: 4 },
  body: { fontSize: 15, lineHeight: 20, marginLeft: TEXT_INSET },
  actions: { flexDirection: "row", gap: 8, marginTop: 6, marginLeft: TEXT_INSET },
});
