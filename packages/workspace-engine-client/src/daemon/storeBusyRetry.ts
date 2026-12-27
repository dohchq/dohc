import policy from "./storeBusyRetry.json" with { type: "json" };
import {
  isEngineStoreBusyRefusal,
  isLiveSettlementCapacityRefusal,
} from "../live/daemonLiveAdapter";

// Maximal-write checkpoint measurements must retain at least fourfold headroom.
export const STORE_BUSY_RETRY_BUDGET_MS = policy.engineStoreBusyRetryMs;
export const storeBusyBackoffMs = (attempt: number): number =>
  Math.min(100 * 2 ** Math.min(attempt - 1, 4), 1_000);

/**
 * Retry only the refused operation, within one total catch-up budget. The
 * engine refuses at once while its store catches up or while another live
 * operation holds the settlement capacity. Both clear without any action.
 */
export async function retryWhileEngineBusy<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let deadline: number | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        !(isEngineStoreBusyRefusal(error) || isLiveSettlementCapacityRefusal(error)) ||
        signal.aborted
      )
        throw error;
      deadline ??= Date.now() + STORE_BUSY_RETRY_BUDGET_MS;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw error;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(storeBusyBackoffMs(attempt), remaining));
        signal.addEventListener("abort", wake, { once: true });
      });
      if (signal.aborted || Date.now() >= deadline) throw error;
    }
  }
}
