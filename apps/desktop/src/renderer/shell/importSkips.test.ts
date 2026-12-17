import { describe, expect, it } from "vitest";
import { importSkipLines } from "./importSkips";

describe("importSkipLines", () => {
  it("shows the end of a long path, and copies it whole", () => {
    const path = `${"deep/".repeat(40)}key.txt`;
    const { lines, details } = importSkipLines(1, [{ path, reason: "link" }]);
    expect(lines).toEqual([`…${path.slice(-79)} is a link. Drop the target file instead.`]);
    expect(details).toEqual([
      ["Skipped", `${path} is a link. Drop the target file instead.`, expect.any(Number)],
    ]);
  });
});

describe("a file too large for a canvas", () => {
  it("names the file's size and the limit, in megabytes", () => {
    const { lines } = importSkipLines(1, [
      { path: "scan.pdf", reason: "too-large-for-canvas", bytes: 23.4 * 1024 * 1024 },
    ]);
    expect(lines).toEqual([
      "scan.pdf is 23.4 MB, and dohc can place or link files up to 10 MB. Make it smaller, then add it.",
    ]);
  });

  it("shows a size that rounds to the limit in bytes", () => {
    const { lines } = importSkipLines(1, [
      { path: "scan.pdf", reason: "too-large-for-canvas", bytes: 10 * 1024 * 1024 + 1 },
    ]);
    expect(lines[0]).toContain(
      "scan.pdf is 10,485,761 bytes, and dohc can place or link files up to 10 MB",
    );
  });
});
