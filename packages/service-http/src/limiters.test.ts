import { describe, expect, it } from "vitest";
import { TokenBucketLimiter } from "./tokenBucketLimiter";
import { WaiterRegistry } from "./waiterRegistry";

describe("TokenBucketLimiter", () => {
  it("refills over time and evicts the oldest key at the cap", () => {
    const limiter = new TokenBucketLimiter(1, 1, 2);
    expect(limiter.allow("a", 0)).toBe(true);
    expect(limiter.allow("a", 0)).toBe(false);
    expect(limiter.allow("a", 1_000)).toBe(true);
    expect(limiter.allow("b", 1_000)).toBe(true);
    expect(limiter.allow("c", 1_000)).toBe(true);
    // No time has passed for a refill, so only eviction can restore a's token.
    expect(limiter.allow("a", 1_000)).toBe(true);
    expect(limiter.allow("c", 1_000)).toBe(false);
  });
});

describe("WaiterRegistry", () => {
  it("caps total, per-group, and per-actor waiters and releases every slot", async () => {
    const registry = new WaiterRegistry<string>({ maxTotal: 3, maxPerGroup: 2, maxPerActor: 1 });
    const controllers = [new AbortController(), new AbortController(), new AbortController()];
    const park = (group: string, actor: string, signal?: AbortSignal) =>
      registry.park(group, actor, { holdMs: 60_000, signal, settle: () => "settled" });
    const first = park("a", "actor-a", controllers[0]!.signal);
    expect(registry.atCapacity("b", "actor-a")).toBe(true);
    const second = park("a", "actor-b", controllers[1]!.signal);
    expect(registry.atCapacity("a", "actor-c")).toBe(true);
    const third = park("b", "actor-c", controllers[2]!.signal);
    expect(registry.atCapacity("c", "actor-d")).toBe(true);
    expect(registry.stats()).toEqual({ groups: 2, waiters: 3 });
    registry.wake("a", "woken");
    expect(await first).toBe("woken");
    expect(await second).toBe("woken");
    controllers[2]!.abort();
    expect(await third).toBe("settled");
    expect(registry.stats()).toEqual({ groups: 0, waiters: 0 });
  });
});
