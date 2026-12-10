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

  it("keeps internal deletion hosts separate from public hosts", () => {
    expect(
      loadShareWebConfig({ ...accountEnvironment, DOHC_SHARE_WEB_INTERNAL_HOSTS: undefined })
        .internalHosts.size,
    ).toBe(0);
    const config = loadShareWebConfig({
      ...accountEnvironment,
      DOHC_SHARE_WEB_INTERNAL_HOSTS: "share-web:1790",
    });
    expect([...config.internalHosts]).toEqual(["share-web:1790"]);
    expect(config.publicHosts.has("share-web:1790")).toBe(false);
    expect(() =>
      loadShareWebConfig({
        ...accountEnvironment,
        DOHC_SHARE_WEB_INTERNAL_HOSTS: "share-web:1790,",
      }),
    ).toThrow(/INTERNAL_HOSTS/);
  });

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

  it("requires the explicit link live profile before accepting a release marker", () => {
    expect(loadShareWebConfig(accountEnvironment).publicEditRelease).toBeUndefined();
    expect(() =>
      loadShareWebConfig({ ...accountEnvironment, DOHC_PUBLIC_EDIT_RELEASE: '{"version":1}' }),
    ).toThrow(/Public Edit release requires/);
    expect(() =>
      loadShareWebConfig({ ...accountEnvironment, DOHC_PUBLIC_EDIT_RELEASE: '{"version":2}' }),
    ).toThrow(/Public Edit release/);
  });

  it("enables account auth only with an explicit upstream and exact HTTPS audience", () => {
    expect(loadShareWebConfig(accountEnvironment).accountAuth).toEqual({
      upstreamUrl: "http://workspace-api:1786",
      publicOrigin: "https://share.example.test",
    });
    const { DOHC_SHARE_WEB_AUTH_URL: _unused, ...viewOnly } = accountEnvironment;
    expect(loadShareWebConfig(viewOnly).accountAuth).toBeUndefined();
  });

  it.each([
    "http://share.example.test",
    "https://share.example.test/",
    "https://Share.example.test",
    "https://other.example.test",
    "null",
  ])("refuses account origin %j", (publicOrigin) => {
    expect(() =>
      loadShareWebConfig({ ...accountEnvironment, DOHC_SHARE_WEB_PUBLIC_ORIGIN: publicOrigin }),
    ).toThrow();
  });

  it.each([
    "https://user:pass@auth.test",
    "http://auth.test/path",
    "http://auth.test?x=1",
    "http://auth.test#fragment",
    "file:///auth",
  ])("refuses account upstream %j", (upstream) => {
    expect(() =>
      loadShareWebConfig({ ...accountEnvironment, DOHC_SHARE_WEB_AUTH_URL: upstream }),
    ).toThrow();
  });

  it.each([
    "proxy.test",
    "127.0.0.0/8",
    "127.0.0.1:80",
    "[::1]",
    "fe80::1%eth0",
    "127.1",
    "2130706433",
    "127.000.0.1",
    "*",
  ])("rejects a trusted proxy that is not an exact IP: %s", (proxy) => {
    expect(() =>
      loadShareWebConfig({ ...accountEnvironment, DOHC_SHARE_WEB_TRUSTED_PROXIES: proxy }),
    ).toThrow(/exact comma-separated peer addresses/u);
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
