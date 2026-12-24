import { describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import {
  createCloudSessionEnd,
  SESSION_END_REQUEST_MS,
  SESSION_END_WAIT_MS,
  type CloudSessionEndOptions,
} from "./cloudSessionEnd";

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

  it("says a sign-in with no readable token may still be active, and asks the server nothing", async () => {
    const w = setup();
    const { serverUrl, email } = ANN;
    await w.sessions.end({ serverUrl, email });
    expect(w.fetchImpl).not.toHaveBeenCalled();
    expect(w.options.unconfirmed).toHaveBeenCalledExactlyOnceWith({ serverUrl, email });
  });

  it("says an unknown sign-in may still be active when it couldn't read which one it removed", async () => {
    const w = setup();
    await w.sessions.end("unreadable");
    expect(w.fetchImpl).not.toHaveBeenCalled();
    expect(w.options.unconfirmed).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("doesn't wait for the withdrawal when it has no token to send", async () => {
    const w = setup({ runnersWithdrawn: () => new Promise<void>(() => undefined) });
    void w.sessions.end("unreadable");
    await turn();
    expect(w.options.unconfirmed).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("still ends it when the withdrawal hangs past its limit, or fails", async () => {
    const hung = setup({ runnersWithdrawn: () => new Promise<void>(() => undefined) });
    const ended = hung.sessions.end(ANN);
    await turn();
    expect(hung.fetchImpl).not.toHaveBeenCalled();
    hung.limits.get(SESSION_END_WAIT_MS)!.abort();
    await ended;
    expect(hung.fetchImpl).toHaveBeenCalledOnce();

    const failed = setup({
      runnersWithdrawn: async () => {
        throw new Error("no answer");
      },
    });
    await failed.sessions.end(ANN);
    expect(failed.fetchImpl).toHaveBeenCalledOnce();
    expect(failed.options.unconfirmed).not.toHaveBeenCalled();
  });

  it.each([
    ["can't be reached", async () => Promise.reject(new TypeError("fetch failed"))],
    ["can't confirm it", async () => Response.json({}, { status: 503 })],
    ["is behind a page that answers for it", async () => new Response("<p>Sign in</p>")],
    ["is behind a proxy that refuses", async () => new Response(null, { status: 401 })],
  ])("says the sign-in may still be active when the server %s", async (_name, answer) => {
    const w = setup({ fetch: vi.fn<typeof fetch>(answer) });
    await w.sessions.end(ANN);
    // Never the token, and no second try.
    expect(w.options.unconfirmed).toHaveBeenCalledExactlyOnceWith({
      serverUrl: "https://cloud.test",
      email: "ann@dohc.test",
    });
    expect(w.options.fetch).toHaveBeenCalledOnce();
  });

  it("says so when the server hangs past its limit", async () => {
    const asked = deferred<void>();
    const w = setup({
      fetch: vi.fn<typeof fetch>(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init!.signal!.addEventListener("abort", () => reject(new Error("too slow")));
            asked.resolve();
          }),
      ),
    });
    const ended = w.sessions.end(ANN);
    await asked.promise;
    w.limits.get(SESSION_END_REQUEST_MS)!.abort();
    await ended;
    expect(w.options.unconfirmed).toHaveBeenCalledOnce();
  });

  it("quitting right after Disconnect skips the wait and still ends it", async () => {
    const w = setup({ runnersWithdrawn: () => new Promise<void>(() => undefined) });
    void w.sessions.end(ANN);
    await w.sessions.stop();
    expect(w.fetchImpl).toHaveBeenCalledOnce();
  });
});
