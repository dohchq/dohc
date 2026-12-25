import { describe, expect, it } from "vitest";
import { momentDiffSides } from "./momentDiffSides";

const base = {
  protected: undefined,
  beforeText: null,
  afterText: null,
  beforeBinary: undefined,
  afterBinary: undefined,
  byteLength: undefined,
} as const;

describe("momentDiffSides", () => {
  it("shows nothing for a protected moment", () => {
    const sides = momentDiffSides({
      ...base,
      protected: true,
      beforeText: "secret\n",
      afterText: "secret two\n",
    });

    expect(sides.before).toBeUndefined();
    expect(sides.after).toBeUndefined();
    expect(sides.bytesOnly).toBe(false);
    expect(sides.createdFile).toBe(false);
  });
});
