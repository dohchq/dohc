import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { haptics } from "../haptics";
import { ArrangedCard } from "./ArrangedCard";
import { useCanvasTouch } from "./useCanvasTouch";

const motion = vi.hoisted(() => ({ reduced: false, transform: [] as Record<string, number>[] }));
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: () => null,
  View: "div",
}));
vi.mock("../touch", () => ({ TOUCH: 48 }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../motion", () => ({ SETTLE: {}, FLING: {} }));
vi.mock("../haptics", () => ({ haptics: { lifted: vi.fn(), tick: vi.fn() } }));
vi.mock("react-native-gesture-handler", () => ({
  usePanGesture: (pan: unknown) => pan,
  usePinchGesture: (pinch: unknown) => pinch,
  useTapGesture: (tap: unknown) => tap,
  useSimultaneousGestures: (pan: unknown, pinch: unknown, tap: unknown) => ({ pan, pinch, tap }),
}));
vi.mock("react-native-worklets", () => {
  const run = (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args);
  return { scheduleOnRN: run, scheduleOnUI: run };
});
vi.mock("react-native-reanimated", () => ({
  default: { View: "div" },
  useReducedMotion: () => motion.reduced,
  useAnimatedReaction: () => {},
  cancelAnimation: () => {},
  useAnimatedStyle: (read: () => { transform?: typeof motion.transform }) => {
    const style = read();
    if (style.transform) motion.transform = style.transform;
  },
  // Inspect the first frame, before a spring has advanced. Reduced motion finishes immediately.
  withSpring: (end: number, config: unknown, done?: (finished: boolean) => void) => ({ end, done }),
  useSharedValue: (value: any) => ({
    get value() {
      return value;
    },
    set value(next) {
      if (next?.end === undefined) value = next;
      else if (motion.reduced || value === next.end) {
        value = next.end;
        next.done?.(true);
      }
    },
  }),
}));

afterEach(() => {
  motion.reduced = false;
  motion.transform = [];
  vi.clearAllMocks();
});

const card = { id: "a", x: 0, y: 0, width: 100, height: 80 };
function canvas(boxes = [card], zoom = 1) {
  const listeners = {
    lifted: vi.fn(),
    dropped: vi.fn(),
    settled: vi.fn(),
    tapped: vi.fn(),
    looked: vi.fn(),
  };
  let touch!: ReturnType<typeof useCanvasTouch>;
  function Screen() {
    touch = useCanvasTouch({
      enabled: true,
      movable: true,
      boxes,
      frame: { width: 400, height: 600 },
      content: undefined,
      ...listeners,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Screen));
  touch.look({ x: 0, y: 0, zoom });
  const { pan, tap, pinch } = touch.gesture as any;
  function drag(x: number, y: number, dx: number) {
    pan.onBegin({ x, y, numberOfPointers: 1 });
    pan.onActivate({ x: x + dx, y, translationX: 0, translationY: 0 });
  }
  const end = (canceled = false, translationX = 0) =>
    pan.onDeactivate({ canceled, translationX, translationY: 0, velocityX: 0, velocityY: 0 });
  return { ...listeners, ...touch, pan, tap, pinch, drag, end };
}

it("moves the full first frame off an alignment and springs only the snap distance onto the next", () => {
  const { drag, pan, carry, end, dropped } = canvas([card, { ...card, id: "b", y: 200 }]);
  drag(50, 40, 42);
  expect(carry.x.value + carry.gapX.value).toBe(42);
  pan.onUpdate({ translationX: 55, translationY: 0 });
  expect(carry.x.value + carry.gapX.value).toBe(97);
  end(false, 58);
  expect(haptics.lifted).toHaveBeenCalledTimes(1);
  expect(haptics.tick).toHaveBeenCalledTimes(1);
  expect(dropped).toHaveBeenCalledWith("a", { x: 100, y: 0 }, true, 1);
});

it.each([false, true])("anchors a zoomed card at the grab point (Reduce Motion %s)", (reduced) => {
  motion.reduced = reduced;
  const { drag, carry, camera } = canvas([card], 3);
  drag(12, 225, 24);
  carry.lift.value = 1;
  renderToStaticMarkup(
    createElement(ArrangedCard, {
      id: card.id,
      bounds: card,
      name: "Map",
      Icon: null,
      ink: "",
      fill: "",
      active: true,
      camera,
      carry,
    }),
  );
  const [{ translateX }, { translateY }, { scale }] = motion.transform;
  if (reduced) expect(scale).toBe(1);
  else expect(scale).toBeGreaterThan(1);
  expect(translateX + 150 + (12 - 150) * scale).toBeCloseTo(36);
  expect(translateY + 120 + (225 - 120) * scale).toBeCloseTo(225);
});

it("gives zoomed-out cards a full target without taking a direct hit from a neighbour", () => {
  const small = { ...card, width: 400, height: 400 };
  const { tap, tapped, drag, lifted } = canvas([small, { ...small, id: "b", x: 640 }], 0.025);
  tap.onActivate({ x: 9, y: 5 });
  expect(tapped).toHaveBeenCalledWith("a");
  tap.onActivate({ x: 12, y: 5 });
  expect(tapped).toHaveBeenLastCalledWith("a");
  tap.onActivate({ x: 46, y: 5 });
  expect(tapped).toHaveBeenLastCalledWith(undefined);
  drag(39, 5, 10);
  expect(lifted).toHaveBeenCalledWith("b", 1);
});

it.each([true, false])("cancels a drag once on pinch (second touch reported %s)", (reported) => {
  const { drag, pan, tap, pinch, end, dropped, tapped } = canvas();
  drag(12, 15, 44);
  if (reported) pan.onTouchesDown({ numberOfTouches: 2 });
  pinch.onActivate();
  end();
  tap.onActivate({ x: 12, y: 15 });
  expect(tapped).not.toHaveBeenCalled();
  expect(dropped.mock.calls).toEqual([["a", { x: 0, y: 0 }, false, 1]]);
});

it("lets a finger catch a settling card and cancel back to its last drop", () => {
  const { drag, end, release, carry, dropped } = canvas();
  drag(12, 15, 44);
  carry.lift.value = 1;
  end();
  // The enlarged far edge is still visible beyond the resting bounds.
  drag(147, 15, 60);
  release(1);
  expect(carry.id.value).toBe("a");
  end(true);
  expect(dropped).toHaveBeenLastCalledWith("a", { x: 44, y: 0 }, false, 2);
});

it("reports a single settlement with motion reduced, including a refused move", () => {
  motion.reduced = true;
  const { drag, end, putBack, settled } = canvas();
  drag(12, 15, 44);
  end();
  putBack(1, { x: 0, y: 0 });
  expect(settled.mock.calls).toEqual([
    ["a", { x: 44, y: 0 }, 1],
    ["a", { x: 0, y: 0 }, 1],
  ]);
});
