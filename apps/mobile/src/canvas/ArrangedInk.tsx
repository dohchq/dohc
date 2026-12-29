import { inkPathData, inkScene, type Mark } from "@dohc/excalidraw-scene/canvas";
import { memo, useMemo, useState, type ComponentType, type ReactNode } from "react";
import Animated, { useAnimatedProps, useAnimatedReaction } from "react-native-reanimated";
import { G, Path, Text as Label, type GProps } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { useTheme } from "../theme";
import { putAt, type Cards, type Point } from "./arrangement";
import type { CameraValues, Carry } from "./useCanvasTouch";

type Elements = Parameters<typeof inkScene>[0];

// The strokes the phone's pen and the desktop's draw with first. They follow the theme.
const DEFAULT_STROKES = new Set(["#203b39", "#1e1e1e"]);

// The group's native transform, which its own props leave out.
const CameraG = Animated.createAnimatedComponent(
  G as ComponentType<GProps & { matrix?: number[] }>,
);

/** Ink under the canvas's camera. The drawing surface stays the size of the screen, so no edge of it ever shows. */
export function UnderCamera({ camera, children }: { camera: CameraValues; children: ReactNode }) {
  const view = useAnimatedProps(() => ({
    matrix: [camera.zoom.value, 0, 0, camera.zoom.value, camera.x.value, camera.y.value],
  }));
  return <CameraG animatedProps={view}>{children}</CameraG>;
}

/** One mark, drawn again only when `inkScene` answers with a new one for it, so moving a card leaves the rest alone. */
const InkMark = memo(function InkMark({ mark: m, ink }: { mark: Mark; ink: string }) {
  const { x, y, width, height } = m.localBox;
  const color =
    m.strokeColor && /^#[a-f0-9]{6}$/i.test(m.strokeColor) && !DEFAULT_STROKES.has(m.strokeColor)
      ? m.strokeColor
      : ink;
  return (
    <G
      rotation={((m.angle ?? 0) * 180) / Math.PI}
      originX={x + width / 2}
      originY={y + height / 2}
      opacity={m.proposal ? 0.65 : 1}
    >
      {m.type === "text" ? (
        m.text?.split("\n").map((line, i) => (
          <Label key={i} x={x} y={y + 20 + i * 25} fill={color} fontSize={20}>
            {line}
          </Label>
        ))
      ) : (
        <Path
          d={inkPathData(m.type, m.localBox, m.points)}
          stroke={color}
          strokeWidth={3}
          strokeDasharray={m.proposal || m.detached ? [6, 6] : undefined}
          fill="none"
        />
      )}
    </G>
  );
});

export const InkMarks = memo(function InkMarks({ marks }: { marks: readonly Mark[] }) {
  const { ink } = useTheme();
  return marks.map((m) => <InkMark key={m.id} mark={m} ink={ink} />);
});

/**
 * The ink bound to a carried card, laid out again each time the card moves. Only this ink draws in React during a drag;
 * the shared scene rules bend its arrows, so they run where those rules do.
 */
export function CarriedInk({
  id,
  elements,
  cards,
  folder,
  carry,
}: {
  id: string;
  elements: Elements;
  cards: Cards;
  folder: string;
  carry: Carry;
}) {
  const [at, follow] = useState<Point | null>(null);
  useAnimatedReaction(
    () =>
      carry.id.value === id
        ? { x: carry.x.value + carry.gapX.value, y: carry.y.value + carry.gapY.value }
        : null,
    (next, last) => {
      if (next && (next.x !== last?.x || next.y !== last.y)) scheduleOnRN(follow, next);
    },
  );
  const marks = useMemo(
    () => inkScene(elements, at ? putAt(cards, id, at) : cards, folder),
    [elements, cards, id, at, folder],
  );
  return <InkMarks marks={marks} />;
}
