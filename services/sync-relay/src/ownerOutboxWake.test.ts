import { expect, it, vi } from "vitest";
import { OwnerOutboxWake } from "./ownerOutboxWake.js";
import type { LiveHostRegistration } from "./liveHostRegistration.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((done) => {
      resolve = done;
    }),
    resolve: (value: T) => resolve(value),
  };
}
function registration(id = 1) {
  const lifetime = new AbortController();
  return {
    lifetime,
    value: {
      id,
      invalidated: lifetime.signal,
      binding: {
        workspaceId: "w",
        mainVersionId: "m",
        objectId: `o${id}`,
        lineageClaimId: "a".repeat(64),
        currentPath: "a.md",
        selectorPaths: ["a.md"],
        restoreFenceGeneration: 1,
      },
    } satisfies LiveHostRegistration,
  };
}

it("runs settlement without another edit and retains both wakes received during that settlement", async () => {
  const r = registration(),
    entered = deferred<void>(),
    release = deferred<boolean>(),
    finished = deferred<void>();
  const calls: string[] = [],
    onError = vi.fn();
  const disposed = vi.spyOn(r.lifetime.signal, "removeEventListener");
  let allowed = false;
  const queue = new OwnerOutboxWake({
    canRun: () => allowed,
    onError,
    async run(_registration, kind) {
      calls.push(kind);
      if (calls.length === 1) {
        entered.resolve();
        return release.promise;
      }
      if (calls.length === 3) finished.resolve();
      return false;
    },
  });
  try {
    queue.wake(r.value, "settle");
    await Promise.resolve();
    expect(calls).toEqual([]);
    allowed = true;
    queue.pump();
    await entered.promise;
    for (let i = 0; i < 20; i++) {
      queue.wake(r.value, "settle");
      queue.wake(r.value, "change");
    }
    release.resolve(false);
    await finished.promise;
    expect(calls).toEqual(["settle", "change", "settle"]);
    expect(onError).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce());
    queue.pump();
    await Promise.resolve();
    expect(calls).toHaveLength(3);
  } finally {
    release.resolve(false);
    queue.close();
  }
});
