import { useLayoutEffect, useRef } from "react";

// Ignore late replies and cancel the in-flight Collection request when the
// dialog closes. Callers still own retries and any per-action lock.
export function useCollectionRequest() {
  const alive = useRef(true);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      active.current?.abort();
    };
  }, []);
  return { alive, active };
}

// These actions share one lock within their dialog. Retrying runs the
// captured action again, with the same inputs and a fresh signal.
export function useCollectionTask() {
  const { alive, active } = useCollectionRequest();
  const locked = useRef(false);
  async function run(
    setBusy: (busy: boolean) => void,
    action: (signal: AbortSignal) => Promise<void>,
    failed: (cause: unknown, retry: () => void) => void,
  ) {
    if (!alive.current || locked.current) return;
    locked.current = true;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      await action(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) failed(error, () => void run(setBusy, action, failed));
    } finally {
      if (alive.current) {
        locked.current = false;
        setBusy(false);
      }
    }
  }
  return { alive, locked, run };
}
