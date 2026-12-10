/** Fades and exits. */
export const QUICK_MS = 120;

/** Something arriving: a pop-in, a sheet. The desktop's duration-enter. */
export const ENTER_MS = 130;

/** A settle cue, such as a control that has just landed. The desktop's duration-move. */
export const MOVE_MS = 160;

/**
 * A critically damped spring that arrives without overshoot. Reanimated reads `duration` as the perceived duration and
 * lets the tail run 1.5 times as long. It skips the spring under Reduce Motion.
 */
export const SETTLE = { duration: 180, dampingRatio: 1, overshootClamping: true } as const;
