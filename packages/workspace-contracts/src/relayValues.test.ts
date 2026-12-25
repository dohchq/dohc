import { describe, expect, it } from "vitest";
import { canonicalRelayUrl, MAX_RELAY_URL_LENGTH, relayUrlsMatch } from "./relayValues";

describe("relay URL identity", () => {
  it("rejects oversized, secret-bearing, and non-HTTP values", () => {
    for (const value of [
      "x".repeat(MAX_RELAY_URL_LENGTH + 1),
      "https://user:pass@relay.example.test",
      "https://relay.example.test?token=secret",
      "https://relay.example.test#secret",
      "file:///relay",
      "not-a-url",
    ]) {
      expect(canonicalRelayUrl(value)).toBeNull();
    }
  });

  it("matches canonical equivalents and refuses invalid identities", () => {
    expect(relayUrlsMatch("https://Relay.Example.Test///", "https://relay.example.test")).toBe(
      true,
    );
    expect(relayUrlsMatch("https://relay-a.example.test", "https://relay-b.example.test")).toBe(
      false,
    );
    expect(relayUrlsMatch("not-a-url", "not-a-url")).toBe(false);
    expect(relayUrlsMatch("not-a-url", "https://relay.example.test")).toBe(false);
    expect(relayUrlsMatch("https://relay.example.test", "not-a-url")).toBe(false);
  });
});
