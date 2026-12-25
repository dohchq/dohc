import { describe, expect, it } from "vitest";
import { CliWaiters } from "./cliWaiters";

function fixture(limit = 2) {
  const listeners = new Set<() => void>();
  const waiters = new CliWaiters("Chat", limit);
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
const ready = (batch: typeof empty) => batch.messages.length > 0;

describe("CLI waits", () => {
  it("wakes on a write, including a write during the first query", async () => {
    const f = fixture();
    let release!: (value: typeof empty) => void;
    const queried = Promise.withResolvers<void>();
    let calls = 0;
    const pending = f.waiters.wait({
      subscribe: f.subscribe,
      empty,
      timeoutMs: 25_000,
      ready,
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

  it("bounds waits and releases the slot on cancellation", async () => {
    const f = fixture(1);
    const controller = new AbortController();
    let stopped: AbortSignal | undefined;
    const pending = f.waiters.wait({
      subscribe: f.subscribe,
      query: async (signal) => {
        stopped = signal;
        return empty;
      },
      empty,
      timeoutMs: 25_000,
      ready,
      signal: controller.signal,
    });
    await expect(
      f.waiters.wait({
        subscribe: f.subscribe,
        query: async () => empty,
        empty,
        timeoutMs: 25_000,
        ready,
      }),
    ).rejects.toThrow("Too many");
    const rejected = expect(pending).rejects.toThrow();
    controller.abort();
    await rejected;
    expect(stopped?.aborted).toBe(true);
    expect(
      await f.waiters.wait({
        subscribe: f.subscribe,
        query: async () => ({ messages: ["message"], cursor: "next" }),
        empty,
        timeoutMs: 25_000,
        ready,
      }),
    ).toMatchObject({ messages: ["message"] });
  });
});
