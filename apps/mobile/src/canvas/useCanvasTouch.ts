import { useCallback, useMemo } from "react";
import {
  usePanGesture,
  usePinchGesture,
  useSimultaneousGestures,
  useTapGesture,
} from "react-native-gesture-handler";
import {
  cancelAnimation,
  useAnimatedReaction,
  useReducedMotion,
  useSharedValue,
  withDecay,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { haptics } from "../haptics";
import { FLING, SETTLE } from "../motion";
import { useLatest } from "../useLatest";
import {
  aligned,
  alignments,
  glideRange,
  magnify,
  resting,
  type Camera,
  type Point,
  type Size,
} from "./arrangement";

const TAP_SLOP = 4;
// Screen points a second. A quick release carries a card a few points past its place and back, never away.
const RELEASE_SPEED = 400;
// A glide slower than this looks still, so a touch on it is a tap.
const SEEN_SPEED = 30;

type Box = Point & Size & { id: string };

/** Where the canvas is looked at from: a canvas point `p` shows at `p * zoom` past `x`, `y`. */
export type CameraValues = {
  x: SharedValue<number>;
  y: SharedValue<number>;
  zoom: SharedValue<number>;
};

/**
 * The card off the canvas, under a finger or settling after one: `id`, or "" for none, shows at `x + gapX`, `y + gapY`
 * whatever its saved place. The gap closes as the card is drawn to an alignment or let go of one. `lift` is 1 while held.
 */
export type Carry = {
  id: SharedValue<string>;
  x: SharedValue<number>;
  y: SharedValue<number>;
  gapX: SharedValue<number>;
  gapY: SharedValue<number>;
  lift: SharedValue<number>;
};

type Listeners = {
  /** A tap, on a card or on none. */
  tapped(id: string | undefined): void;
  /** A finger took the camera. */
  looked(): void;
  /** A finger picked the card up. Each time is its own `turn`, so word of an earlier one never ends a later one. */
  lifted(id: string, turn: number): void;
  /** The card left the finger for `at`. `apply` is false when the drag was given up. */
  dropped(id: string, at: Point, apply: boolean, turn: number): void;
  /** The card came to rest at `at`. */
  settled(id: string, at: Point, turn: number): void;
};

/** Moves the canvas and its cards on the UI thread. React hears only when a card lifts, drops and settles. */
export function useCanvasTouch({
  enabled,
  movable,
  boxes,
  content,
  frame,
  ...listeners
}: {
  enabled: boolean;
  movable: boolean;
  /** The cards from the bottom up. */
  boxes: readonly Box[];
  content: (Point & Size) | undefined;
  frame: Size;
} & Listeners) {
  const reduced = useReducedMotion();
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const zoom = useSharedValue(0);
  const camera = useMemo<CameraValues>(() => ({ x, y, zoom }), [x, y, zoom]);

  const id = useSharedValue("");
  const atX = useSharedValue(0);
  const atY = useSharedValue(0);
  const gapX = useSharedValue(0);
  const gapY = useSharedValue(0);
  const lift = useSharedValue(0);
  const carry = useMemo<Carry>(
    () => ({ id, x: atX, y: atY, gapX, gapY, lift }),
    [id, atX, atY, gapX, gapY, lift],
  );

  const touched = useSharedValue<Point>({ x: 0, y: 0 });
  const carrying = useSharedValue(false);
  const turn = useSharedValue(0);
  // How much of the pan's translation has moved something.
  const seen = useSharedValue<Point>({ x: 0, y: 0 });
  // Two fingers have been down since the first: the touch no longer lifts, taps or throws.
  const pinched = useSharedValue(false);
  // The axes still gliding.
  const gliding = useSharedValue(0);
  // When the canvas last moved, and how fast.
  const moved = useSharedValue({ at: 0, speed: 0 });
  useAnimatedReaction(
    () => ({ x: x.value, y: y.value }),
    (to, from) => {
      if (!from) return;
      const at = Date.now();
      const seconds = Math.max(1, at - moved.value.at) / 1000;
      moved.value = { at, speed: Math.hypot(to.x - from.x, to.y - from.y) / seconds };
    },
  );
  const caught = useSharedValue(false);
  const home = useSharedValue<Point>({ x: 0, y: 0 });
  // Where the finger alone would have the card, before any alignment draws it.
  const raw = useSharedValue<Point>({ x: 0, y: 0 });
  const lineX = useSharedValue<number | null>(null);
  const lineY = useSharedValue<number | null>(null);
  const linesX = useSharedValue<number[]>([]);
  const linesY = useSharedValue<number[]>([]);

  const latest = useLatest(listeners);
  const tapped = (card: string | undefined) => latest.current.tapped(card);
  const looked = () => latest.current.looked();
  const lifted = (card: string, on: number) => {
    haptics.lifted();
    latest.current.lifted(card, on);
  };
  const dropped = (card: string, at: Point, apply: boolean, on: number) =>
    latest.current.dropped(card, at, apply, on);
  const settled = (card: string, at: Point, on: number) => latest.current.settled(card, at, on);
  const tick = () => haptics.tick();

  const stop = () => {
    "worklet";
    cancelAnimation(x);
    cancelAnimation(y);
    gliding.value = 0;
  };
  const look = (to: Camera) => {
    "worklet";
    stop();
    x.value = to.x;
    y.value = to.y;
    zoom.value = to.zoom;
  };
  const zoomBy = (by: number, focus: Point) => {
    "worklet";
    if (!zoom.value) return;
    look(magnify({ x: x.value, y: y.value, zoom: zoom.value }, by, focus));
  };
  const centerOn = (box: Point & Size) => {
    "worklet";
    look({
      zoom: zoom.value,
      x: frame.width / 2 - (box.x + box.width / 2) * zoom.value,
      y: frame.height / 2 - (box.y + box.height / 2) * zoom.value,
    });
  };
  const shown = (box: Box): Point => {
    "worklet";
    return id.value === box.id
      ? { x: atX.value + gapX.value, y: atY.value + gapY.value }
      : { x: box.x, y: box.y };
  };
  const cardAt = (point: Point) => {
    "worklet";
    const px = (point.x - x.value) / zoom.value;
    const py = (point.y - y.value) / zoom.value;
    for (let i = boxes.length - 1; i >= 0; i--) {
      const box = boxes[i]!;
      const at = shown(box);
      if (px >= at.x && py >= at.y && px <= at.x + box.width && py <= at.y + box.height) return box;
    }
    return undefined;
  };

  // Moves the carried card along one axis to where the finger has it, or to the line it is drawn to there. True when it
  // has just met that line.
  const follow = (
    at: SharedValue<number>,
    gap: SharedValue<number>,
    line: SharedValue<number | null>,
    finger: number,
    lines: readonly number[],
  ) => {
    "worklet";
    const next = aligned(finger, lines, zoom.value, line.value);
    const to = next ?? finger;
    const changed = next !== line.value;
    if (changed) {
      gap.value = at.value + gap.value - to;
      gap.value = withSpring(0, SETTLE);
    }
    at.value = to;
    line.value = next;
    return changed && next !== null;
  };
  const pickUp = (box: Box) => {
    "worklet";
    const at = shown(box);
    // Caught on its way down, it still belongs where it was going.
    if (id.value !== box.id) home.value = { x: box.x, y: box.y };
    id.value = box.id;
    turn.value += 1;
    atX.value = at.x;
    atY.value = at.y;
    gapX.value = 0;
    gapY.value = 0;
    raw.value = at;
    // Only what is on the screen draws the card, so it never stops at a line nobody can see.
    const left = -x.value / zoom.value;
    const top = -y.value / zoom.value;
    const right = left + frame.width / zoom.value;
    const bottom = top + frame.height / zoom.value;
    const others = boxes.filter(
      (o) =>
        o.id !== box.id &&
        o.x < right &&
        o.x + o.width > left &&
        o.y < bottom &&
        o.y + o.height > top,
    );
    linesX.value = alignments(
      box.width,
      others.map((o) => ({ start: o.x, size: o.width })),
    );
    linesY.value = alignments(
      box.height,
      others.map((o) => ({ start: o.y, size: o.height })),
    );
    // A card already on a line holds it, without a tick.
    lineX.value = linesX.value.includes(at.x) ? at.x : null;
    lineY.value = linesY.value.includes(at.y) ? at.y : null;
    lift.value = withSpring(1, SETTLE);
    carrying.value = true;
    scheduleOnRN(lifted, box.id, turn.value);
  };
  const land = (to: Point, velocity: Point) => {
    "worklet";
    const card = id.value;
    const on = turn.value;
    home.value = to;
    const done = (finished?: boolean) => {
      "worklet";
      if (finished && atX.value === to.x && atY.value === to.y && lift.value === 0)
        scheduleOnRN(settled, card, to, on);
    };
    const settle = (at: SharedValue<number>, end: number, finger: number) => {
      "worklet";
      const speed = Math.max(-RELEASE_SPEED, Math.min(RELEASE_SPEED, finger)) / zoom.value;
      // A spring drops a speed that does not head for its end, and rounding can put the end behind the card. Start a
      // hair short of it then. Further off, the card is still closing a gap and springs from where it shows.
      const off = end - at.value;
      if (Math.abs(off) <= 0.5 && off * speed <= 0 && speed)
        at.value = end - Math.sign(speed) * 0.01;
      at.value = withSpring(end, { ...FLING, velocity: speed }, done);
    };
    atX.value += gapX.value;
    atY.value += gapY.value;
    gapX.value = 0;
    gapY.value = 0;
    settle(atX, to.x, velocity.x);
    settle(atY, to.y, velocity.y);
    lift.value = withSpring(0, SETTLE, done);
  };
  const drop = (to: Point, velocity: Point, apply: boolean) => {
    "worklet";
    carrying.value = false;
    scheduleOnRN(dropped, id.value, to, apply, turn.value);
    land(to, velocity);
  };
  const giveUp = () => {
    "worklet";
    drop(home.value, { x: 0, y: 0 }, false);
  };
  // Moves the card or the canvas by what the finger has travelled since the last event. Android moves it once more as
  // the finger lifts.
  const travel = (event: { translationX: number; translationY: number }) => {
    "worklet";
    const dx = event.translationX - seen.value.x;
    const dy = event.translationY - seen.value.y;
    seen.value = { x: event.translationX, y: event.translationY };
    if (!carrying.value) {
      x.value += dx;
      y.value += dy;
      return;
    }
    const finger = { x: raw.value.x + dx / zoom.value, y: raw.value.y + dy / zoom.value };
    raw.value = finger;
    const metX = follow(atX, gapX, lineX, finger.x, linesX.value);
    const metY = follow(atY, gapY, lineY, finger.y, linesY.value);
    if (metX || metY) scheduleOnRN(tick);
  };
  const glide = (velocityX: number, velocityY: number) => {
    "worklet";
    const area = content ?? { x: 0, y: 0, width: 0, height: 0 };
    const across = { start: area.x, size: area.width };
    const down = { start: area.y, size: area.height };
    const rangeX = glideRange(x.value, frame.width, across, zoom.value);
    const rangeY = glideRange(y.value, frame.height, down, zoom.value);
    const done = () => {
      "worklet";
      gliding.value -= 1;
    };
    gliding.value = 2;
    x.value = withDecay({ velocity: velocityX, clamp: rangeX }, done);
    y.value = withDecay({ velocity: velocityY, clamp: rangeY }, done);
  };

  const pan = usePanGesture({
    enabled,
    minDistance: TAP_SLOP,
    averageTouches: true,
    onBegin: (event) => {
      caught.value = gliding.value > 0 && moved.value.speed > SEEN_SPEED;
      stop();
      pinched.value = event.numberOfPointers > 1;
      touched.value = { x: event.x, y: event.y };
    },
    onTouchesDown: (event) => {
      if (event.numberOfTouches < 2) return;
      pinched.value = true;
      if (carrying.value) giveUp();
    },
    onActivate: (event) => {
      // The pan starts counting only now. One finger has moved since it touched down.
      seen.value = pinched.value
        ? { x: event.translationX, y: event.translationY }
        : {
            x: event.translationX - (event.x - touched.value.x),
            y: event.translationY - (event.y - touched.value.y),
          };
      const box = movable && !pinched.value ? cardAt(touched.value) : undefined;
      if (box) pickUp(box);
      travel(event);
      scheduleOnRN(looked);
    },
    onUpdate: travel,
    onDeactivate: (event) => {
      if (!event.canceled) travel(event);
      if (carrying.value) {
        if (event.canceled) giveUp();
        else
          drop(
            { x: resting(atX.value), y: resting(atY.value) },
            // A line keeps hold of the card.
            {
              x: lineX.value === null ? event.velocityX : 0,
              y: lineY.value === null ? event.velocityY : 0,
            },
            true,
          );
      } else if (!event.canceled && !pinched.value && !reduced)
        glide(event.velocityX, event.velocityY);
    },
  });
  const pinch = usePinchGesture({
    enabled,
    onActivate: () => scheduleOnRN(looked),
    onUpdate: (event) => {
      // With one finger left the middle jumps to it. A trackpad reports none.
      if (event.numberOfPointers === 1) return;
      zoomBy(event.scaleChange, { x: event.focalX, y: event.focalY });
    },
  });
  const tap = useTapGesture({
    enabled,
    maxDistance: TAP_SLOP,
    // However long the finger rests, lifting it in place selects.
    maxDuration: 60_000,
    onActivate: (event) => {
      if (!caught.value && !pinched.value) scheduleOnRN(tapped, cardAt(event)?.id);
    },
  });

  return {
    camera,
    carry,
    gesture: useSimultaneousGestures(pan, pinch, tap),
    stop: () => scheduleOnUI(stop),
    look: (to: Camera) => scheduleOnUI(look, to),
    zoomBy: (by: number) => scheduleOnUI(zoomBy, by, { x: frame.width / 2, y: frame.height / 2 }),
    centerOn: (box: Point & Size) => scheduleOnUI(centerOn, box),
    /** Where the camera is now. Waits for the UI thread, so not while drawing a frame. */
    where: (): Camera => ({ x: x.value, y: y.value, zoom: zoom.value }),
    /** Sends the card dropped on `on` to `to` instead. */
    putBack: (on: number, to: Point) =>
      scheduleOnUI(() => {
        "worklet";
        if (turn.value === on && !carrying.value) land(to, { x: 0, y: 0 });
      }),
    /** Shows the card carried on `on` at its own place again. */
    release: useCallback(
      (on: number) =>
        scheduleOnUI(() => {
          "worklet";
          if (turn.value === on && !carrying.value) id.value = "";
        }),
      [turn, carrying, id],
    ),
  };
}
