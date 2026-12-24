import { describe, expect, it, vi } from "vitest";
import {
  DEVICE_CLIENT_ID,
  startDeviceSignIn,
  waitForDeviceToken,
  type DeviceSignIn,
} from "./deviceFlow";
import { deferred, testServer, type Answer } from "./testServer";

const CODE = {
  device_code: "dev-1",
  user_code: "ABCD2345",
  verification_uri: "https://elsewhere.example/device",
  verification_uri_complete: "https://elsewhere.example/device?user_code=ABCD2345",
  expires_in: 600,
  interval: 3,
};
const pending = {
  status: 400,
  body: { error: "authorization_pending", error_description: "pending" },
} as const;

function runtime(server: ReturnType<typeof testServer>, clock = { now: 0 }) {
  const waits: number[] = [];
  return {
    waits,
    clock,
    fetch: server.fetch,
    signal: new AbortController().signal,
    now: () => clock.now,
    sleep: async (ms: number) => {
      waits.push(ms);
      clock.now += ms;
    },
  };
}

const start: DeviceSignIn = {
  deviceCode: "dev-1",
  userCode: "ABCD2345",
  approvalUrl: "",
  intervalMs: 3000,
  expiresAtMs: 600_000,
};

describe("starting a device sign-in", () => {
  it("asks for a code and opens the typed server's own approval page", async () => {
    const server = testServer();
    server.on("POST", "/api/auth/device/code", { status: 200, body: CODE });
    const started = await startDeviceSignIn(server.origin, runtime(server));
    expect(started).toEqual({
      deviceCode: "dev-1",
      userCode: "ABCD2345",
      approvalUrl: "https://dohc.example.com/device?user_code=ABCD2345",
      intervalMs: 5000,
      expiresAtMs: 600_000,
    });
    expect(server.calls[0]!.body).toEqual({ client_id: DEVICE_CLIENT_ID });
  });

  it("polls no faster than every 5 seconds, whatever the server asks", async () => {
    for (const [interval, ms] of [
      [1, 5000],
      [3, 5000],
      [10, 10_000],
    ] as const) {
      const server = testServer();
      server.on("POST", "/api/auth/device/code", { status: 200, body: { ...CODE, interval } });
      expect((await startDeviceSignIn(server.origin, runtime(server))).intervalMs).toBe(ms);
    }
  });
});

describe("polling for the token", () => {
  function poll(...answers: Answer[]) {
    const server = testServer();
    server.on("POST", "/api/auth/device/token", ...answers);
    const run = { ...runtime(server), userAgent: "dohc-phone (iPhone)" };
    return { server, run, outcome: waitForDeviceToken(server.origin, start, run) };
  }

  it("waits the server's interval while approval is pending, then takes the token", async () => {
    const { server, run, outcome } = poll(pending, pending, {
      status: 200,
      body: { access_token: "session-token", token_type: "Bearer" },
    });
    expect(await outcome).toEqual({ kind: "token", token: "session-token" });
    expect(run.waits).toEqual([3000, 3000, 3000]);
    expect(server.calls[0]!.body).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "dev-1",
      client_id: DEVICE_CLIENT_ID,
    });
    expect(server.calls[0]!.headers).toMatchObject({ "user-agent": "dohc-phone (iPhone)" });
  });

  it("adds 5 seconds to the interval on each slow_down", async () => {
    const slowDown = { status: 400, body: { error: "slow_down" } };
    const { run, outcome } = poll(slowDown, slowDown, pending, {
      status: 200,
      body: { access_token: "t" },
    });
    await outcome;
    expect(run.waits).toEqual([3000, 8000, 13000, 13000]);
  });

  it("keeps one approval through a network drop and a busy server, respecting slow_down", async () => {
    const server = testServer();
    server.on(
      "POST",
      "/api/auth/device/token",
      { status: 400, body: { error: "slow_down" } },
      "offline",
      { status: 502 },
      pending,
      { status: 200, body: { access_token: "ok" } },
    );
    const run = runtime(server);
    const reconnecting = vi.fn();
    expect(await waitForDeviceToken(server.origin, start, { ...run, reconnecting })).toEqual({
      kind: "token",
      token: "ok",
    });
    expect(run.waits).toEqual([3000, 8000, 16000, 30000, 8000]);
    expect(reconnecting.mock.calls).toEqual([[true], [false]]);
  });

  it("never polls past expiry or retries an approval the server no longer has", async () => {
    const server = testServer();
    server.on("POST", "/api/auth/device/token", "offline");
    const run = runtime(server);
    expect(await waitForDeviceToken(server.origin, { ...start, expiresAtMs: 5000 }, run)).toEqual({
      kind: "expired",
    });
    expect(server.calls).toHaveLength(1);
    expect(run.clock.now).toBe(5000);
    const lost = poll("offline", { status: 400, body: { error: "invalid_grant" } });
    expect(await lost.outcome).toEqual({ kind: "expired" });
    expect(lost.server.calls).toHaveLength(2);
  });

  it("stops when the person denies the code", async () => {
    expect(await poll(pending, { status: 400, body: { error: "access_denied" } }).outcome).toEqual({
      kind: "denied",
    });
  });

  it("returns a token that arrives after a cancel, and never aborts that request", async () => {
    const server = testServer();
    const held = deferred<Answer>();
    server.on("POST", "/api/auth/device/token", () => held.promise);
    const cancel = new AbortController();
    const run = { ...runtime(server), signal: cancel.signal };
    const outcome = waitForDeviceToken(server.origin, start, run);
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    cancel.abort();
    expect(server.calls[0]!.signal.aborted).toBe(false);
    held.resolve({ status: 200, body: { access_token: "late" } });
    expect(await outcome).toEqual({ kind: "token", token: "late" });
  });
});
