import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { haptics } from "../haptics";
import { FLING, SETTLE } from "../motion";
import { useTheme } from "../theme";
import { SWIPE_ARMS_AT, swipeArmed } from "./swipeBeat";

/** The room a swipe's icon sits in, and as far as a swipe right goes. */
const ACTION_WIDTH = 88;
/** How far ahead a release's speed counts, in seconds, so a short flick does what a long drag does. */
const TOSS = 0.05;
/** A row whose dismissal hasn't taken it from the list by now comes back, so it never leaves a blank slot. */
const COMES_BACK_MS = 350;
// Past its place the other side's action would show, so the row stops there.
const RELEASE = { ...FLING, overshootClamping: true };

const tick = () => haptics.tick();

export interface SwipeRowMethods {
  /** Dismisses the row as a swipe left does, for its × and its VoiceOver action. */
  dismiss(): void;
}

/**
 * A row that follows the finger sideways. Let go past the threshold to the left, it asks for its dismissal at once and
 * leaves at the finger's speed; to the right, it does `onRight` and springs back. A row with no `onRight` leaves that
 * direction to iOS's Back. It can be caught again on its way back to rest.
 */
export function SwipeRow({
  ref,
  onDismiss,
  onGone,
  onRight,
  returning,
  heldOpen,
  enabled = true,
  leftIcon,
  rightIcon,
  children,
}: {
  ref?: Ref<SwipeRowMethods>;
  /** Called at release. `travels` is false under Reduce Motion, when the row doesn't fly off. */
  onDismiss(height: number, travels: boolean): void;
  /** The row is off the screen, or unmounted. */
  onGone(): void;
  onRight?: () => void;
  /** The row was brought back, so it comes in from the side it left by. */
  returning: boolean;
  /** Design review only: shows the swipe left's action. */
  heldOpen: boolean;
  /** Off, the row takes no swipe, as while text in it is being edited. Its `dismiss` still works. */
  enabled?: boolean;
  /** Under the row's left edge, for the swipe right. */
  leftIcon: ReactNode;
  rightIcon: ReactNode;
  children: ReactNode;
}) {
  const theme = useTheme();
  const reduced = useReducedMotion();
  const window = useWindowDimensions();
  const [comesIn] = useState(returning && !reduced);
  const x = useSharedValue(comesIn ? -window.width : 0);
  const width = useSharedValue(window.width);
  const height = useRef(0);
  const grabbedAt = useSharedValue(0);
  const armed = useSharedValue<-1 | 0 | 1>(0);
  // Dismissed, so no finger moves it until it comes back.
  const leaving = useSharedValue(false);
  const comeBack = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(false);
  const gone = useRef(onGone);
  gone.current = onGone;

  useEffect(() => {
    if (comesIn) x.value = withSpring(0, SETTLE);
  }, [comesIn, x]);
  useEffect(() => {
    if (!heldOpen) return;
    const timer = setTimeout(() => {
      x.value = withSpring(-ACTION_WIDTH, SETTLE);
    }, 900);
    return () => clearTimeout(timer);
  }, [heldOpen, x]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (comeBack.current !== null) clearTimeout(comeBack.current);
      gone.current();
    };
  }, []);

  const left = () => gone.current();
  const fly = (velocity: number) => {
    "worklet";
    leaving.value = true;
    if (reduced) return;
    x.value = withSpring(-width.value, { ...RELEASE, velocity }, () => scheduleOnRN(left));
  };
  const rest = (velocity: number) => {
    "worklet";
    x.value = reduced ? 0 : withSpring(0, { ...RELEASE, velocity });
  };
  // Always ahead of its flight, which can end at once, so the row is known to be leaving before it's gone.
  const dismiss = () => {
    if (comeBack.current !== null || !mounted.current) return false;
    comeBack.current = setTimeout(() => {
      comeBack.current = null;
      scheduleOnUI(() => {
        "worklet";
        leaving.value = false;
        rest(0);
      });
    }, COMES_BACK_MS);
    onDismiss(height.current, !reduced);
    return true;
  };
  const right = () => onRight?.();
  useImperativeHandle(ref, () => ({
    dismiss() {
      if (dismiss()) scheduleOnUI(fly, 0);
    },
  }));

  const swipesRight = onRight !== undefined;
  const pan = usePanGesture({
    enabled,
    activeOffsetX: swipesRight ? [-10, 10] : -10,
    failOffsetX: swipesRight ? undefined : 10,
    // Android doesn't cancel this once the list is scrolling, so a scroll that drifts sideways would swipe a row.
    failOffsetY: Platform.OS === "android" ? [-10, 10] : undefined,
    onActivate: (event) => {
      if (leaving.value) return;
      cancelAnimation(x);
      grabbedAt.value = x.value - event.translationX;
      armed.value = swipeArmed(0, x.value);
    },
    onUpdate: (event) => {
      if (leaving.value) return;
      const to = grabbedAt.value + event.translationX;
      x.value = Math.min(swipesRight ? ACTION_WIDTH : 0, Math.max(-width.value, to));
      const next = swipeArmed(armed.value, x.value);
      if (next !== 0 && next !== armed.value) scheduleOnRN(tick);
      armed.value = next;
    },
    onDeactivate: (event) => {
      if (leaving.value) return;
      const lands = event.canceled ? 0 : x.value + event.velocityX * TOSS;
      // A flick that sends the row home from one side never does the other's action. One so quick that the row hasn't
      // moved yet still counts.
      const side =
        x.value <= 0 && lands < -SWIPE_ARMS_AT
          ? -1
          : swipesRight && x.value >= 0 && lands > SWIPE_ARMS_AT
            ? 1
            : 0;
      // A flick let go before the threshold is felt as it passes it.
      if (side !== 0 && side !== armed.value) scheduleOnRN(tick);
      if (side === -1) {
        scheduleOnRN(dismiss);
        fly(event.velocityX);
        return;
      }
      rest(event.canceled ? 0 : event.velocityX);
      if (side === 1) scheduleOnRN(right);
    },
  });

  const row = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const underLeft = useAnimatedStyle(() => ({ opacity: x.value > 0 ? 1 : 0 }));
  // Fades as the row leaves, so its slot is already the list's own colour once the gap closes.
  const underRight = useAnimatedStyle(() => ({
    opacity:
      x.value < 0 ? interpolate(x.value, [-width.value, -width.value / 2], [0, 1], "clamp") : 0,
  }));
  const fill = { backgroundColor: theme.panel2 };
  return (
    <GestureDetector gesture={pan}>
      <View
        style={styles.slot}
        onLayout={({ nativeEvent }) => {
          width.value = nativeEvent.layout.width;
          height.current = nativeEvent.layout.height;
        }}
      >
        {swipesRight ? (
          <Animated.View style={[styles.under, fill, underLeft]}>
            <View style={styles.action}>{leftIcon}</View>
          </Animated.View>
        ) : null}
        <Animated.View style={[styles.under, styles.end, fill, underRight]}>
          <View style={styles.action}>{rightIcon}</View>
        </Animated.View>
        <Animated.View style={row}>{children}</Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  slot: { overflow: "hidden" },
  under: { ...StyleSheet.absoluteFill, flexDirection: "row" },
  end: { justifyContent: "flex-end" },
  action: { width: ACTION_WIDTH, alignItems: "center", justifyContent: "center" },
});
