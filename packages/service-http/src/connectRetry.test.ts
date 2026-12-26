import { describe, expect, it } from "vitest";
import { withConnectRetry } from "./connectRetry";

function connectError(code: string): TypeError {
  const cause = Object.assign(new Error(code), { code });
  return new TypeError("fetch failed", { cause });
}

describe("withConnectRetry", () => {
  it("retries pre-connect failures until the upstream answers", async () => {
    let attempts = 0;
    const retrying = withConnectRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) throw connectError("ECONNREFUSED");
        return new Response("ok", { status: 200 });
      },
      { timeoutMs: 2_000, intervalMs: 5 },
    );

    const response = await retrying("http://sync-relay:1788/ready");
    expect(response.status).toBe(200);
    expect(attempts).toBe(3);
  });

  it("lets cancellation interrupt a synchronous failure with no retry delay", async () => {
    const controller = new AbortController();
    const failure = connectError("ECONNREFUSED");
    let attempts = 0;
    const retrying = withConnectRetry(
      () => {
        attempts++;
        if (attempts === 1) queueMicrotask(() => controller.abort());
        throw failure;
      },
      { intervalMs: 0, timeoutMs: 100 },
    );
    await expect(retrying("https://example.test", { signal: controller.signal })).rejects.toBe(
      failure,
    );
    expect(attempts).toBe(1);
  });

  it("never retries HTTP error responses or post-connect socket errors", async () => {
    let statusAttempts = 0;
    const retryingStatus = withConnectRetry(
      async () => {
        statusAttempts += 1;
        return new Response("bad gateway", { status: 502 });
      },
      { timeoutMs: 2_000, intervalMs: 5 },
    );
    expect((await retryingStatus("http://sync-relay:1788/ready")).status).toBe(502);
    expect(statusAttempts).toBe(1);

    let resetAttempts = 0;
    const retryingReset = withConnectRetry(
      async () => {
        resetAttempts += 1;
        throw connectError("ECONNRESET");
      },
      { timeoutMs: 2_000, intervalMs: 5 },
    );
    await expect(retryingReset("http://sync-relay:1788/ready")).rejects.toThrow("fetch failed");
    expect(resetAttempts).toBe(1);
  });
});
