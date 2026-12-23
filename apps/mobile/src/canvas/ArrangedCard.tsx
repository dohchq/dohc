import { memo } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion } from "react-native-reanimated";
import type { LucideIcon } from "../icons";
import { useTheme } from "../theme";
import type { DraftCard } from "./arrangement";
import type { CameraValues, Carry } from "./useCanvasTouch";

const LIFTED_BY = 0.04;

/** A card on the canvas being arranged, placed by the camera and the finger without React. */
export const ArrangedCard = memo(function ArrangedCard({
  id,
  bounds: b,
  name,
  Icon,
  ink,
  fill,
  active,
  camera: { zoom },
  carry,
}: {
  id: string;
  bounds: DraftCard["bounds"];
  name: string;
  Icon: LucideIcon | null;
  ink: string;
  fill: string;
  active: boolean;
  camera: CameraValues;
  carry: Carry;
}) {
  const theme = useTheme();
  const reduced = useReducedMotion();
  const place = useAnimatedStyle(() => {
    const carried = carry.id.value === id;
    const x = carried ? carry.x.value + carry.gapX.value : b.x;
    const y = carried ? carry.y.value + carry.gapY.value : b.y;
    return {
      transform: [
        { translateX: x * zoom.value },
        { translateY: y * zoom.value },
        { scale: carried && !reduced ? 1 + LIFTED_BY * carry.lift.value : 1 },
      ],
    };
  });
  const size = useAnimatedStyle(() => ({
    width: b.width * zoom.value,
    height: b.height * zoom.value,
  }));
  const shade = useAnimatedStyle(() => ({
    opacity: carry.id.value === id ? carry.lift.value : 0,
  }));
  const icon = useAnimatedStyle(() => {
    const height = b.height * zoom.value;
    const side = Math.min(24, height / 3);
    return {
      width: side,
      height: side,
      display: b.width * zoom.value >= 26 && height >= 26 ? "flex" : "none",
    };
  });
  const title = useAnimatedStyle(() => ({
    display: b.width * zoom.value >= 52 && b.height * zoom.value >= 48 ? "flex" : "none",
  }));
  return (
    <Animated.View style={[styles.place, size, place]}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.shade, shade]} />
      <View
        style={[
          styles.card,
          {
            borderColor: active ? theme.ink : theme.outline,
            borderWidth: active ? 2 : StyleSheet.hairlineWidth,
            backgroundColor: fill,
          },
        ]}
      >
        {Icon ? (
          <Animated.View style={icon}>
            <Icon size="100%" color={ink} />
          </Animated.View>
        ) : null}
        <Animated.View style={title}>
          <Text numberOfLines={2} style={[styles.title, { color: theme.ink }]}>
            {name}
          </Text>
        </Animated.View>
      </View>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  place: { position: "absolute", left: 0, top: 0 },
  shade: { borderRadius: 14, boxShadow: "0 10px 24px rgba(0, 0, 0, 0.3)" },
  card: {
    flex: 1,
    borderRadius: 14,
    justifyContent: "center",
    alignItems: "center",
    overflow: "hidden",
    gap: 6,
  },
  title: { textAlign: "center", fontWeight: "600", fontSize: 14, paddingHorizontal: 4 },
});
