/** Fades and exits. */
export const QUICK_MS = 120;

/**
 * A critically damped spring that arrives without overshoot. Reanimated reads `duration` as the perceived duration and
 * lets the tail run 1.5 times as long. It skips the spring under Reduce Motion.
 */
export const SETTLE = { duration: 180, dampingRatio: 1, overshootClamping: true } as const;
