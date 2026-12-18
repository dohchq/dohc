import { describe, expect, it } from "vitest";
import { ChatMessageWaiters } from "./chatMessageWaiters";

function fixture(limit = 2) {
  const listeners = new Set<() => void>();
  const waiters = new ChatMessageWaiters(limit);
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return {
    waiters,
    listeners,
    subscribe,
    write: () => {
      for (const listener of listeners) listener();
    },
  };
}

const empty = { messages: [] as string[], cursor: "cursor" };

describe("chat message waits", () => {
  it("wakes on a write, including a write during the first query", async () => {
    const f = fixture();
    let release!: (value: typeof empty) => void;
    const queried = Promise.withResolvers<void>();
    let calls = 0;
    const pending = f.waiters.wait({
      subscribe: f.subscribe,
      empty,
      timeoutMs: 25_000,
      query: async () => {
        if (++calls === 1) {
          queried.resolve();
          return new Promise<typeof empty>((resolve) => {
            release = resolve;
          });
        }
        return { messages: ["message"], cursor: "next" };
      },
    });
    await queried.promise;
    f.write();
    release(empty);
    expect((await pending).messages).toEqual(["message"]);
    expect(calls).toBe(2);
    expect(f.listeners.size).toBe(0);
  });

  it("releases disconnected and retired workspaces", async () => {
    const f = fixture();
    const controller = new AbortController();
    const pending = f.waiters.wait({
      subscribe: f.subscribe,
      query: async () => empty,
      empty,
      timeoutMs: 25_000,
      signal: controller.signal,
    });
    const rejected = expect(pending).rejects.toThrow("cancelled");
    controller.abort();
    await rejected;
    expect(f.listeners.size).toBe(0);
    expect(f.waiters.size).toBe(0);
  });

  it("bounds waits and releases the slot on cancellation", async () => {
    const f = fixture(1);
    const controller = new AbortController();
    const pending = f.waiters.wait({
      subscribe: f.subscribe,
      query: async () => empty,
      empty,
      timeoutMs: 25_000,
      signal: controller.signal,
    });
    await expect(
      f.waiters.wait({
        subscribe: f.subscribe,
        query: async () => empty,
        empty,
        timeoutMs: 25_000,
      }),
    ).rejects.toThrow("Too many");
    const rejected = expect(pending).rejects.toThrow();
    controller.abort();
    await rejected;
    expect(
      await f.waiters.wait({
        subscribe: f.subscribe,
        query: async () => ({ messages: ["message"], cursor: "next" }),
        empty,
        timeoutMs: 25_000,
      }),
    ).toMatchObject({ messages: ["message"] });
  });

  it("cancels every wait on shutdown", async () => {
    const f = fixture();
    const pending = f.waiters.wait({
      subscribe: f.subscribe,
      query: async () => empty,
      empty,
      timeoutMs: 25_000,
    });
    const rejected = expect(pending).rejects.toThrow("cancelled");
    f.waiters.close();
    await rejected;
    expect(f.listeners.size).toBe(0);
    await expect(
      f.waiters.wait({
        subscribe: f.subscribe,
        query: async () => empty,
        empty,
        timeoutMs: 25_000,
      }),
    ).rejects.toThrow("closed");
  });
});
