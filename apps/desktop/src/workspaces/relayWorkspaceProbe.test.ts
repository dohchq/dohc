import { describe, expect, it } from "vitest";
import {
  RelayUnauthorizedError,
  RelayUnreachableError,
  RelayWorkspaceUnavailableError,
} from "@dohc/workspace-contracts/relay";
import {
  assertServerKeepsWorkspace,
  fetchRelayKeyEnvelope,
  probeRelayWorkspace,
} from "./relayWorkspaceProbe";
import { retryAfterMs } from "./retryAfter";

describe("assertServerKeepsWorkspace", () => {
  const ask = (fetch: typeof globalThis.fetch) =>
    assertServerKeepsWorkspace(
      (signal) =>
        probeRelayWorkspace({
          workspaceId: "ws-1",
          relay: { baseUrl: "https://relay.example.test", token: "session-token", fetch },
          signal,
        }),
      { timeoutMs: 20 },
    );

  it("refuses only when the server answers that it lacks the workspace", async () => {
    await expect(
      ask(async () => Response.json({ ok: false, code: "not_found" }, { status: 404 })),
    ).rejects.toBeInstanceOf(RelayWorkspaceUnavailableError);
    // A proxy's own 404 isn't the server's answer.
    for (const body of [null, "<h1>Not found</h1>", "{}"])
      await expect(ask(async () => new Response(body, { status: 404 }))).rejects.toThrow("(404)");
    // A gateway's 503 says the server is away. The server's own names why it refused.
    await expect(ask(async () => new Response(null, { status: 503 }))).rejects.toBeInstanceOf(
      RelayUnreachableError,
    );
    const waits = ask(
      async () => new Response(null, { status: 503, headers: { "retry-after": "120" } }),
    );
    expect(retryAfterMs(await waits.catch((error: unknown) => error))).toBe(120_000);
    await expect(
      ask(async () => Response.json({ ok: false, code: "server_busy" }, { status: 503 })),
    ).rejects.toThrow("(503)");
    await expect(ask(async () => new Response(null, { status: 401 }))).rejects.toBeInstanceOf(
      RelayUnauthorizedError,
    );
  });
});

describe("fetchRelayKeyEnvelope", () => {
  const relay = (response: () => Response) => ({
    baseUrl: "https://relay.example.test",
    token: "session-token",
    fetch: (async () => response()) as typeof fetch,
  });

  it("returns null only when 404 reports key_envelope_not_found", async () => {
    await expect(
      fetchRelayKeyEnvelope({
        workspaceId: "ws-1",
        relay: relay(
          () =>
            new Response(JSON.stringify({ ok: false, code: "key_envelope_not_found" }), {
              status: 404,
              headers: { "content-type": "application/json" },
            }),
        ),
      }),
    ).resolves.toBeNull();

    await expect(
      fetchRelayKeyEnvelope({
        workspaceId: "ws-1",
        relay: relay(
          () =>
            new Response(JSON.stringify({ ok: false, code: "not_found" }), {
              status: 404,
              headers: { "content-type": "application/json" },
            }),
        ),
      }),
    ).rejects.toBeInstanceOf(RelayWorkspaceUnavailableError);
  });

  it("fails closed on 401 and oversized responses", async () => {
    await expect(
      fetchRelayKeyEnvelope({
        workspaceId: "ws-1",
        relay: relay(() => new Response("unauthorized", { status: 401 })),
      }),
    ).rejects.toBeInstanceOf(RelayUnauthorizedError);

    await expect(
      fetchRelayKeyEnvelope({
        workspaceId: "ws-1",
        relay: relay(() => new Response("x".repeat(16 * 1024 + 1), { status: 200 })),
      }),
    ).rejects.toThrow();
  });
});
