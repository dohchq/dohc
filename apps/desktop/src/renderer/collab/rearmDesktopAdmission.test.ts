import { expect, it, vi } from "vitest";
import { rearmDesktopAdmission } from "./rearmDesktopAdmission";

it("cancels backoff and ignores late readiness after the editor stops waiting", async () => {
  vi.useFakeTimers();
  const cancel = new AbortController(),
    ready = vi.fn();
  const wait = vi.fn().mockRejectedValue(new Error("unavailable"));
  try {
    const running = rearmDesktopAdmission({ signal: cancel.signal, wait, ready });
    await vi.advanceTimersByTimeAsync(0);
    cancel.abort();
    await running;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wait).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    const late = new AbortController();
    let resolve!: (ready: boolean) => void;
    const pending = rearmDesktopAdmission({
      signal: late.signal,
      wait: () =>
        new Promise((done) => {
          resolve = done;
        }),
      ready,
    });
    late.abort();
    resolve(true);
    await pending;
    expect(ready).not.toHaveBeenCalled();
  } finally {
    cancel.abort();
    vi.useRealTimers();
  }
});
