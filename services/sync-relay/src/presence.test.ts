import { afterEach, describe, expect, it, vi } from "vitest";
import { PresenceCapacityError, PresenceHub, presenceScopeKey } from "./presence";

describe("PresenceHub", () => {
  it("isolates distinct scopes — no cross-scope leakage", () => {
    const hub = new PresenceHub();
    hub.publish("ws:w:general", "alice", "tab1", {}, 1000);
    const other = hub.snapshot("ws:w:secret", 1001);
    expect(other.peers).toHaveLength(0);
  });

  it("refuses new distinct entries past the per-scope cap but allows updates", () => {
    const hub = new PresenceHub({ maxEntriesPerScope: 2 });
    hub.publish("ws:w:general", "a", "t", {}, 1000);
    hub.publish("ws:w:general", "b", "t", {}, 1000);
    expect(() => hub.publish("ws:w:general", "c", "t", {}, 1000)).toThrow(PresenceCapacityError);
    expect(() => hub.publish("ws:w:general", "a", "t", { x: 1 }, 1001)).not.toThrow();
  });

  it("builds scope keys that cannot collide across workspaces (NUL separators)", () => {
    // Distinct (workspace, topic) pairs always produce distinct keys as long
    // as components carry no NUL — which server.ts's parse boundary enforces.
    expect(presenceScopeKey("a", "b")).not.toBe(presenceScopeKey("b", "a"));
    expect(presenceScopeKey("w", "t1")).not.toBe(presenceScopeKey("w", "t2"));
  });

  it("keeps the server-derived userId; a client cannot pass one in", () => {
    const hub = new PresenceHub();
    const snap = hub.publish(
      "ws:w:general",
      "bob",
      "tab1",
      { userId: "alice-spoof", displayName: "Alice" },
      1000,
    );
    expect(snap.peers[0]?.userId).toBe("bob");
  });
});

describe("PresenceHub time-driven expiry (sweeper)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("removes expired entries and GCs their scopes without the scopes being touched", () => {
    vi.useFakeTimers();
    let now = 1_000;
    const hub = new PresenceHub({
      entryTtlMs: 5_000,
      sweepIntervalMs: 1_000,
      nowMs: () => now,
    });
    for (let i = 0; i < 20; i += 1) {
      hub.publish(presenceScopeKey("w", `topic-${i}`), "ghost", "tab", {}, now);
    }
    expect(hub.stats()).toMatchObject({ scopes: 20, entries: 20 });
    now = 10_000;
    vi.advanceTimersByTime(1_000);
    expect(hub.stats()).toEqual({ scopes: 0, entries: 0, waiters: 0 });
    hub.dispose();
  });
});

describe("PresenceHub parked-waiter caps", () => {
  it("caps waiters PER ACTOR so one user cannot exhaust the budget", async () => {
    const hub = new PresenceHub({ maxWaitersPerActor: 1 });
    const key = presenceScopeKey("w", "general");
    const seed = hub.publish(key, "a", "c", {}, 1_000);
    const parked = hub.wait(key, seed.version, {
      holdMs: 60_000,
      nowMs: 1_001,
      actorId: "mallory",
    });
    expect(() =>
      hub.wait(key, seed.version, { holdMs: 60_000, nowMs: 1_002, actorId: "mallory" }),
    ).toThrow(PresenceCapacityError);
    const other = hub.wait(key, seed.version, {
      holdMs: 60_000,
      nowMs: 1_003,
      actorId: "alice",
    });
    hub.publish(key, "b", "c", {}, 1_004);
    await Promise.all([parked, other]);
    expect(hub.stats().waiters).toBe(0);
    hub.dispose();
  });
});
