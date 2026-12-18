import { describe, expect, it } from "vitest";
import {
  HOST_CONTROL_IDENTIFIER_MAX_BYTES,
  HOST_MODE_VALUES,
  parseHostControlIdentifier,
  parseHostMode,
} from "./hostControl.js";

describe("host-control shared contract", () => {
  it("accepts only the two host modes", () => {
    expect(HOST_MODE_VALUES).toEqual(["device", "service"]);
    expect(parseHostMode("device")).toBe("device");
    expect(parseHostMode("service")).toBe("service");
    for (const value of [undefined, null, "", "Device", "local", 1]) {
      expect(() => parseHostMode(value)).toThrow();
    }
  });

  it("validates identifiers by UTF-8 bytes and well-formed text", () => {
    expect(HOST_CONTROL_IDENTIFIER_MAX_BYTES).toBe(1_024);
    expect(parseHostControlIdentifier("a")).toBe("a");
    expect(parseHostControlIdentifier("a".repeat(1_024))).toHaveLength(1_024);
    expect(parseHostControlIdentifier("😀")).toBe("😀");
    expect(() => parseHostControlIdentifier("")).toThrow();
    expect(() => parseHostControlIdentifier("a".repeat(1_025))).toThrow();
    expect(() => parseHostControlIdentifier("é".repeat(513))).toThrow();
    expect(() => parseHostControlIdentifier("a\u0000b")).toThrow(/control/);
    expect(() => parseHostControlIdentifier("a\u001fb")).toThrow(/control/);
    expect(() => parseHostControlIdentifier("a\u007fb")).toThrow(/control/);
    expect(() => parseHostControlIdentifier("\ud800")).toThrow(/UTF-16/);
    expect(() => parseHostControlIdentifier("\udc00")).toThrow(/UTF-16/);
  });
});
