import { describe, expect, it } from "vitest";
import { clientAddress } from "@dohc/service-http";
import { loadShareWebConfig } from "./config";

function trusted(value = "127.0.0.1"): ReadonlySet<string> {
  return loadShareWebConfig({
    NODE_ENV: "test",
    DOHC_SHARE_WEB_RELAY_URL: "http://relay.test",
    DOHC_SHARE_WEB_PUBLIC_RELAY_URL: "https://relay.test",
    DOHC_SHARE_WEB_PUBLIC_HOSTS: "share.test",
    DOHC_SHARE_WEB_TRUSTED_PROXIES: value,
  }).trustedProxies;
}

describe("share-web client addresses", () => {
  it("keeps distinct forwarded clients behind an IPv4-mapped trusted socket", () => {
    const proxies = trusted();
    expect(
      ["198.51.100.1", "198.51.100.2"].map((client) =>
        clientAddress("::ffff:127.0.0.1", client, proxies),
      ),
    ).toEqual(["198.51.100.1", "198.51.100.2"]);
  });

  it.each(["198.51.100.1", "::ffff:198.51.100.1", "2001:0DB8:0:0:0:0:0:3"])(
    "ignores spoofed forwarding from untrusted peer %s",
    (peer) => {
      expect(clientAddress(peer, "127.0.0.1, 203.0.113.8", trusted())).toBe(
        peer.includes("198.51.100.1") ? "198.51.100.1" : "2001:db8::3",
      );
    },
  );

  it.each(["203.0.113.1", "203.0.113.1, 198.51.100.1", "invalid-prefix, 198.51.100.1"])(
    "ignores untrusted prefixes before the client in %s",
    (prefix) => {
      expect(
        clientAddress(
          "127.0.0.1",
          `${prefix}, 198.51.100.2, 10.0.0.2`,
          trusted("127.0.0.1,10.0.0.2"),
        ),
      ).toBe("198.51.100.2");
    },
  );

  it.each([undefined, "not-an-ip", "fe80::1%eth0"])(
    "cannot obtain authority from forwarding without an IP socket: %j",
    (peer) => {
      expect(clientAddress(peer, "198.51.100.1", trusted())).toBe("unknown");
    },
  );
});
