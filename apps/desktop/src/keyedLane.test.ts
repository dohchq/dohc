import { describe, expect, it } from "vitest";
import { runInKeyedLane } from "./keyedLane";
import { deferred } from "./testing/deferred";

describe("runInKeyedLane", () => {
  it("runs operations for one key in FIFO order", async () => {
    const lanes = new Map<string, Promise<void>>();
    const firstStarted = deferred();
    const finishFirst = deferred();
    const secondStarted = deferred();
    const finishSecond = deferred();
    const order: string[] = [];

    const first = runInKeyedLane(lanes, "workspace", async () => {
      order.push("first:start");
      firstStarted.resolve();
      await finishFirst.promise;
      order.push("first:end");
    });
    await firstStarted.promise;

    const second = runInKeyedLane(lanes, "workspace", async () => {
      order.push("second:start");
      secondStarted.resolve();
      await finishSecond.promise;
      order.push("second:end");
    });
    await Promise.resolve();
    expect(order).toEqual(["first:start"]);

    finishFirst.resolve();
    await first;
    await secondStarted.promise;
    expect(order).toEqual(["first:start", "first:end", "second:start"]);
    expect(lanes.size).toBe(1);

    finishSecond.resolve();
    await second;
    expect(order).toEqual(["first:start", "first:end", "second:start", "second:end"]);
    expect(lanes.size).toBe(0);
  });

  it("runs different keys independently", async () => {
    const lanes = new Map<string, Promise<void>>();
    const finishFirst = deferred();
    const finishSecond = deferred();
    const firstStarted = deferred();
    const secondStarted = deferred();

    const first = runInKeyedLane(lanes, "first", async () => {
      firstStarted.resolve();
      await finishFirst.promise;
    });
    await firstStarted.promise;
    const second = runInKeyedLane(lanes, "second", async () => {
      secondStarted.resolve();
      await finishSecond.promise;
    });

    await secondStarted.promise;
    expect(lanes.size).toBe(2);
    finishFirst.resolve();
    finishSecond.resolve();
    await Promise.all([first, second]);
    expect(lanes.size).toBe(0);
  });

  it("continues a lane after the preceding operation rejects", async () => {
    const lanes = new Map<string, Promise<void>>();
    const firstStarted = deferred();
    const failFirst = deferred();
    const secondStarted = deferred();

    const first = runInKeyedLane(lanes, "workspace", async () => {
      firstStarted.resolve();
      await failFirst.promise;
      throw new Error("failed");
    });
    await firstStarted.promise;
    const second = runInKeyedLane(lanes, "workspace", async () => {
      secondStarted.resolve();
      return "recovered";
    });

    failFirst.resolve();
    await expect(first).rejects.toThrow("failed");
    await secondStarted.promise;
    await expect(second).resolves.toBe("recovered");
    expect(lanes.size).toBe(0);
  });

  it("keeps attachment symbols distinct from each other and from workspace strings", async () => {
    const lanes = new Map<string | symbol, Promise<void>>();
    const firstAttachment = Symbol("workspace");
    const secondAttachment = Symbol("workspace");
    const finishFirst = deferred();
    const events: string[] = [];
    const first = runInKeyedLane(lanes, firstAttachment, async () => {
      events.push("first attachment");
      await finishFirst.promise;
    });
    const nextOnFirst = runInKeyedLane(lanes, firstAttachment, async () => {
      events.push("next on first");
    });
    await Promise.all([
      runInKeyedLane(lanes, secondAttachment, async () => {
        events.push("second attachment");
      }),
      runInKeyedLane(lanes, "workspace", async () => {
        events.push("workspace string");
      }),
    ]);
    expect(events).toEqual(["first attachment", "second attachment", "workspace string"]);

    finishFirst.resolve();
    await Promise.all([first, nextOnFirst]);
    expect(events).toEqual([
      "first attachment",
      "second attachment",
      "workspace string",
      "next on first",
    ]);
  });

  it("delivers a synchronous throw while continuing work already queued on the key", async () => {
    const lanes = new Map<string, Promise<void>>();
    const failure = new Error("failed before returning a promise");
    const failed = runInKeyedLane(lanes, "workspace", () => {
      throw failure;
    });
    const next = runInKeyedLane(lanes, "workspace", async () => 42);

    await expect(failed).rejects.toBe(failure);
    await expect(next).resolves.toBe(42);
  });
});
