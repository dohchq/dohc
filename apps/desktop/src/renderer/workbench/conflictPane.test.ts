import { describe, expect, it } from "vitest";
import { CONFLICT_PREVIEW_MAX_CHARS, conflictPreview } from "./conflictPane";

function lines(count: number, lineChars: number): string {
  const line = "x".repeat(lineChars);
  return `${Array.from({ length: count }, () => line).join("\n")}\n`;
}

describe("conflictPreview", () => {
  it("never ends the preview on half a surrogate pair", () => {
    // A cut between the two halves of an astral character leaves a lone high
    // surrogate, which renders as one replacement glyph. One line, so the
    // window has no boundary to fall back to and must cut inside it.
    //
    // The leading "x" pushes every pair onto an odd index, so the window
    // lands inside one. Without the guard the preview would end on the
    // leading half.
    const body = `x${"🌱".repeat(CONFLICT_PREVIEW_MAX_CHARS)}`;
    const preview = conflictPreview(body, 1);
    const lastUnit = preview.text.charCodeAt(preview.text.length - 1);
    expect(lastUnit >= 0xd800 && lastUnit < 0xdc00).toBe(false);
    expect(preview.text).toHaveLength(CONFLICT_PREVIEW_MAX_CHARS - 1);
    expect(preview.text.length + preview.hiddenChars).toBe(body.length);
    expect(preview.text).not.toContain("�");
    expect([...preview.text]).toHaveLength(CONFLICT_PREVIEW_MAX_CHARS / 2);
  });

  it("bounds a 10 MiB side to one window", () => {
    const text = lines(250_000, 41);
    expect(text.length).toBeGreaterThan(10 * 1024 * 1024);
    const preview = conflictPreview(text, 1);
    expect(preview.text.length).toBeLessThanOrEqual(CONFLICT_PREVIEW_MAX_CHARS);
    expect(preview.hiddenChars).toBe(text.length - preview.text.length);
  });
});
