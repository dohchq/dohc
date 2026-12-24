import { describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { createCloudSessionEnd, type CloudSessionEndOptions } from "./cloudSessionEnd";

const ANN = { serverUrl: "https://cloud.test", email: "ann@dohc.test", token: "ann-token" };

function setup(over: Partial<CloudSessionEndOptions> = {}) {
  // Each limit ends only when the test says so.
  const limits = new Map<number, AbortController>();
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ success: true }));
  const options = {
    runnersWithdrawn: vi.fn(async () => undefined),
    unconfirmed: vi.fn(),
    log: vi.fn(),
    fetch: fetchImpl,
    timeout: (ms: number) => {
      const limit = new AbortController();
      limits.set(ms, limit);
      return limit.signal;
    },
    ...over,
  };
  return { fetchImpl, options, limits, sessions: createCloudSessionEnd(options) };
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("ending a disconnected computer's sign-in", () => {
  it("ends that one sign-in, after its chat runners are withdrawn", async () => {
    const withdrawn = deferred<void>();
    const w = setup({ runnersWithdrawn: () => withdrawn.promise });
    const ended = w.sessions.end(ANN);
    await turn();
    expect(w.fetchImpl).not.toHaveBeenCalled();
    withdrawn.resolve();
    await ended;
    expect(w.fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "https://cloud.test/api/auth/sign-out",
      expect.objectContaining({
        method: "POST",
        headers: { authorization: "Bearer ann-token" },
        redirect: "error",
        credentials: "omit",
      }),
    );
    expect(w.options.unconfirmed).not.toHaveBeenCalled();
  });

  it("says the sign-in may still be active when a page in front of the server answers for it", async () => {
    const w = setup({
      fetch: vi.fn<typeof fetch>(async () => new Response("<p>Sign in</p>")),
    });
    await w.sessions.end(ANN);
    // Never the token, and no second try.
    expect(w.options.unconfirmed).toHaveBeenCalledExactlyOnceWith({
      serverUrl: "https://cloud.test",
      email: "ann@dohc.test",
    });
    expect(w.options.fetch).toHaveBeenCalledOnce();
  });

  it("quitting right after Disconnect skips the wait and still ends it", async () => {
    const w = setup({ runnersWithdrawn: () => new Promise<void>(() => undefined) });
    void w.sessions.end(ANN);
    await w.sessions.stop();
    expect(w.fetchImpl).toHaveBeenCalledOnce();
  });
});
