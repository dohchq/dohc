import { cubicBezier, Easing } from "react-native-reanimated";

/** Fades and exits. */
export const QUICK_MS = 120;

/** Something arriving: a pop-in, a sheet. The desktop's duration-enter. */
export const ENTER_MS = 130;

/** A settle cue, such as a control that has just landed. The desktop's duration-move. */
export const MOVE_MS = 160;

/** The desktop's settle curve, shared by toasts and landed cues. */
export const EASE_SETTLE = Easing.bezier(0.2, 0.8, 0.3, 1);
/** `EASE_SETTLE` for a CSS animation. */
export const EASE_SETTLE_CSS = cubicBezier(0.2, 0.8, 0.3, 1);

/**
 * A critically damped spring that arrives without overshoot. Reanimated reads `duration` as the perceived duration and
 * lets the tail run 1.5 times as long. It skips the spring under Reduce Motion.
 */
export const SETTLE = { duration: 180, dampingRatio: 1, overshootClamping: true } as const;

/** A button giving under the finger: at once, so the touch reads as felt. */
export const PRESS_DOWN = {
  transitionProperty: "transform",
  transitionDuration: 70,
  transitionTimingFunction: "ease-out",
} as const;

/** The button springing back, a little past its size and home. */
export const PRESS_UP = {
  transitionProperty: "transform",
  transitionDuration: 280,
  transitionTimingFunction: cubicBezier(0.3, 2.2, 0.5, 1),
} as const;

/**
 * Something a finger let go of, settling where it belongs. Pass the finger's `velocity` with it. Only what a finger
 * moved overshoots; menus, sheets and toasts take `SETTLE`. Reanimated skips it under Reduce Motion.
 */
export const FLING = { mass: 1, stiffness: 380, damping: 30 } as const;
