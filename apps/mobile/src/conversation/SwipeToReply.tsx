import { SymbolView } from "expo-symbols";
import { createContext, useContext, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import {
  GestureDetector,
  GestureStateManager,
  useManualGesture,
  usePanGesture,
  type PanGesture,
} from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptics } from "../haptics";
import { Reply } from "../icons";
import { FLING } from "../motion";
import { SWIPE_ARMS_AT, swipeArmed } from "../notices/swipeBeat";
import { useTheme } from "../theme";

/** A finger that rests this long before it moves is selecting words or holding a control, so what it does is no swipe. */
const HOLD_MS = 400;
/** How far a resting finger may drift. */
const REST = 4;
/** How much of the finger's travel the row follows once the swipe is armed. */
const PAST_ARMED = 0.25;

const Swipe = createContext<PanGesture | null>(null);

const tick = () => haptics.tick();

/** Where the row is with the finger `distance` from where the row rests: never right of it, and slower once armed. */
function pulled(distance: number) {
  "worklet";
  const past = Math.max(0, -distance - SWIPE_ARMS_AT);
  return Math.min(0, distance + past * (1 - PAST_ARMED));
}

/**
 * A message that a swipe left replies to: it follows the finger, ticks once letting go would reply, and springs back.
 * A swipe right stays iOS's Back. Under Reduce Motion the message stays still and only the mark shows.
 */
export function SwipeToReply({
  enabled,
  onReply,
  children,
}: {
  enabled: boolean;
  onReply(): void;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const x = useSharedValue(0);
  // Where the row would be with the finger back where the swipe began, so one grabbed as it springs back doesn't jump.
  const from = useSharedValue(0);
  const armed = useSharedValue<-1 | 0 | 1>(0);
  // Where and when the finger came down, or null once it has moved, however slowly it swipes from there.
  const resting = useSharedValue<{ x: number; at: number } | null>(null);
  // Most rows are never swiped, so the mark mounts with a row's first swipe.
  const [swiped, setSwiped] = useState(false);
  const pan = usePanGesture({
    enabled,
    maxPointers: 1,
    activeOffsetX: -14,
    failOffsetX: 8,
    failOffsetY: [-10, 10],
    onTouchesDown: (event) => {
      const touch = event.allTouches[0];
      resting.value = touch ? { x: touch.absoluteX, at: Date.now() } : null;
    },
    onTouchesMove: (event) => {
      const down = resting.value;
      const touch = event.allTouches[0];
      if (!down || !touch) return;
      if (Date.now() - down.at > HOLD_MS) GestureStateManager.fail(event.handlerTag);
      else if (Math.abs(touch.absoluteX - down.x) > REST) resting.value = null;
    },
    onActivate: (event) => {
      cancelAnimation(x);
      from.value = x.value - event.translationX;
      scheduleOnRN(setSwiped, true);
    },
    onUpdate: (event) => {
      x.value = pulled(from.value + event.translationX);
      const next = swipeArmed(armed.value, x.value);
      if (next !== 0 && next !== armed.value) scheduleOnRN(tick);
      armed.value = next;
    },
    onDeactivate: (event) => {
      armed.value = 0;
      // A drag that `KeepsDrags` held back can still end here, never having moved the row.
      if (x.value === 0) return;
      if (!event.canceled && x.value <= -SWIPE_ARMS_AT) scheduleOnRN(onReply);
      x.value = withSpring(0, { ...FLING, velocity: event.velocityX });
    },
  });
  // Only its handler's tag is read, which never changes, so what's inside doesn't draw again with the row.
  const [swipe] = useState(pan);
  const row = useAnimatedStyle(() => ({ transform: [{ translateX: reduced ? 0 : x.value }] }));
  return (
    <Swipe.Provider value={swipe}>
      <GestureDetector gesture={pan}>
        <View>
          {swiped ? <ReplyMark x={x} reduced={reduced} /> : null}
          <Animated.View style={row}>{children}</Animated.View>
        </View>
      </GestureDetector>
    </Swipe.Provider>
  );
}

/** Holds back the row's swipe from what's inside, which scrolls sideways or takes text. */
export function KeepsDrags({ children }: { children: ReactNode }) {
  const swipe = useContext(Swipe);
  return swipe ? <Held swipe={swipe}>{children}</Held> : children;
}

function Held({ swipe, children }: { swipe: PanGesture; children: ReactNode }) {
  // It never activates, so the swipe waits for it until the finger lifts. It has to end itself there: until it does, the
  // swipe goes on waiting, and nothing inside takes another touch.
  const hold = useManualGesture({
    block: swipe,
    onTouchesUp: (event) => {
      if (event.numberOfTouches === 0) GestureStateManager.fail(event.handlerTag);
    },
    onTouchesCancel: (event) => GestureStateManager.fail(event.handlerTag),
  });
  return (
    <GestureDetector gesture={hold}>
      <View collapsable={false}>{children}</View>
    </GestureDetector>
  );
}

/** Reply's own mark, filling in at the row's end until the swipe is armed. */
function ReplyMark({ x, reduced }: { x: SharedValue<number>; reduced: boolean }) {
  const theme = useTheme();
  const { panel2, mine } = theme;
  const mark = useAnimatedStyle(() => {
    const shown = Math.min(1, -Math.min(0, x.value) / SWIPE_ARMS_AT);
    return {
      opacity: shown,
      backgroundColor: shown === 1 ? mine : panel2,
      transform: [{ scale: reduced ? 1 : 0.6 + 0.4 * shown }],
    };
  });
  return (
    <View
      // Behind the row as it slides away, and over the words of one that stays still.
      style={[styles.end, reduced && styles.over]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Animated.View style={[styles.mark, mark]}>
        <SymbolView
          name="arrowshape.turn.up.left"
          size={15}
          weight="medium"
          tintColor={theme.accent}
          fallback={<Reply size={16} color={theme.accent} strokeWidth={2} />}
        />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  end: { position: "absolute", top: 0, bottom: 0, right: 16, justifyContent: "center" },
  over: { zIndex: 1 },
  mark: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
});
