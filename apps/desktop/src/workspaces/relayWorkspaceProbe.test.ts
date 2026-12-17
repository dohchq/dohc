import { describe, expect, it } from "vitest";
import {
  RelayUnauthorizedError,
  RelayWorkspaceUnavailableError,
} from "@dohc/workspace-contracts/relay";
import { fetchRelayKeyEnvelope } from "./relayWorkspaceProbe";

describe("fetchRelayKeyEnvelope", () => {
  const relay = (response: () => Response) => ({
    baseUrl: "https://relay.example.test",
    token: "session-token",
    fetch: (async () => response()) as typeof fetch,
  });

  it("returns the envelope JSON on 200", async () => {
    const result = await fetchRelayKeyEnvelope({
      workspaceId: "ws-1",
      relay: relay(() => new Response('{"format":"dohc-key-envelope-v1"}', { status: 200 })),
    });
    expect(result).toBe('{"format":"dohc-key-envelope-v1"}');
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
