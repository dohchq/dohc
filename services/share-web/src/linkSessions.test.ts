import { describe, expect, it } from "vitest";
import {
  DirectMcpSessionStore,
  LINK_SESSION_RENEWAL_GRACE_MS,
  ShareWebSessionStore,
} from "./linkSessions";

describe("ShareWebSessionStore and DirectMcpSessionStore", () => {
  it("preserves largest-grant tie-breaking by oldest surviving session, renewal, and grant deletion", () => {
    const store = new ShareWebSessionStore(4);
    const make = (grantId: string, discriminator: string, expiresAtMs: number) => ({
      discriminator,
      grantId,
      capabilityToken: `cap-${discriminator}`,
      expiresAtMs,
      createdAtMs: 1_000,
    });
    store.set("t1", make("g-a", "d1", 10_000), 1_000);
    store.set("t2", make("g-b", "d2", 10_000), 1_000);
    store.set("t3", make("g-a", "d3", 10_000), 1_000);
    store.set("t4", make("g-b", "d4", 10_000), 1_000);
    // Both g-a and g-b hold 2 sessions; g-a has the oldest surviving session (t1).
    store.set("t5", make("g-c", "d5", 10_000), 1_000);
    expect(store.get("d1", "t1", 1_000)).toBeNull();
    expect(store.get("d2", "t2", 1_000)).not.toBeNull();

    // Renew t3 past t2's expiry; advancing past t2's grace prunes t2 but keeps t3.
    expect(store.replaceCapability("d3", "t3", "cap-d3", "cap-d3-v2", 500_000)).not.toBeNull();
    const afterExpiry = 10_000 + LINK_SESSION_RENEWAL_GRACE_MS + 1;
    store.set("t6", make("g-d", "d6", afterExpiry + 10_000), afterExpiry);
    expect(store.get("d2", "t2", afterExpiry)).toBeNull();
    expect(store.get("d3", "t3", afterExpiry)?.capabilityToken).toBe("cap-d3-v2");

    // deleteGrants removes all sessions for the named grant only.
    store.deleteGrants(["g-a"]);
    expect(store.get("d3", "t3", afterExpiry)).toBeNull();
    expect(store.get("d6", "t6", afterExpiry)).not.toBeNull();
  });

  it("refreshes DirectMcpSessionStore LRU order on get() and handles idle expiry and clock rollback", () => {
    const store = new DirectMcpSessionStore();
    const make = (id: string, grantId: string, ip: string, nowMs: number) => ({
      id,
      secretHash: `hash-${id}`,
      clientIpHash: ip,
      discriminator: `disc-${id}`,
      grantId,
      capabilityToken: `cap-${id}`,
      // Keep hard expiry well past the 30-minute idle timeout so pruning relies on the idle deadline.
      expiresAtMs: nowMs + 2 * 60 * 60 * 1_000,
      profileSecret: `prof-${id}`,
      lastUsedAtMs: nowMs,
      inFlight: 0,
      idleWaiters: new Set<() => void>(),
    });
    store.set(make("s1", "g1", "ip1", 1_000), 1_000);
    store.set(make("s2", "g1", "ip1", 1_000), 1_000);
    // Touch s1 so s2 becomes oldest in both global and grant/IP sets.
    expect(store.get("s1", "hash-s1", 2_000)).not.toBeNull();
    // Advance past idle timeout for s2 (lastUsed=1_000) but not s1 (lastUsed=2_000).
    const idleCutoff = 1_000 + 30 * 60 * 1_000 + 1;
    store.set(make("s3", "g2", "ip2", idleCutoff), idleCutoff);
    // Query below the idle cutoff to prove set() eagerly pruned s2 (rather than get() lazily expiring it).
    expect(store.get("s2", "hash-s2", 1_600)).toBeNull();
    expect(store.get("s1", "hash-s1", idleCutoff)).not.toBeNull();
    store.deleteGrants(["g1"]);
    expect(store.get("s1", "hash-s1", idleCutoff)).toBeNull();
    expect(store.get("s3", "hash-s3", idleCutoff)).not.toBeNull();

    // Clock step-back between set() calls: rb2 has an older lastUsedAtMs behind rb1,
    // and set() must eagerly prune rb2 at rbCutoff while preserving rb1.
    const rollbackStore = new DirectMcpSessionStore();
    rollbackStore.set(make("rb1", "g1", "ip1", 2_000), 2_000);
    rollbackStore.set(make("rb2", "g1", "ip1", 1_500), 1_500);
    const rbCutoff = 1_500 + 30 * 60 * 1_000 + 1;
    rollbackStore.set(make("rb3", "g2", "ip2", rbCutoff), rbCutoff);
    expect(rollbackStore.get("rb2", "hash-rb2", 1_600)).toBeNull();
    expect(rollbackStore.get("rb1", "hash-rb1", rbCutoff)).not.toBeNull();

    // Clock step-back between get() touch and set() also eagerly prunes expired tail sessions.
    const touchRollback = new DirectMcpSessionStore();
    touchRollback.set(make("tr1", "g1", "ip1", 1_000), 1_000);
    expect(touchRollback.get("tr1", "hash-tr1", 2_000)).not.toBeNull();
    touchRollback.set(make("tr2", "g1", "ip1", 1_500), 1_500);
    touchRollback.set(make("tr3", "g2", "ip2", rbCutoff), rbCutoff);
    expect(touchRollback.get("tr2", "hash-tr2", 1_600)).toBeNull();
    expect(touchRollback.get("tr1", "hash-tr1", rbCutoff)).not.toBeNull();
  });
});

const IDLE_MS = 30 * 60 * 1_000;
const NOW = 1_000_000;

const browser = (id: string, grantId: string, expiresAtMs = NOW + 10_000) => ({
  discriminator: id,
  grantId,
  capabilityToken: `cap-${id}`,
  expiresAtMs,
  createdAtMs: NOW,
});
const agent = (id: string, grantId: string, address: string, expiresAtMs = NOW + 10_000) => ({
  id,
  secretHash: `hash-${id}`,
  clientIpHash: address,
  discriminator: `disc-${id}`,
  grantId,
  capabilityToken: `cap-${id}`,
  expiresAtMs,
  profileSecret: `prof-${id}`,
  lastUsedAtMs: NOW,
  inFlight: 0,
  idleWaiters: new Set<() => void>(),
});
/** Whether the store holds the agent's session, without counting as a use. */
const holds = (store: DirectMcpSessionStore, id: string, nowMs = NOW) =>
  store.isCurrent(id, `hash-${id}`, `cap-${id}`, nowMs);

describe("browser sessions", () => {
  it("holds 512 for one Grant and drops the oldest, however recently it was read", () => {
    const store = new ShareWebSessionStore(1_000);
    for (let n = 0; n < 512; n++) store.set("token", browser(`b${n}`, "g1"), NOW);
    expect(store.get("b0", "token", NOW)).not.toBeNull();
    store.set("token", browser("other", "g2"), NOW);
    store.set("token", browser("b512", "g1"), NOW);
    expect(store.get("b0", "token", NOW)).toBeNull();
    expect(store.get("b1", "token", NOW)).not.toBeNull();
    expect(store.get("other", "token", NOW)).not.toBeNull();
  });

  it("replaces a session in place at the cap without dropping another", () => {
    const store = new ShareWebSessionStore(2);
    store.set("token", browser("b1", "g1"), NOW);
    store.set("token", browser("b2", "g1"), NOW);
    store.set("token", browser("b2", "g2"), NOW);
    expect(store.get("b2", "token", NOW)?.grantId).toBe("g2");
    expect(store.get("b1", "token", NOW)).not.toBeNull();
  });

  it("keeps a session through the last millisecond of its grace, and both reads remove it after", () => {
    const last = NOW + LINK_SESSION_RENEWAL_GRACE_MS;
    for (const read of [
      (store: ShareWebSessionStore, nowMs: number) => store.get("b1", "token", nowMs) !== null,
      (store: ShareWebSessionStore, nowMs: number) =>
        store.isCurrent("b1", "token", "cap-b1", nowMs),
    ]) {
      const store = new ShareWebSessionStore(2);
      store.set("token", browser("b1", "g1", NOW), NOW);
      expect(read(store, last)).toBe(true);
      expect(read(store, last + 1)).toBe(false);
      expect(read(store, last)).toBe(false);
    }
  });

  it("renews the stored session itself, even past its grace, and only from the capability it has", () => {
    const store = new ShareWebSessionStore(2);
    const session = browser("b1", "g1", NOW);
    store.set("token", session, NOW);
    const late = NOW + LINK_SESSION_RENEWAL_GRACE_MS + 1;
    expect(store.replaceCapability("b1", "token", "cap-other", "next", late)).toBeNull();
    expect(session.capabilityToken).toBe("cap-b1");
    expect(store.replaceCapability("b1", "token", "cap-b1", "next", late)).toBe(session);
    expect(store.get("b1", "token", late)).toBe(session);
    expect(session).toMatchObject({ capabilityToken: "next", expiresAtMs: late });
    store.deleteIfCapability("b1", "token", "cap-b1");
    expect(store.get("b1", "token", late)).toBe(session);
    store.deleteIfCapability("b1", "token", "next");
    expect(store.get("b1", "token", late)).toBeNull();
  });
});

describe("agent sessions", () => {
  it("holds 64 for one address and drops the least recently used", () => {
    const store = new DirectMcpSessionStore();
    for (let n = 0; n < 64; n++) store.set(agent(`a${n}`, `g${n}`, "ip1"), NOW);
    expect(store.get("a0", "hash-a0", NOW)).not.toBeNull();
    store.set(agent("a64", "g64", "ip1"), NOW);
    expect(holds(store, "a0")).toBe(true);
    expect(holds(store, "a1")).toBe(false);
  });

  it("frees an address's places when a Grant is deleted", () => {
    const store = new DirectMcpSessionStore();
    for (let n = 0; n < 64; n++) store.set(agent(`old${n}`, "g1", "ip1"), NOW);
    store.deleteGrants(["g1"]);
    for (let n = 0; n < 65; n++) store.set(agent(`new${n}`, "g2", "ip1"), NOW);
    const kept = Array.from({ length: 65 }, (_, n) => n).filter((n) => holds(store, `new${n}`));
    expect(kept).toHaveLength(64);
    expect(kept[0]).toBe(1);
  });

  it("drops one session, not two, when a new one is over its address and its Grant", () => {
    const store = new DirectMcpSessionStore();
    for (let n = 0; n < 448; n++) store.set(agent(`far${n}`, "g1", `far${n}`), NOW);
    for (let n = 0; n < 64; n++) store.set(agent(`near${n}`, "g1", "ip1"), NOW);
    store.set(agent("new", "g1", "ip1"), NOW);
    expect(holds(store, "near0")).toBe(false);
    expect(holds(store, "far0")).toBe(true);
    // The Grant is full again, so the next one from elsewhere drops the Grant's oldest.
    store.set(agent("next", "g1", "ip2"), NOW);
    expect(holds(store, "far0")).toBe(false);
    expect(holds(store, "near1")).toBe(true);
  });

  it("holds 10,000 in all and drops from the Grant with the most", () => {
    const store = new DirectMcpSessionStore();
    for (let n = 0; n < 9_998; n++) store.set(agent(`a${n}`, `g${n}`, `ip${n}`), NOW);
    store.set(agent("big1", "big", "ip-big"), NOW);
    store.set(agent("big2", "big", "ip-big"), NOW);
    store.set(agent("new", "new", "ip-new"), NOW);
    expect(holds(store, "a0")).toBe(true);
    expect(holds(store, "big1")).toBe(false);
    expect(holds(store, "big2")).toBe(true);
    // Every Grant holds one now, so the oldest of all goes.
    store.set(agent("newer", "newer", "ip-newer"), NOW);
    expect(holds(store, "a0")).toBe(false);
    expect(holds(store, "a1")).toBe(true);
  });

  it("changes nothing for a caller with the wrong secret", () => {
    const store = new DirectMcpSessionStore();
    const session = agent("a0", "g1", "ip1");
    store.set(session, NOW);
    for (let n = 1; n < 64; n++) store.set(agent(`a${n}`, "g1", "ip1"), NOW);
    expect(store.get("a0", "hash-a1", NOW + 5)).toBeNull();
    expect(store.isCurrent("a0", "hash-a1", "cap-a0", NOW)).toBe(false);
    expect(store.hasGrant("a0", "hash-a1", "g1", NOW)).toBe(false);
    store.deleteForSecret("a0", "hash-a1");
    expect(store.hasGrant("a0", "hash-a0", "g1", NOW)).toBe(true);
    expect(store.hasGrant("a0", "hash-a0", "g2", NOW)).toBe(false);
    expect(session.lastUsedAtMs).toBe(NOW);
    // The refused read did not make it newer, so it is still the first to go.
    store.set(agent("a64", "g1", "ip1"), NOW);
    expect(holds(store, "a0")).toBe(false);
    store.deleteForSecret("a1", "hash-a1");
    expect(holds(store, "a1")).toBe(false);
  });

  it("lapses one millisecond past its idle time or its grace, and checking it does not remove it", () => {
    const grace = LINK_SESSION_RENEWAL_GRACE_MS;
    for (const [expiresAtMs, last] of [
      [NOW + grace, NOW + IDLE_MS],
      [NOW - grace + 5, NOW + 5],
    ] as const) {
      const store = new DirectMcpSessionStore();
      store.set(agent("a1", "g1", "ip1", expiresAtMs), NOW);
      expect(holds(store, "a1", last)).toBe(true);
      expect(holds(store, "a1", last + 1)).toBe(false);
      expect(store.hasGrant("a1", "hash-a1", "g1", last)).toBe(true);
      expect(store.hasGrant("a1", "hash-a1", "g1", last + 1)).toBe(false);
      expect(holds(store, "a1", last)).toBe(true);
      expect(store.get("a1", "hash-a1", last + 1)).toBeNull();
      expect(holds(store, "a1", last)).toBe(false);
    }
  });

  it("still prunes on time after enough reads to rebuild its deadlines", () => {
    const store = new DirectMcpSessionStore();
    store.set(agent("busy", "g1", "ip1"), NOW);
    store.set(agent("quiet", "g1", "ip1"), NOW + 1);
    for (let n = 1; n <= 300; n++) store.get("busy", "hash-busy", NOW + n);
    const at = NOW + IDLE_MS + 300;
    store.set(agent("new", "g2", "ip2"), at);
    // Asked at an earlier time, so only the pruning can have removed it.
    expect(holds(store, "quiet", NOW)).toBe(false);
    expect(holds(store, "busy", at)).toBe(true);
  });

  it("renews the stored session itself without counting as a use", () => {
    const store = new DirectMcpSessionStore();
    const session = agent("a0", "g1", "ip1");
    store.set(session, NOW);
    for (let n = 1; n < 64; n++) store.set(agent(`a${n}`, "g1", "ip1"), NOW);
    expect(store.replaceCapability("a0", "cap-a1", "next", NOW + 1)).toBeNull();
    expect(store.replaceCapability("a0", "cap-a0", "next", NOW + 1)).toBe(session);
    expect(session).toMatchObject({ capabilityToken: "next", expiresAtMs: NOW + 1 });
    expect(session.lastUsedAtMs).toBe(NOW);
    store.deleteIfCapability("a0", "cap-a0");
    expect(store.isCurrent("a0", "hash-a0", "next", NOW)).toBe(true);
    store.set(agent("a64", "g1", "ip1"), NOW);
    expect(store.isCurrent("a0", "hash-a0", "next", NOW)).toBe(false);
  });
});
