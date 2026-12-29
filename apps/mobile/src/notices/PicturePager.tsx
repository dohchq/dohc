import { useLayoutEffect } from "react";
import { StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { ZoomableImage } from "../files/ZoomableImage";
import { SETTLE } from "../motion";
import { useMounted } from "../useMounted";

type Page = { uri: string; title: string; onError(): void };

/** Both pictures stay fitted to the same window. Position is in pages, even through a rotation. */
export function PicturePager({
  pages,
  index,
  onChange,
}: {
  pages: readonly [Page, Page];
  index: number;
  onChange(index: number): void;
}) {
  const reduced = useReducedMotion();
  const mounted = useMounted();
  const width = useSharedValue(0);
  const position = useSharedValue(index);
  const start = useSharedValue(index);
  const show = (next: number) => {
    if (mounted.current) onChange(next);
  };
  useLayoutEffect(() => {
    position.value = reduced ? index : withSpring(index, SETTLE);
  }, [index, position, reduced]);

  const pan = usePanGesture({
    maxPointers: 1,
    activeOffsetX: [-14, 14],
    failOffsetY: [-10, 10],
    onActivate: (event) => {
      cancelAnimation(position);
      start.value = position.value * width.value + event.translationX;
    },
    onUpdate: (event) => {
      if (reduced || !width.value) return;
      position.value = Math.max(0, Math.min(1, (start.value - event.translationX) / width.value));
    },
    onDeactivate: (event) => {
      // Project a short flick in its direction. An outward drag at either end stays put.
      const direction = index === 0 ? -1 : 1;
      const distance = direction * event.translationX;
      const projected = distance + direction * event.velocityX * 0.08;
      const turn =
        !event.canceled && width.value > 0 && distance > 0 && projected > width.value * 0.28;
      const next = turn ? 1 - index : index;
      if (!reduced) position.value = withSpring(next, SETTLE);
      if (turn) scheduleOnRN(show, next);
    },
  });
  const track = useAnimatedStyle(() => ({
    // A percentage also puts the second picture in place before the first layout event.
    transform: [{ translateX: `${-position.value * 50}%` }],
  }));
  return (
    <GestureDetector gesture={pan}>
      <View
        style={styles.window}
        onLayout={({ nativeEvent }) => {
          width.value = nativeEvent.layout.width;
        }}
      >
        <Animated.View style={[styles.track, track]}>
          {pages.map((page, i) => (
            <View
              key={i}
              style={styles.page}
              aria-hidden={i !== index}
              pointerEvents={i === index ? "auto" : "none"}
            >
              <ZoomableImage {...page} paging={pan} />
            </View>
          ))}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  window: { flex: 1, overflow: "hidden" },
  track: { flex: 1, width: "200%", flexDirection: "row" },
  page: { flex: 1 },
});
