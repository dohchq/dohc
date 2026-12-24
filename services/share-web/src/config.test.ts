import { describe, expect, it } from "vitest";
import { loadShareWebConfig } from "./config";

describe("share-web configuration", () => {
  const accountEnvironment = {
    NODE_ENV: "test",
    DOHC_SHARE_WEB_RELAY_URL: "http://relay:1788",
    DOHC_SHARE_WEB_PUBLIC_RELAY_URL: "https://relay.example.test",
    DOHC_SHARE_WEB_PUBLIC_HOSTS: "share.example.test",
    DOHC_SHARE_WEB_INTERNAL_HOSTS: "share-web:1790",
    DOHC_SHARE_WEB_PUBLIC_ORIGIN: "https://share.example.test",
    DOHC_SHARE_WEB_AUTH_URL: "http://workspace-api:1786",
  };

  it("takes a session seal key of 32 or more characters that is not the relay exchange key", () => {
    const env = { ...accountEnvironment, DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY: "x".repeat(32) };
    expect(loadShareWebConfig(env).sessionSealKey).toBeUndefined();
    expect(
      loadShareWebConfig({ ...env, DOHC_SHARE_WEB_SESSION_SEAL_KEY: "s".repeat(32) })
        .sessionSealKey,
    ).toBe("s".repeat(32));
    expect(() =>
      loadShareWebConfig({ ...env, DOHC_SHARE_WEB_SESSION_SEAL_KEY: "s".repeat(31) }),
    ).toThrow("DOHC_SHARE_WEB_SESSION_SEAL_KEY must be at least 32 characters.");
    expect(() =>
      loadShareWebConfig({ ...env, DOHC_SHARE_WEB_SESSION_SEAL_KEY: "x".repeat(32) }),
    ).toThrow("must differ from DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY");
  });

  it("requires a relay exchange key in production", () => {
    expect(() =>
      loadShareWebConfig({
        NODE_ENV: "production",
        DOHC_SHARE_WEB_RELAY_URL: "https://relay.example.test",
        DOHC_SHARE_WEB_PUBLIC_RELAY_URL: "https://relay.example.test",
        DOHC_SHARE_WEB_PUBLIC_HOSTS: "share.example.test",
      }),
    ).toThrow("DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY must be set outside development/test.");
  });

  it("rejects inexact host lists and production development mode", () => {
    expect(() =>
      loadShareWebConfig({
        NODE_ENV: "test",
        DOHC_SHARE_WEB_RELAY_URL: "https://relay.example.test",
        DOHC_SHARE_WEB_PUBLIC_RELAY_URL: "https://relay.example.test",
        DOHC_SHARE_WEB_PUBLIC_HOSTS: "share.example.test, other.example.test",
      }),
    ).toThrow(/exact comma-separated Host/u);
    expect(() =>
      loadShareWebConfig({
        NODE_ENV: "production",
        DOHC_SHARE_WEB_DEV: "1",
        DOHC_SHARE_WEB_RELAY_URL: "https://relay.example.test",
        DOHC_SHARE_WEB_PUBLIC_RELAY_URL: "https://relay.example.test",
        DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY: "production-relay-exchange-key-at-least-32",
        DOHC_SHARE_WEB_PUBLIC_HOSTS: "share.example.test",
      }),
    ).toThrow(/requires NODE_ENV=development or test/u);
  });
});
