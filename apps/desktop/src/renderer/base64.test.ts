import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64 } from "./base64";

describe("renderer base64", () => {
  it.each(["default", "fallback"])(
    "round-trips only the selected bytes across chunk boundaries with the %s encoder",
    (encoder) => {
      const source = Uint8Array.from({ length: 100_005 }, (_, index) => index % 256);
      const bytes = source.subarray(1, -1);
      if (encoder === "fallback") Object.defineProperty(bytes, "toBase64", { value: undefined });
      const encoded = bytesToBase64(bytes);
      expect(encoded).toBe(Buffer.from(bytes).toString("base64"));
      expect(base64ToBytes(encoded)).toEqual(bytes);
    },
  );

  it("rejects malformed input instead of returning partial recovery bytes", () => {
    expect(() => base64ToBytes("YQ==!")).toThrow(
      expect.objectContaining({ name: "InvalidCharacterError" }),
    );
  });
});
