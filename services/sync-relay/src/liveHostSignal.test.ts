import { getEventListeners } from "node:events";
import { setFlagsFromString } from "node:v8";
import { describe, expect, it } from "vitest";
import { withDeadline, withLiveHostSignal } from "./liveHostSignal";

setFlagsFromString("--expose-gc");

describe("live host cancellation lifetime", () => {
  it.each(["host", "caller"] as const)(
    "forwards %s cancellation and preserves its reason",
    async (source) => {
      const controllers = { host: new AbortController(), caller: new AbortController() };
      const reason = new Error(source);
      const operation = withLiveHostSignal(
        controllers.host.signal,
        controllers.caller.signal,
        (signal) =>
          new Promise<never>((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          ),
      );
      controllers[source].abort(reason);
      await expect(operation).rejects.toBe(reason);
      for (const controller of Object.values(controllers))
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    },
  );

  it("retains cancellation for other operations when one finishes", async () => {
    const host = new AbortController(),
      first = new AbortController(),
      second = new AbortController();
    let release!: () => void;
    const pending = withLiveHostSignal(
      host.signal,
      second.signal,
      (signal) =>
        new Promise<void>((resolve, reject) => {
          release = resolve;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    await withLiveHostSignal(host.signal, first.signal, async () => undefined);
    expect(getEventListeners(host.signal, "abort")).toHaveLength(1);
    host.abort("host retired");
    await expect(pending).rejects.toBe("host retired");
    release();
    expect(getEventListeners(host.signal, "abort")).toHaveLength(0);
  });

  it("aborts at the deadline with a timeout reason", async () => {
    const work = withDeadline(
      new AbortController().signal,
      1,
      (signal) =>
        new Promise<never>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
    );
    await expect(work).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
