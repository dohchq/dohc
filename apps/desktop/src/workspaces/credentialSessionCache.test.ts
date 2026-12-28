import { describe, expect, it, vi } from "vitest";
import { CredentialSessionCache } from "./credentialSessionCache";
import { deferred } from "../testing/deferred";

describe("CredentialSessionCache", () => {
  it("finishes a private save before sign-out, including an uncertain save", async () => {
    const cache = new CredentialSessionCache<string>();
    cache.set("owner");
    const pending = deferred<void>();
    const saving = cache.withAccountHeld(() => pending.promise);
    const adoption = cache.adoptCurrent(async () => "replacement");
    const signOut = cache.afterPublication(async () => cache.clear());
    await Promise.resolve();
    expect(cache.snapshot().credentials).toBe("owner");
    pending.reject(new Error("interrupted"));
    await expect(saving).rejects.toThrow("interrupted");
    await signOut;
    expect(await adoption).toEqual({ current: false });
    expect(cache.snapshot().credentials).toBeNull();
  });

  it("reserves a generation before reading and commits only the newest refresh", async () => {
    const first = deferred<string | null>();
    const second = deferred<string | null>();
    const cache = new CredentialSessionCache<string>();

    const warming = cache.warm(() => first.promise);
    expect(cache.snapshot()).toEqual({ credentials: null, generation: 1 });

    const refreshing = cache.refresh(() => second.promise);
    expect(cache.snapshot()).toEqual({ credentials: null, generation: 2 });

    first.resolve("old-session");
    await warming;
    expect(cache.snapshot()).toEqual({ credentials: null, generation: 2 });

    second.resolve("new-session");
    await refreshing;
    expect(cache.snapshot()).toEqual({
      credentials: "new-session",
      generation: 2,
    });
  });

  it("keeps clear as a signed-out tombstone even when an older read finishes", async () => {
    const pending = deferred<string | null>();
    const load = vi.fn(() => pending.promise);
    const cache = new CredentialSessionCache<string>();

    const warming = cache.warm(load);
    cache.clear();
    pending.resolve("old-session");
    await warming;

    await cache.warm(load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.snapshot()).toEqual({ credentials: null, generation: 2 });
  });

  it("refuses to adopt a store read that crossed a clear", async () => {
    const pending = deferred<string | null>();
    const cache = new CredentialSessionCache<string>();

    const reading = cache.adoptCurrent(() => pending.promise);
    cache.clear();
    pending.resolve("old-session");

    await expect(reading).resolves.toEqual({ current: false });
    expect(cache.snapshot()).toEqual({ credentials: null, generation: 1 });
  });
});
