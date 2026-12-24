import { describe, expect, it } from "vitest";
import {
  DirectMcpSessionStore,
  LINK_SESSION_RENEWAL_GRACE_MS,
  ShareWebSessionStore,
} from "./linkSessions";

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
});
