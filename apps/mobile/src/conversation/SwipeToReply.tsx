import { SymbolView } from "expo-symbols";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { Platform, StyleSheet, View } from "react-native";
import {
  GestureDetector,
  GestureStateManager,
  useManualGesture,
  usePanGesture,
  type PanGesture,
  type PanGestureConfig,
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
import { useLatest } from "../useLatest";

/** How far left the finger goes before the row follows. A long press allows less drift, so it's never both. */
const SWIPES_AT = 14;
/** A finger that hasn't gone that far by now is holding a control or selecting words. Android selects at 400 ms. */
const HOLD_MS = 350;
/** Android selects words with a drag from a second tap, by these times and this distance (its EditorTouchState). */
const SELECTS_ON_SECOND_TAP = Platform.OS === "android";
const TAP_MS = 300;
const TAP_AREA = 100;
/** How much of the finger's travel the row follows once the swipe is armed. */
const PAST_ARMED = 0.25;

type Touch = { readonly x: number; readonly y: number; readonly at: number };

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
  // Where and when the finger came down, or null once it swipes.
  const down = useSharedValue<Touch | null>(null);
  // Where the last tap came down and when it lifted, until the next touch.
  const tapped = useSharedValue<Touch | null>(null);
  // The finger has moved the row. A drag that `KeepsDrags` held back begins and ends as it lifts, moving nothing.
  const moved = useSharedValue(false);
  // Most rows are never swiped, so the mark mounts with a row's first swipe.
  const [swiped, setSwiped] = useState(false);
  const latest = useLatest(onReply);
  // The same while the row draws again, so its native handler isn't set up again.
  const config = useMemo<PanGestureConfig>(() => {
    const reply = () => latest.current();
    return {
      enabled,
      maxPointers: 1,
      activeOffsetX: -SWIPES_AT,
      failOffsetX: 8,
      failOffsetY: [-10, 10],
      onTouchesDown: (event) => {
        "worklet";
        const touch = event.changedTouches[0];
        if (event.numberOfTouches > 1 || !touch) return;
        const { absoluteX, absoluteY } = touch;
        const now = Date.now();
        const last = tapped.value;
        const second =
          last !== null &&
          now - last.at <= TAP_MS &&
          Math.hypot(absoluteX - last.x, absoluteY - last.y) <= TAP_AREA;
        tapped.value = null;
        // A second tap counts as held from the start.
        down.value = { x: absoluteX, y: absoluteY, at: second ? 0 : now };
      },
      onTouchesMove: (event) => {
        "worklet";
        if (down.value && Date.now() - down.value.at > HOLD_MS)
          GestureStateManager.fail(event.handlerTag);
      },
      onTouchesUp: () => {
        "worklet";
        const now = Date.now();
        if (SELECTS_ON_SECOND_TAP && down.value && now - down.value.at <= TAP_MS)
          tapped.value = { ...down.value, at: now };
      },
      onActivate: () => {
        "worklet";
        down.value = null;
        moved.value = false;
      },
      onUpdate: (event) => {
        "worklet";
        if (!moved.value) {
          moved.value = true;
          cancelAnimation(x);
          from.value = x.value - event.translationX;
          scheduleOnRN(setSwiped, true);
        }
        x.value = pulled(from.value + event.translationX);
        const next = swipeArmed(armed.value, x.value);
        if (next !== 0 && next !== armed.value) scheduleOnRN(tick);
        armed.value = next;
      },
      onDeactivate: (event) => {
        "worklet";
        if (!moved.value) return;
        moved.value = false;
        // Where the finger lifted: Android reports a last move only here, which can be what arms it.
        const end = pulled(from.value + event.translationX);
        if (!event.canceled && end <= -SWIPE_ARMS_AT) {
          if (armed.value === 0) scheduleOnRN(tick);
          scheduleOnRN(reply);
        }
        armed.value = 0;
        x.value = withSpring(0, { ...FLING, velocity: event.velocityX });
      },
    };
  }, [enabled, latest, x, from, armed, down, tapped, moved]);
  const pan = usePanGesture(config);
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
