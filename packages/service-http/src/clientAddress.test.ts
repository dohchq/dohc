import { describe, expect, it } from "vitest";
import { senderAddressKey } from "./clientAddress";

describe("senderAddressKey", () => {
  it.each([
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"],
  ])("keys %s as %s", (address, key) => {
    expect(senderAddressKey(address)).toBe(key);
  });
});
