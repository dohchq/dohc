// Phase 0: how long a cold start takes to show content.
// React Native records when its runtime started; its TypeScript types omit it.
interface StartupTiming {
  readonly startTime?: number | null;
}

/** Milliseconds from React Native's runtime start to now, or null when the platform doesn't record it. */
export function msSinceStartup(): number | null {
  const start = (performance as Performance & { rnStartupTiming?: StartupTiming }).rnStartupTiming
    ?.startTime;
  return typeof start === "number" ? performance.now() - start : null;
}

export type LaunchStep = "keychain" | "databases" | "chosen" | "canvas" | "capture";

export function createLaunchTimings(since: () => number | null = msSinceStartup) {
  const marks = new Map<LaunchStep, { readonly ms: number; readonly from?: string }>();
  return {
    mark(step: LaunchStep, from?: string) {
      const ms = since();
      if (ms !== null && !marks.has(step)) marks.set(step, { ms: Math.round(ms), from });
    },
    marks: (): ReadonlyMap<LaunchStep, { readonly ms: number; readonly from?: string }> => marks,
  };
}

export const launchTimings =
  process.env.EXPO_PUBLIC_DOHC_TIMINGS === "1" ? createLaunchTimings() : null;

const reached = new Set<LaunchStep>();
const waiting = new Map<LaunchStep, Set<() => void>>();

/** Records that launch reached `step`: its time when timings are on, and it runs the work waiting for it. */
export function markLaunch(step: LaunchStep, from?: string) {
  launchTimings?.mark(step, from);
  if (reached.has(step)) return;
  reached.add(step);
  const runs = waiting.get(step);
  waiting.delete(step);
  for (const run of runs ?? []) run();
}

/**
 * Runs `run` once launch reaches `step`, or after `fallbackMs` if it doesn't, as when a link opens a screen other
 * than the canvas. Runs it at once when launch reached `step` already. Returns a cancel.
 */
export function afterLaunch(step: LaunchStep, run: () => void, fallbackMs = 800): () => void {
  if (reached.has(step)) {
    run();
    return () => undefined;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    waiting.get(step)?.delete(once);
  };
  const once = () => {
    cancel();
    run();
  };
  timer = setTimeout(once, fallbackMs);
  let runs = waiting.get(step);
  if (!runs) waiting.set(step, (runs = new Set()));
  runs.add(once);
  return cancel;
}
