import { describe, expect, it } from "vitest";
import { buildSyncCode, parseSyncCode } from "./syncCode";

describe("syncCode", () => {
  it("accepts workspace IDs up to 200 characters on input and output", () => {
    const relayUrl = "https://relay.test";
    const workspaceId = "a".repeat(200);
    const code = buildSyncCode({ workspaceId, relayUrl });
    expect(parseSyncCode(code)).toEqual({ workspaceId, relayUrl });
    for (const invalid of [workspaceId + "a", "Upper", "-leading", "with space"]) {
      expect(parseSyncCode(`dohc-sync:${invalid}:${relayUrl}`)).toBeNull();
      expect(() => buildSyncCode({ workspaceId: invalid, relayUrl })).toThrow(/Workspace id/);
    }
  });

  // Security gate: a pasted code is untrusted input and the
  // built code is copyable/screenshot-readable. Credentials, query strings,
  // and fragments must never ride a relay URL — on input or output.
  it("rejects relay URLs carrying credentials, query strings, or fragments", () => {
    expect(parseSyncCode("dohc-sync:ws:https://user:pass@relay.test")).toBeNull();
    expect(parseSyncCode("dohc-sync:ws:https://user@relay.test")).toBeNull();
    expect(parseSyncCode("dohc-sync:ws:https://relay.test?token=secret")).toBeNull();
    expect(parseSyncCode("dohc-sync:ws:https://relay.test#fragment")).toBeNull();

    expect(() =>
      buildSyncCode({ workspaceId: "ws", relayUrl: "https://user:pass@relay.test" }),
    ).toThrow();
    expect(() =>
      buildSyncCode({ workspaceId: "ws", relayUrl: "https://relay.test?token=secret" }),
    ).toThrow();
    expect(() =>
      buildSyncCode({ workspaceId: "ws", relayUrl: "https://relay.test#fragment" }),
    ).toThrow();
  });
});

describe("shareCode", () => {
  const SHARE_ID = "0f6a2d1c-9d51-4a7e-8f75-1234567890ab";

  it("rejects malformed share codes and secret-bearing relay URLs", async () => {
    const { buildShareCode, parseShareCode } = await import("./syncCode");
    expect(parseShareCode("dohc-sync:ws:http://relay.test")).toBeNull();
    expect(parseShareCode("dohc-share:")).toBeNull();
    expect(parseShareCode("dohc-share:UPPER:http://relay.test")).toBeNull();
    expect(parseShareCode(`dohc-share:${SHARE_ID}:file:///etc`)).toBeNull();
    expect(parseShareCode(`dohc-share:${SHARE_ID}:https://user:pass@relay.test`)).toBeNull();
    expect(parseShareCode(`dohc-share:${SHARE_ID}:https://relay.test?token=x`)).toBeNull();
    expect(() => buildShareCode({ shareId: "has:colon", relayUrl: "http://x.test" })).toThrow();
    expect(() =>
      buildShareCode({ shareId: SHARE_ID, relayUrl: "https://relay.test#fragment" }),
    ).toThrow();
  });
});
