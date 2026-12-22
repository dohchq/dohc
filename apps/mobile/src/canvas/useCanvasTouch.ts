import { useMemo } from "react";
import {
  usePanGesture,
  usePinchGesture,
  useSimultaneousGestures,
  useTapGesture,
} from "react-native-gesture-handler";
import {
  cancelAnimation,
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
  lifted(id: string): void;
  /** The card left the finger for `at`. `apply` is false when the drag was given up and it goes back. */
  dropped(id: string, at: Point, apply: boolean): void;
  /** The card came to rest. */
  settled(id: string): void;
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
  // Two fingers have been down since the first: the touch no longer lifts, taps or throws.
  const pinched = useSharedValue(false);
  const gliding = useSharedValue(false);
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
  const lifted = (card: string) => {
    haptics.lifted();
    latest.current.lifted(card);
  };
  const dropped = (card: string, at: Point, apply: boolean) =>
    latest.current.dropped(card, at, apply);
  const settled = (card: string) => latest.current.settled(card);
  const tick = () => haptics.tick();

  const stop = () => {
    "worklet";
    cancelAnimation(x);
    cancelAnimation(y);
    gliding.value = false;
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
  const pickUp = (box: Box, already: Point) => {
    "worklet";
    const at = shown(box);
    // Caught on its way down, it still belongs where it was going.
    if (id.value !== box.id) home.value = { x: box.x, y: box.y };
    id.value = box.id;
    atX.value = at.x;
    atY.value = at.y;
    gapX.value = 0;
    gapY.value = 0;
    const finger = { x: at.x + already.x / zoom.value, y: at.y + already.y / zoom.value };
    raw.value = finger;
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
    // A card that starts on a line is on it already, without a tick.
    lineX.value = null;
    lineY.value = null;
    follow(atX, gapX, lineX, at.x, linesX.value);
    follow(atY, gapY, lineY, at.y, linesY.value);
    const metX = follow(atX, gapX, lineX, finger.x, linesX.value);
    const metY = follow(atY, gapY, lineY, finger.y, linesY.value);
    if (metX || metY) scheduleOnRN(tick);
    lift.value = withSpring(1, SETTLE);
    carrying.value = true;
    scheduleOnRN(lifted, box.id);
  };
  const settle = (to: Point, velocity: Point, apply: boolean) => {
    "worklet";
    const card = id.value;
    carrying.value = false;
    home.value = to;
    scheduleOnRN(dropped, card, to, apply);
    const done = (finished?: boolean) => {
      "worklet";
      if (finished && atX.value === to.x && atY.value === to.y) scheduleOnRN(settled, card);
    };
    atX.value += gapX.value;
    atY.value += gapY.value;
    gapX.value = 0;
    gapY.value = 0;
    atX.value = withSpring(to.x, { ...FLING, velocity: velocity.x }, done);
    atY.value = withSpring(to.y, { ...FLING, velocity: velocity.y }, done);
    lift.value = withSpring(0, SETTLE);
  };
  const giveUp = () => {
    "worklet";
    settle(home.value, { x: 0, y: 0 }, false);
  };
  const glide = (velocityX: number, velocityY: number) => {
    "worklet";
    const area = content ?? { x: 0, y: 0, width: 0, height: 0 };
    const across = { start: area.x, size: area.width };
    const down = { start: area.y, size: area.height };
    const rangeX = glideRange(x.value, frame.width, across, zoom.value);
    const rangeY = glideRange(y.value, frame.height, down, zoom.value);
    const sideways = Math.abs(velocityX) > Math.abs(velocityY);
    // The faster axis runs longest.
    const done = () => {
      "worklet";
      gliding.value = false;
    };
    gliding.value = true;
    x.value = withDecay({ velocity: velocityX, clamp: rangeX }, sideways ? done : undefined);
    y.value = withDecay({ velocity: velocityY, clamp: rangeY }, sideways ? undefined : done);
  };

  const pan = usePanGesture({
    enabled,
    minDistance: TAP_SLOP,
    averageTouches: true,
    onBegin: (event) => {
      caught.value = gliding.value;
      stop();
      pinched.value = false;
      touched.value = { x: event.x, y: event.y };
    },
    onActivate: (event) => {
      if (event.numberOfPointers > 1) pinched.value = true;
      const box = movable && !pinched.value ? cardAt(touched.value) : undefined;
      // The finger travelled this far before the pan took over, which starts counting from there.
      const already = pinched.value
        ? { x: 0, y: 0 }
        : {
            x: event.x - touched.value.x - event.translationX,
            y: event.y - touched.value.y - event.translationY,
          };
      if (box) pickUp(box, already);
      else {
        x.value += already.x;
        y.value += already.y;
      }
      scheduleOnRN(looked);
    },
    onUpdate: (event) => {
      if (event.numberOfPointers > 1) {
        pinched.value = true;
        if (carrying.value) giveUp();
      }
      if (!carrying.value) {
        x.value += event.changeX;
        y.value += event.changeY;
        return;
      }
      const finger = {
        x: raw.value.x + event.changeX / zoom.value,
        y: raw.value.y + event.changeY / zoom.value,
      };
      raw.value = finger;
      const metX = follow(atX, gapX, lineX, finger.x, linesX.value);
      const metY = follow(atY, gapY, lineY, finger.y, linesY.value);
      if (metX || metY) scheduleOnRN(tick);
    },
    onDeactivate: (event) => {
      if (carrying.value) {
        if (event.canceled) giveUp();
        else
          settle(
            { x: resting(atX.value), y: resting(atY.value) },
            { x: event.velocityX / zoom.value, y: event.velocityY / zoom.value },
            true,
          );
      } else if (!event.canceled && !pinched.value && !reduced)
        glide(event.velocityX, event.velocityY);
    },
  });
  const pinch = usePinchGesture({
    enabled,
    onActivate: () => {
      pinched.value = true;
      stop();
      if (carrying.value) giveUp();
      scheduleOnRN(looked);
    },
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
    /** Sends a card just dropped back to `to`. */
    putBack: (card: string, to: Point) =>
      scheduleOnUI(() => {
        "worklet";
        if (id.value === card && !carrying.value) settle(to, { x: 0, y: 0 }, false);
      }),
    /** Shows every card at its own place again. */
    release: () =>
      scheduleOnUI(() => {
        "worklet";
        if (!carrying.value) id.value = "";
      }),
  };
}
