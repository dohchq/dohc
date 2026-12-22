import { describe, expect, it } from "vitest";
import {
  RelayClaimRefusedError,
  RelayUnauthorizedError,
  RelayUnreachableError,
  RelayWorkspaceUnavailableError,
} from "@dohc/workspace-contracts/relay";
import {
  assertServerKeepsWorkspace,
  fetchRelayKeyEnvelope,
  probeRelayWorkspace,
} from "./relayWorkspaceProbe";

describe("assertServerKeepsWorkspace", () => {
  const ask = (fetch: typeof globalThis.fetch, options?: { signal?: AbortSignal }) =>
    assertServerKeepsWorkspace(
      (signal) =>
        probeRelayWorkspace({
          workspaceId: "ws-1",
          relay: { baseUrl: "https://relay.example.test", token: "session-token", fetch },
          signal,
        }),
      { ...options, timeoutMs: 20 },
    );
  // Answers with headers, then never finishes the body.
  const stalls: typeof fetch = async (_url, init) => {
    const signal = init!.signal!;
    signal.throwIfAborted();
    return new Response(
      new ReadableStream({
        start: (body) => signal.addEventListener("abort", () => body.error(signal.reason)),
      }),
    );
  };

  it("refuses only when the server answers that it lacks the workspace", async () => {
    await expect(
      ask(async () => Response.json({ ok: false, code: "not_found" }, { status: 404 })),
    ).rejects.toBeInstanceOf(RelayClaimRefusedError);
    // A proxy's own 404 isn't the server's answer.
    for (const body of [null, "<h1>Not found</h1>", "{}"])
      await expect(ask(async () => new Response(body, { status: 404 }))).rejects.toThrow("(404)");
    await expect(ask(async () => new Response(null, { status: 503 }))).rejects.toThrow("(503)");
    await expect(ask(async () => new Response(null, { status: 401 }))).rejects.toBeInstanceOf(
      RelayUnauthorizedError,
    );
  });

  it("reports a server it can't reach, or one that stalls, as unreachable", async () => {
    await expect(
      ask(async () => {
        throw new TypeError("fetch failed");
      }),
    ).rejects.toBeInstanceOf(RelayUnreachableError);
    await expect(ask(stalls)).rejects.toBeInstanceOf(RelayUnreachableError);
  });

  it("keeps the caller's own cancellation", async () => {
    const reason = new Error("The window changed workspaces.");
    await expect(ask(stalls, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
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
