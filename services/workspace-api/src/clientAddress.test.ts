import { describe, expect, it } from "vitest";
import { authClientAddress, sanitizeAuthHeaders, trustedAuthProxies } from "./clientAddress";

describe("auth client address", () => {
  const trusted = trustedAuthProxies("172.30.42.2,127.0.0.1");
  it("walks verified forwarding chains from the nearest hop", () => {
    expect(
      authClientAddress("::ffff:172.30.42.2", "198.51.100.8, 203.0.113.4, 127.0.0.1", trusted),
    ).toBe("203.0.113.4");
  });
  it("refuses invalid proxy data", () => {
    expect(authClientAddress("172.30.42.2", "203.0.113.4, garbage", trusted)).toBe("172.30.42.2");
  });
  it("overwrites a forged server-owned header", () => {
    const headers = {
      "x-dohc-auth-client-ip": "203.0.113.8",
      "x-forwarded-for": "203.0.113.9",
      "cf-connecting-ip": "203.0.113.10",
      "x-forwarded-proto": "https",
    };
    sanitizeAuthHeaders(headers, "192.0.2.7", trusted);
    expect(headers).toEqual({ "x-dohc-auth-client-ip": "192.0.2.7" });
  });
  it("rejects broad trust", () => {
    expect(() => trustedAuthProxies("10.0.0.0/8")).toThrow("exact proxy IP addresses");
  });
});
