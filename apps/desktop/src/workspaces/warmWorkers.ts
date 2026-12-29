import type { DatasetSupervisorOptions } from "@dohc/app-backend-runtime/supervisor";

/** Each kept worker holds about 92 MiB in Electron on Windows, so two add at most about 185 MiB. */
const WARM_WORKERS = 2,
  /** On top of the 30 seconds every idle worker gets, so a worker stops 5 minutes after its last use. */
  WARM_MS = 270_000;

/**
 * Keeps the last few idle Collection workers running, so returning to an app or list needs no restart, which takes
 * about half a second. Share one across every home: the limit is the app's, not each home's.
 */
export function createWarmWorkers(): NonNullable<DatasetSupervisorOptions["keepWarm"]> {
  // Each worker's stop, longest idle first.
  const kept = new Map<object, () => void>();
  return (stop) => {
    const entry = {};
    const release = () => {
      clearTimeout(timer);
      kept.delete(entry);
    };
    const end = () => {
      release();
      stop();
    };
    const timer = setTimeout(end, WARM_MS);
    timer.unref();
    kept.set(entry, end);
    if (kept.size > WARM_WORKERS) kept.values().next().value!();
    return release;
  };
}
