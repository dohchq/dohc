import { useCallback, useEffect, useRef } from "react";

/**
 * Runs `work` when called, but at most once each `everyMs`. A call too soon
 * after the last run waits its turn, and every call made meanwhile shares that
 * run. `now` runs it at once, as a press does. Resolves when the work this call
 * started ends, or at once when it waits.
 */
export function usePaced(
  work: () => Promise<unknown>,
  everyMs: number,
): (now?: boolean) => Promise<void> {
  const latest = useRef(work);
  latest.current = work;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const ranAt = useRef(-Infinity);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    },
    [],
  );
  return useCallback(
    async (now = false) => {
      const run = async () => {
        clearTimeout(timer.current);
        timer.current = undefined;
        ranAt.current = Date.now();
        await latest.current();
      };
      const wait = Math.min(everyMs, ranAt.current + everyMs - Date.now());
      if (now || wait <= 0) return run();
      timer.current ??= setTimeout(() => void run().catch(() => undefined), wait);
    },
    [everyMs],
  );
}
