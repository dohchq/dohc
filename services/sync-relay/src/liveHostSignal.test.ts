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
