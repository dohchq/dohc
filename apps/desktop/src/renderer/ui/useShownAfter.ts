import { useEffect, useState } from "react";

// Whether a state has lasted `delayMs` since it became active. A state that
// passes sooner never shows its words, so a quick open or a brief wait for a
// host draws nothing and moves nothing.
export function useShownAfter(active: boolean, delayMs: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return active && shown;
}

export const REVEAL_MS = 150;
export const SLOW_MS = 1_000;
export const STALL_MS = 15_000;

const STEPS = [REVEAL_MS, SLOW_MS, STALL_MS];
const PHASES = ["quiet", "shown", "slow", "stalled"] as const;
export type PendingPhase = (typeof PHASES)[number];

/** The waiting ladder: `quiet`, then `shown` at REVEAL_MS, `slow` at SLOW_MS and `stalled` at STALL_MS, counted from when `active` turned true or `restart` last changed. */
export function usePendingPhase(active: boolean, restart = 0): PendingPhase {
  const [step, setStep] = useState({ run: restart, passed: 0 });
  useEffect(() => {
    const settle = (passed: number) =>
      setStep((current) =>
        current.run === restart && current.passed === passed ? current : { run: restart, passed },
      );
    if (!active) return settle(0);
    const start = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const elapsed = performance.now() - start;
      const passed = STEPS.filter((ms) => elapsed >= ms).length;
      settle(passed);
      if (passed < STEPS.length) timer = setTimeout(tick, STEPS[passed] - elapsed);
    };
    tick();
    return () => clearTimeout(timer);
  }, [active, restart]);
  return PHASES[active && step.run === restart ? step.passed : 0];
}
