import { describe, expect, it } from "vitest";
import vectors from "./liveObjectBinding.vectors.json";
import { parseLiveObjectBinding } from "./liveObjectBinding.js";

describe("LiveObjectBinding shared vectors", () => {
  for (const row of vectors.accepted) {
    it(`accepts and normalizes: ${row.name}`, () => {
      const parsed = parseLiveObjectBinding(row.input);
      expect(parsed).toEqual(row.normalized);
      expect(parsed).not.toBe(row.input);
      expect(parsed.selectorPaths).not.toBe(row.input.selectorPaths);
    });
  }

  for (const row of vectors.refused) {
    it(`refuses: ${row.name}`, () => {
      expect(() => parseLiveObjectBinding(row.input)).toThrow(TypeError);
    });
  }
});
