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

const bytes = (byteLength: number) => ({ sha256: "a".repeat(64), byteLength });

describe("momentDiffSides", () => {
  it("keeps the readable preimage when text became binary", () => {
    const sides = momentDiffSides({
      ...base,
      beforeText: "the old words\n",
      afterText: null,
      afterBinary: bytes(2048),
    });

    expect(
      sides.before,
      "key the page on one record-level kind -> `before` is dropped and the only readable thing this moment has disappears.",
    ).toBe("the old words\n");
    expect(sides.after).toBeUndefined();
    expect(sides.afterIsBinary).toBe(true);
    expect(sides.beforeIsBinary).toBe(false);
    expect(sides.bytesOnly).toBe(false);
    // The file existed as text, so restoring returns it, not removes it.
    expect(sides.createdFile).toBe(false);
  });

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
