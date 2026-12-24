import { describe, expect, it } from "vitest";
import { parsePublicEditRelease } from "./publicEditRelease";

describe("public Edit release marker", () => {
  it("stays closed when absent and accepts only the supported version", () => {
    expect(parsePublicEditRelease(undefined)).toBeUndefined();
    expect(parsePublicEditRelease({ version: 1 })).toEqual({ version: 1 });
  });
  it.each([{ version: 2 }])("rejects incompatible configuration %j", (value) => {
    expect(() => parsePublicEditRelease(value)).toThrow(/Public Edit release/);
  });
});
