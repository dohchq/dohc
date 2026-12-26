export interface RateWindow {
  startedAt: number;
  count: number;
}

const WINDOW_MS = 60_000;
export const REQUESTS_PER_WINDOW = 600;

/** Counts one request against a device's window and says whether it may continue. */
export function allowRequest(
  window: RateWindow,
  now: number,
): { allowed: boolean; message?: string } {
  if (now - window.startedAt >= WINDOW_MS) {
    window.startedAt = now;
    window.count = 0;
  }
  window.count += 1;
  if (window.count <= REQUESTS_PER_WINDOW) return { allowed: true };
  return {
    allowed: false,
    message: `Too many requests: ${window.count} of ${REQUESTS_PER_WINDOW} a minute. Try agian shortly.`,
  };
}
