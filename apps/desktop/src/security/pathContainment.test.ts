import { join, posix } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  isInside,
  isInsideOrUnknown,
  isInsideOrUnknownSync,
  type ContainmentStat,
} from "./pathContainment";
import { fakeFolderStat, folderIdentities, shortNamePairs } from "../testing/containmentCases";

const root = join(process.cwd(), "containment-root");

describe.each(["sync", "async"] as const)("isInsideOrUnknown (%s)", (mode) => {
  const check = (parent: string, child: string, statPath: ContainmentStat) =>
    mode === "sync"
      ? isInsideOrUnknownSync(parent, child, statPath, posix)
      : isInsideOrUnknown(parent, child, async (value, options) =>
          statPath(value.replaceAll("\\", "/"), options),
        );

  it("accepts folded containment only when the ancestor has the same identity", async () => {
    const statPath = vi.fn<ContainmentStat>(() => ({ dev: 2n, ino: 9007199254740993n }));
    expect(await check("/work/Work/A/", "/work/work/A/sub/file", statPath)).toBe(true);
    expect(statPath.mock.calls).toEqual([
      ["/work/Work/A/", { bigint: true }],
      ["/work/work/A", { bigint: true }],
    ]);
  });

  describe.each(shortNamePairs(root, "LongFolderName"))("$name", ({ parent, child }) => {
    it.each(folderIdentities)("decides containment for $name", async ({ identity }) => {
      const statPath = vi.fn<ContainmentStat>(
        fakeFolderStat(identity, parent, { dev: 2n, ino: 3n }, { dev: 2n, ino: 4n }),
      );
      const result =
        mode === "sync"
          ? isInsideOrUnknownSync(parent, join(child, "file"), statPath)
          : await isInsideOrUnknown(parent, join(child, "file"), async (value, options) =>
              statPath(value, options),
            );
      expect(result).toBe(identity !== "different");
      expect(statPath).toHaveBeenCalledWith(parent, { bigint: true });
      if (identity !== "unavailable")
        expect(statPath).toHaveBeenCalledWith(child, { bigint: true });
    });
  });
});

describe("isInside", () => {
  it("rejects the parent of the root, siblings, and unrelated paths", () => {
    expect(isInside(root, join(root, ".."))).toBe(false);
    expect(isInside(root, join(root, "..", "sibling"))).toBe(false);
    expect(isInside(join(root, "a"), join(root, "b"))).toBe(false);
  });

  it("counts a child under a '..'-prefixed NAME as inside — '..' must be a whole segment", () => {
    expect(isInside(root, join(root, "..cache"))).toBe(true);
    expect(isInside(root, join(root, "..cache", "server.mjs"))).toBe(true);
  });

  it("rejects a case-distinct POSIX sibling", () => {
    expect(isInside("/work/WS", "/work/ws/file")).toBe(false);
    expect(isInside("/work/WS", "/work/WS/file")).toBe(true);
  });
});
