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
