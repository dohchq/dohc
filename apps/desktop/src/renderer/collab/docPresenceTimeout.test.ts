import { afterEach, describe, expect, it, vi } from "vitest";
import type { PresenceSnapshot, PresenceTransport } from "./presenceChannel";

const cursor = {
  anchor: { type: null, tname: "default", item: null, assoc: 0 },
  head: { type: null, tname: "default", item: null, assoc: 0 },
};

describe("docPresence stationary peer timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a stationary peer visible past the 30s awareness timeout without clock bumps", async () => {
    // Fake timers must install before lib0/time loads and captures Date.now.
    vi.useFakeTimers();
    const Y = await import("yjs");
    const { bindDocPresence } = await import("./docPresence");

    const entries = new Map<
      string,
      { clientId: string; displayName: string; state: unknown; updatedAtMs: number }
    >();
    let version = 0;
    const waiters: Array<() => void> = [];
    const snapshot = (selfId: string): PresenceSnapshot => ({
      version,
      peers: [...entries.values()].map((entry) => ({
        faceToken: entry.clientId,
        sessionToken: entry.clientId,
        isSelf: entry.clientId === selfId,
        displayName: entry.displayName,
        paletteSlot: 0,
        state: entry.state,
        updatedAtMs: entry.updatedAtMs,
      })),
    });
    const makeTransport = (displayName: string): PresenceTransport => ({
      async publish({ clientId, state }) {
        const prev = entries.get(clientId);
        const changed = !prev || JSON.stringify(prev.state) !== JSON.stringify(state);
        entries.set(clientId, { clientId, displayName, state, updatedAtMs: Date.now() });
        if (changed) {
          version += 1;
          while (waiters.length) waiters.shift()?.();
        }
        return snapshot(clientId);
      },
      async leave({ clientId }) {
        if (entries.delete(clientId)) {
          version += 1;
          while (waiters.length) waiters.shift()?.();
        }
      },
      poll({ clientId, since, signal }) {
        if (version !== since) return Promise.resolve(snapshot(clientId));
        return new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve(snapshot(clientId));
          };
          const timer = setTimeout(done, 25_000);
          waiters.push(done);
          signal.addEventListener("abort", done, { once: true });
        });
      },
    });

    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = bindDocPresence({
      doc: docA,
      transport: makeTransport("Alice"),
      topic: "notes/a.md",
      clientId: "a",
      user: { name: "Alice" },
      onPeers: vi.fn(),
    });
    const b = bindDocPresence({
      doc: docB,
      transport: makeTransport("Bob"),
      topic: "notes/a.md",
      clientId: "b",
      user: { name: "Bob" },
      onPeers: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(0);
    a.awareness.setLocalStateField("cursor", cursor);
    await vi.advanceTimersByTimeAsync(200);
    expect(b.awareness.getStates().get(a.awareness.clientID)?.cursor).toEqual(cursor);
    const versionAfterMove = version;

    // Stay completely stationary for 65s (past 2x y-protocols 30s outdatedTimeout).
    await vi.advanceTimersByTimeAsync(65_000);
    expect(version).toBe(versionAfterMove);
    expect(b.awareness.getStates().get(a.awareness.clientID)?.cursor).toEqual(cursor);

    // Also prove a peer evicted by a local timeout recovers on the next same-clock snapshot.
    const metaA = b.awareness.meta.get(a.awareness.clientID);
    if (metaA) metaA.lastUpdated = Date.now() - 40_000;
    await vi.advanceTimersByTimeAsync(3_000);
    // Next heartbeat/poll snapshot restores A at the same clock.
    await vi.advanceTimersByTimeAsync(12_000);
    expect(b.awareness.getStates().get(a.awareness.clientID)?.cursor).toEqual(cursor);

    await a.destroy();
    await b.destroy();
    docA.destroy();
    docB.destroy();
  });
});
