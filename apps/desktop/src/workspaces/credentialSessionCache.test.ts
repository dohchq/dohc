import { describe, expect, it, vi } from "vitest";
import { CredentialSessionCache } from "./credentialSessionCache";
import { deferred } from "../testing/deferred";

describe("CredentialSessionCache", () => {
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
