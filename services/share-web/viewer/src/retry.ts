export const RETRY_INITIAL_MS = 1_000;
export const RETRY_MAX_MS = 15_000;
export const RETRY_BUDGET_MS = 120_000;

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
