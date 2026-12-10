import { expect, it, vi } from "vitest";
import { hashLiveTicketToken, mintLiveTicketToken } from "./liveTicketSecurity.js";

const token = "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f";
const key = Uint8Array.from({ length: 32 }, (_, index) => index);

it("encodes exactly one 32-byte entropy draw as lowercase hex", () => {
  const bytes = Uint8Array.from({ length: 32 }, (_, index) => index + 32);
  const entropy = vi.fn(() => bytes);
  const minted = mintLiveTicketToken(entropy);
  expect(minted).toBe(token);
  expect(entropy).toHaveBeenCalledOnce();
  expect(entropy).toHaveBeenCalledWith(32);
  bytes.fill(0);
  expect(minted).toBe(token);
});

it("matches the domain-separated HMAC over decoded token bytes", () => {
  // Independent .NET HMACSHA256 vector: key bytes 0..31, token bytes 32..63.
  expect(hashLiveTicketToken(token, key)).toBe("FyR9Ep2ThvcRw-y4GvoU2Qk2YwMOa8dj9aL0My0lv5Y");
  expect(hashLiveTicketToken(token, new Uint8Array(32))).not.toBe(hashLiveTicketToken(token, key));
});

it.each([
  token.toUpperCase(),
  ` ${token}`,
  `${token}\n`,
  `0x${token}`,
  token.slice(2),
  "g".repeat(64),
])("refuses a noncanonical token before hashing", (value) => {
  expect(() => hashLiveTicketToken(value, key)).toThrow(TypeError);
  expect(hashLiveTicketToken(token, key)).toBe("FyR9Ep2ThvcRw-y4GvoU2Qk2YwMOa8dj9aL0My0lv5Y");
});
