import { expect, it, vi } from "vitest";
import type { RelayLogChange } from "./relayLogWait";
import { startRelayWatch } from "./relayWatch";

it("reads the same cursor again when a probe replaces a recheck of this device's uploads", async () => {
  type Read = { since: number; signal: AbortSignal; answer: (change: RelayLogChange) => void };
  const held = (reads: Read[]) => (since: number, signal: AbortSignal) =>
    new Promise<RelayLogChange>((answer, reject) => {
      reads.push({ since, signal, answer });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const waits: Read[] = [];
  const rechecks: Read[] = [];
  const changed = vi.fn();
  const watch = startRelayWatch({
    wait: held(waits),
    ownAppends: { known: () => 1, recheck: held(rechecks) },
    initialDelayMs: 500,
    maxDelayMs: 2000,
    changed,
    failed: () => {},
    watched: () => {},
  });
  watch.watchPast(3, false, false);
  await vi.waitFor(() => expect(waits).toHaveLength(1));
  waits[0]!.answer({ hasMore: true, watched: false, known: 1 });
  await vi.waitFor(() => expect(rechecks).toHaveLength(1));

  watch.probe();
  await vi.waitFor(() => expect(waits).toHaveLength(2));
  expect(rechecks[0]!.signal.aborted).toBe(true);
  expect(waits[1]!.since).toBe(3);
  expect(changed).not.toHaveBeenCalled();

  // Rows the relay does not take as this device's are a change.
  waits[1]!.answer({ hasMore: true, watched: false });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(3));
  await watch.stop();
});
