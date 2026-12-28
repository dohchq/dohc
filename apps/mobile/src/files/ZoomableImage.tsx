import { useEffect } from "react";
import { Image, StyleSheet, View } from "react-native";
import {
  GestureDetector,
  type PanGesture,
  usePanGesture,
  usePinchGesture,
  useSimultaneousGestures,
  useTapGesture,
} from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withDecay,
  withTiming,
} from "react-native-reanimated";

const MAX_SCALE = 4;
const DOUBLE_TAP_SCALE = 2.5;

// How far the picture may move from centre along one side: until its edge meets the frame's, and not at all while it
// fits. `fit` is the side's length as drawn at 1x, inside the frame's `frame`.
function reach(scale: number, fit: number, frame: number): number {
  "worklet";
  return Math.max(0, (scale * fit - frame) / 2);
}

function clamp(value: number, limit: number): number {
  "worklet";
  return Math.min(limit, Math.max(-limit, value));
}

/**
 * A picture that pinches to 4x, pans while zoomed, and toggles 2.5x on a double tap, the same on iOS and Android.
 * At 1x there is no pan, so a sideways swipe still goes back. Reanimated skips the animations under Reduce Motion.
 */
export function ZoomableImage({
  uri,
  title,
  onError,
  paging,
}: {
  uri: string;
  title: string;
  onError(): void;
  /** While zoomed, moving the picture takes priority over changing pictures. */
  paging?: PanGesture;
}) {
  const frame = useSharedValue({ width: 0, height: 0 });
  // The picture's width over its height, once it loads; 0 treats it as filling the frame.
  const ratio = useSharedValue(0);
  const scale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const zoomed = useSharedValue(false);

  useEffect(() => {
    cancelAnimation(scale);
    cancelAnimation(x);
    cancelAnimation(y);
    scale.value = 1;
    x.value = 0;
    y.value = 0;
    ratio.value = 0;
    zoomed.value = false;
  }, [uri, scale, x, y, ratio, zoomed]);

  const fitted = () => {
    "worklet";
    const { width, height } = frame.value;
    const r = ratio.value;
    return r > 0
      ? { width: Math.min(width, height * r), height: Math.min(height, width / r) }
      : { width, height };
  };
  // Scales by `by` about a point given from the frame's top left, keeping that point under the fingers.
  const zoomAbout = (by: number, focalX: number, focalY: number, animate: boolean) => {
    "worklet";
    const next = Math.min(MAX_SCALE, Math.max(1, scale.value * by));
    const k = next / scale.value;
    const fx = focalX - frame.value.width / 2;
    const fy = focalY - frame.value.height / 2;
    const fit = fitted();
    const toX = clamp(fx - k * (fx - x.value), reach(next, fit.width, frame.value.width));
    const toY = clamp(fy - k * (fy - y.value), reach(next, fit.height, frame.value.height));
    cancelAnimation(scale);
    cancelAnimation(x);
    cancelAnimation(y);
    scale.value = animate ? withTiming(next) : next;
    x.value = animate ? withTiming(toX) : toX;
    y.value = animate ? withTiming(toY) : toY;
    zoomed.value = next > 1.01;
  };

  const pinch = usePinchGesture({
    onUpdate: (event) => zoomAbout(event.scaleChange, event.focalX, event.focalY, false),
    onDeactivate: () => {
      if (!zoomed.value)
        zoomAbout(1 / scale.value, frame.value.width / 2, frame.value.height / 2, true);
    },
  });
  const pan = usePanGesture({
    enabled: zoomed,
    block: paging,
    averageTouches: true,
    onUpdate: (event) => {
      const fit = fitted();
      x.value = clamp(x.value + event.changeX, reach(scale.value, fit.width, frame.value.width));
      y.value = clamp(y.value + event.changeY, reach(scale.value, fit.height, frame.value.height));
    },
    onDeactivate: (event) => {
      if (!zoomed.value || event.canceled) return;
      const fit = fitted();
      const limitX = reach(scale.value, fit.width, frame.value.width);
      const limitY = reach(scale.value, fit.height, frame.value.height);
      x.value = withDecay({ velocity: event.velocityX, clamp: [-limitX, limitX] });
      y.value = withDecay({ velocity: event.velocityY, clamp: [-limitY, limitY] });
    },
  });
  const doubleTap = useTapGesture({
    numberOfTaps: 2,
    onActivate: (event) => {
      const by = zoomed.value ? 1 / scale.value : DOUBLE_TAP_SCALE / scale.value;
      zoomAbout(by, event.x, event.y, true);
    },
  });
  const gesture = useSimultaneousGestures(pinch, pan, doubleTap);

  const picture = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }],
  }));

  return (
    <GestureDetector gesture={gesture}>
      <View
        style={styles.frame}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          frame.value = { width, height };
          const r = ratio.value;
          const fitW = r > 0 ? Math.min(width, height * r) : width;
          const fitH = r > 0 ? Math.min(height, width / r) : height;
          x.value = clamp(x.value, reach(scale.value, fitW, width));
          y.value = clamp(y.value, reach(scale.value, fitH, height));
        }}
      >
        <Animated.View style={[styles.fill, picture]}>
          <Image
            source={{ uri }}
            resizeMethod={uri.startsWith("data:") ? "resize" : "auto"}
            style={styles.fill}
            resizeMode="contain"
            onLoad={(event) => {
              const { width, height } = event.nativeEvent.source;
              ratio.value = width > 0 && height > 0 ? width / height : 0;
            }}
            onError={onError}
            accessibilityRole="image"
            accessibilityLabel={title}
          />
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1, overflow: "hidden" },
  fill: { flex: 1, width: "100%" },
});
