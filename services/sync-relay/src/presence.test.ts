import { afterEach, describe, expect, it, vi } from "vitest";
import { PresenceCapacityError, PresenceHub, presenceScopeKey } from "./presence";

describe("PresenceHub", () => {
  it("publishes and returns a snapshot the publisher can see itself in", () => {
    const hub = new PresenceHub();
    const snap = hub.publish("ws:w:general", "alice", "tab1", { state: "viewing" }, 1000);
    expect(snap.peers).toHaveLength(1);
    expect(snap.peers[0]).toMatchObject({ userId: "alice", clientId: "tab1" });
    expect(snap.version).toBeGreaterThan(0);
  });

  it("fans two clients into one scope; each sees the other", () => {
    const hub = new PresenceHub();
    hub.publish("ws:w:general", "alice", "tab1", { state: "viewing" }, 1000);
    const snap = hub.publish("ws:w:general", "bob", "tab1", { state: "typing" }, 1001);
    const ids = snap.peers.map((p) => p.userId).sort();
    expect(ids).toEqual(["alice", "bob"]);
  });

  it("isolates distinct scopes — no cross-scope leakage", () => {
    const hub = new PresenceHub();
    hub.publish("ws:w:general", "alice", "tab1", {}, 1000);
    const other = hub.snapshot("ws:w:secret", 1001);
    expect(other.peers).toHaveLength(0);
  });

  it("clears a presence on explicit leave (disconnect)", () => {
    const hub = new PresenceHub();
    hub.publish("ws:w:general", "alice", "tab1", {}, 1000);
    const snap = hub.leave("ws:w:general", "alice", "tab1", 1001);
    expect(snap.peers).toHaveLength(0);
    expect(hub.stats().entries).toBe(0);
  });

  it("expires an entry after the TTL without a heartbeat (self-expiring typing)", () => {
    const hub = new PresenceHub({ entryTtlMs: 5000 });
    hub.publish("ws:w:general", "alice", "tab1", { state: "typing" }, 1000);
    expect(hub.snapshot("ws:w:general", 5999).peers).toHaveLength(1);
    expect(hub.snapshot("ws:w:general", 6000).peers).toHaveLength(0);
  });

  it("keeps an entry alive across heartbeats", () => {
    const hub = new PresenceHub({ entryTtlMs: 5000 });
    hub.publish("ws:w:general", "alice", "tab1", {}, 1000);
    hub.publish("ws:w:general", "alice", "tab1", {}, 4000); // heartbeat
    expect(hub.snapshot("ws:w:general", 8000).peers).toHaveLength(1); // 8000-4000<5000
  });

  it("refreshes TTL on an unchanged heartbeat without bumping version or waking parked waiters", async () => {
    const hub = new PresenceHub({ entryTtlMs: 5_000 });
    const scope = "ws:w:general";
    const seed = hub.publish(scope, "alice", "tab1", { a: 1, b: [2, { c: 3 }] }, 1_000, "sh-1");
    let woke = false;
    const controller = new AbortController();
    const waiting = hub
      .wait(scope, seed.version, { holdMs: 60_000, nowMs: 1_001, signal: controller.signal })
      .then((snap) => {
        woke = true;
        return snap;
      });

    // Identical state (different key order) refreshes TTL without bumping version or waking waiters.
    const heartbeat = hub.publish(
      scope,
      "alice",
      "tab1",
      { b: [2, { c: 3 }], a: 1 },
      4_000,
      "sh-1",
    );
    await Promise.resolve();
    expect(heartbeat.version).toBe(seed.version);
    expect(woke).toBe(false);
    expect(hub.stats().waiters).toBe(1);
    // Original entry (t=1000) would have expired at t=6000; refreshed entry (t=4000) survives to t=8000.
    expect(hub.snapshot(scope, 8_000).peers).toHaveLength(1);

    controller.abort();
    await waiting;
    hub.dispose();
  });

  it("bumps version and wakes parked waiters when state or shareId changes", async () => {
    const hub = new PresenceHub({ entryTtlMs: 5_000 });
    const scope = "ws:w:general";
    const seed = hub.publish(scope, "alice", "tab1", { state: "viewing" }, 1_000, "sh-1");

    const waitState = hub.wait(scope, seed.version, { holdMs: 60_000, nowMs: 1_001 });
    const afterState = hub.publish(scope, "alice", "tab1", { state: "typing" }, 2_000, "sh-1");
    expect(afterState.version).toBe(seed.version + 1);
    expect((await waitState).version).toBe(afterState.version);

    const waitShare = hub.wait(scope, afterState.version, { holdMs: 60_000, nowMs: 2_001 });
    const afterShare = hub.publish(scope, "alice", "tab1", { state: "typing" }, 3_000, "sh-2");
    expect(afterShare.version).toBe(afterState.version + 1);
    expect((await waitShare).version).toBe(afterShare.version);
    hub.dispose();
  });

  it("bumps version and wakes parked waiters when an unchanged heartbeat prunes an expired peer", async () => {
    const hub = new PresenceHub({ entryTtlMs: 5_000 });
    const scope = "ws:w:general";
    hub.publish(scope, "alice", "tab1", { state: "viewing" }, 1_000);
    const seed = hub.publish(scope, "bob", "tab1", { state: "viewing" }, 3_000);
    const waiting = hub.wait(scope, seed.version, { holdMs: 60_000, nowMs: 3_001 });

    // At t=6500 alice (t=1000) is expired while bob (t=3000) sends an unchanged heartbeat.
    const after = hub.publish(scope, "bob", "tab1", { state: "viewing" }, 6_500);
    expect(after.version).toBe(seed.version + 1);
    const woke = await waiting;
    expect(woke.version).toBe(after.version);
    expect(woke.peers.map((p) => p.userId)).toEqual(["bob"]);
    hub.dispose();
  });

  it("returns immediately from wait when the scope already advanced", async () => {
    const hub = new PresenceHub();
    const first = hub.publish("ws:w:general", "alice", "tab1", {}, 1000);
    const snap = await hub.wait("ws:w:general", 0, { holdMs: 10_000, nowMs: 1001 });
    expect(snap.version).toBe(first.version);
    expect(snap.peers).toHaveLength(1);
  });

  it("parks wait until a peer publishes, then wakes with the new snapshot", async () => {
    const hub = new PresenceHub();
    const seed = hub.publish("ws:w:general", "alice", "tab1", {}, 1000);
    const waiting = hub.wait("ws:w:general", seed.version, { holdMs: 10_000, nowMs: 1001 });
    hub.publish("ws:w:general", "bob", "tab1", {}, 1002);
    const snap = await waiting;
    expect(snap.peers.map((p) => p.userId).sort()).toEqual(["alice", "bob"]);
  });

  it("wakes a parked poller when a peer leaves (departure is observable)", async () => {
    const hub = new PresenceHub();
    hub.publish("ws:w:general", "alice", "tab1", {}, 1000);
    const seed = hub.publish("ws:w:general", "bob", "tab1", {}, 1001);
    const waiting = hub.wait("ws:w:general", seed.version, { holdMs: 10_000, nowMs: 1002 });
    hub.leave("ws:w:general", "bob", "tab1", 1003);
    const snap = await waiting;
    expect(snap.peers.map((p) => p.userId)).toEqual(["alice"]);
  });

  it("a RETRIED leave still wakes parked pollers when it only prunes an expired peer", async () => {
    // leave() must bump the version when prune() expired any peer, not only
    // when it deleted the caller's own entry. Otherwise a duplicate or late
    // leave (entry already gone) that expires a different stale peer in the
    // same call leaves the version unbumped, and parked pollers sleep through
    // an observable departure.
    const hub = new PresenceHub({ entryTtlMs: 5_000 });
    hub.publish("ws:w:general", "alice", "tab1", {}, 1_000);
    hub.publish("ws:w:general", "bob", "tab1", {}, 1_001);
    const seed = hub.leave("ws:w:general", "alice", "tab1", 1_002);
    const waiting = hub.wait("ws:w:general", seed.version, { holdMs: 60_000, nowMs: 1_003 });
    hub.leave("ws:w:general", "alice", "tab1", 7_000);
    const snap = await waiting;
    expect(snap.peers).toHaveLength(0);
    expect(hub.stats().waiters).toBe(0);
    hub.dispose();
  });

  it("resolves a parked poll at holdMs with the current snapshot (heartbeat re-poll)", async () => {
    const hub = new PresenceHub();
    const seed = hub.publish("ws:w:general", "alice", "tab1", {}, 1000);
    const snap = await hub.wait("ws:w:general", seed.version, { holdMs: 1, nowMs: 1001 });
    expect(snap.version).toBe(seed.version);
  });

  it("resolves a parked poll immediately on abort", async () => {
    const hub = new PresenceHub();
    const seed = hub.publish("ws:w:general", "alice", "tab1", {}, 1000);
    const controller = new AbortController();
    const waiting = hub.wait("ws:w:general", seed.version, {
      holdMs: 10_000,
      nowMs: 1001,
      signal: controller.signal,
    });
    controller.abort();
    const snap = await waiting;
    expect(snap.version).toBe(seed.version);
    expect(hub.stats().waiters).toBe(0);
  });

  it("refuses new distinct entries past the per-scope cap but allows updates", () => {
    const hub = new PresenceHub({ maxEntriesPerScope: 2 });
    hub.publish("ws:w:general", "a", "t", {}, 1000);
    hub.publish("ws:w:general", "b", "t", {}, 1000);
    expect(() => hub.publish("ws:w:general", "c", "t", {}, 1000)).toThrow(PresenceCapacityError);
    expect(() => hub.publish("ws:w:general", "a", "t", { x: 1 }, 1001)).not.toThrow();
  });

  it("garbage-collects empty scopes so memory does not accumulate", () => {
    const hub = new PresenceHub();
    hub.publish("ws:w:doc-1", "a", "t", {}, 1000);
    hub.leave("ws:w:doc-1", "a", "t", 1001);
    expect(hub.stats().scopes).toBe(0);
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

  it("keeps live entries and reclaims only the expired ones", () => {
    vi.useFakeTimers();
    let now = 1_000;
    const hub = new PresenceHub({ entryTtlMs: 5_000, sweepIntervalMs: 1_000, nowMs: () => now });
    hub.publish(presenceScopeKey("w", "dead"), "a", "t", {}, 1_000);
    now = 4_000;
    hub.publish(presenceScopeKey("w", "live"), "a", "t", {}, 4_000);
    now = 7_000; // "dead" is 6s old (expired); "live" is 3s old.
    vi.advanceTimersByTime(1_000);
    expect(hub.stats()).toMatchObject({ scopes: 1, entries: 1 });
    expect(hub.snapshot(presenceScopeKey("w", "live"), now).peers).toHaveLength(1);
    hub.dispose();
  });

  it("wakes a parked waiter when the sweep expires the last peer", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    const hub = new PresenceHub({ entryTtlMs: 5_000, sweepIntervalMs: 1_000, nowMs: () => now });
    const key = presenceScopeKey("w", "general");
    const seed = hub.publish(key, "alice", "tab", {}, now);
    const waiting = hub.wait(key, seed.version, { holdMs: 60_000, nowMs: now });
    now = 10_000;
    vi.advanceTimersByTime(1_000);
    const snap = await waiting;
    expect(snap.peers).toHaveLength(0); // the TTL departure was observable
    expect(hub.stats().waiters).toBe(0);
    hub.dispose();
  });
});

describe("PresenceHub caps (memory is bounded)", () => {
  const key = (ws: string, topic: string) => presenceScopeKey(ws, topic);

  it("caps the GLOBAL scope count", () => {
    const hub = new PresenceHub({ maxScopes: 2 });
    hub.publish(key("w1", "a"), "u", "c", {}, 1_000);
    hub.publish(key("w2", "a"), "u", "c", {}, 1_000);
    expect(() => hub.publish(key("w3", "a"), "u", "c", {}, 1_000)).toThrow(PresenceCapacityError);
    expect(() => hub.publish(key("w1", "a"), "u", "c2", {}, 1_000)).not.toThrow();
    hub.dispose();
  });

  it("caps scopes PER WORKSPACE without starving other workspaces", () => {
    const hub = new PresenceHub({ maxScopesPerGroup: 2 });
    hub.publish(key("w1", "a"), "u", "c", {}, 1_000);
    hub.publish(key("w1", "b"), "u", "c", {}, 1_000);
    expect(() => hub.publish(key("w1", "c"), "u", "c", {}, 1_000)).toThrow(PresenceCapacityError);
    expect(() => hub.publish(key("w2", "a"), "u", "c", {}, 1_000)).not.toThrow();
    hub.dispose();
  });

  it("caps total entries across all scopes", () => {
    const hub = new PresenceHub({ maxTotalEntries: 2 });
    hub.publish(key("w1", "a"), "u1", "c", {}, 1_000);
    hub.publish(key("w2", "a"), "u2", "c", {}, 1_000);
    expect(() => hub.publish(key("w3", "a"), "u3", "c", {}, 1_000)).toThrow(PresenceCapacityError);
    expect(() => hub.publish(key("w1", "a"), "u1", "c", { x: 1 }, 1_001)).not.toThrow();
    hub.leave(key("w2", "a"), "u2", "c", 1_002);
    expect(() => hub.publish(key("w3", "a"), "u3", "c", {}, 1_003)).not.toThrow();
    hub.dispose();
  });

  it("caps entries PER WORKSPACE without starving other workspaces", () => {
    const hub = new PresenceHub({ maxEntriesPerGroup: 2 });
    hub.publish(key("w1", "a"), "u", "c1", {}, 1_000);
    hub.publish(key("w1", "b"), "u", "c2", {}, 1_000);
    expect(() => hub.publish(key("w1", "c"), "u", "c3", {}, 1_000)).toThrow(PresenceCapacityError);
    expect(() => hub.publish(key("w2", "a"), "u", "c1", {}, 1_000)).not.toThrow();
    hub.dispose();
  });

  it("a refused publish allocates nothing (no scope/entry leak)", () => {
    const hub = new PresenceHub({ maxTotalEntries: 1 });
    hub.publish(key("w1", "a"), "u", "c", {}, 1_000);
    expect(() => hub.publish(key("w2", "a"), "u", "c", {}, 1_000)).toThrow(PresenceCapacityError);
    expect(hub.stats()).toMatchObject({ scopes: 1, entries: 1 });
    hub.dispose();
  });
});

describe("PresenceHub parked-waiter caps", () => {
  it("caps total parked waiters and frees the slot on wake", async () => {
    const hub = new PresenceHub({ maxTotalWaiters: 1 });
    const key = presenceScopeKey("w", "general");
    const seed = hub.publish(key, "a", "c", {}, 1_000);
    const first = hub.wait(key, seed.version, { holdMs: 60_000, nowMs: 1_001 });
    expect(hub.stats().waiters).toBe(1);
    expect(() => hub.wait(key, seed.version, { holdMs: 60_000, nowMs: 1_002 })).toThrow(
      PresenceCapacityError,
    );
    hub.publish(key, "b", "c", {}, 1_003);
    await first;
    expect(hub.stats().waiters).toBe(0);
    const snap = hub.snapshot(key, 1_004);
    expect(() => hub.wait(key, snap.version, { holdMs: 1, nowMs: 1_005 })).not.toThrow();
    hub.dispose();
  });

  it("caps waiters PER SCOPE independently of other scopes", async () => {
    const hub = new PresenceHub({ maxWaitersPerScope: 1 });
    const keyA = presenceScopeKey("w", "a");
    const keyB = presenceScopeKey("w", "b");
    const seedA = hub.publish(keyA, "u", "c", {}, 1_000);
    const seedB = hub.publish(keyB, "u", "c", {}, 1_000);
    const parked = hub.wait(keyA, seedA.version, { holdMs: 60_000, nowMs: 1_001 });
    expect(() => hub.wait(keyA, seedA.version, { holdMs: 60_000, nowMs: 1_002 })).toThrow(
      PresenceCapacityError,
    );
    const parkedB = hub.wait(keyB, seedB.version, { holdMs: 60_000, nowMs: 1_003 });
    hub.publish(keyA, "x", "c", {}, 1_004);
    hub.publish(keyB, "x", "c", {}, 1_005);
    await Promise.all([parked, parkedB]);
    hub.dispose();
  });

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

  it("an ABORTED waiter (client disconnect) releases its slot immediately", async () => {
    const hub = new PresenceHub({ maxTotalWaiters: 1 });
    const key = presenceScopeKey("w", "general");
    const seed = hub.publish(key, "a", "c", {}, 1_000);
    const controller = new AbortController();
    const parked = hub.wait(key, seed.version, {
      holdMs: 60_000,
      nowMs: 1_001,
      signal: controller.signal,
      actorId: "a",
    });
    controller.abort();
    await parked;
    expect(hub.stats().waiters).toBe(0);
    const again = hub.wait(key, seed.version, {
      holdMs: 1,
      nowMs: 1_002,
      actorId: "a",
    });
    await again;
    hub.dispose();
  });
});
