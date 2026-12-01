import { describe, expect, it } from "vitest";
import { nextKeptPinnedApps, type KeptPinnedApps } from "./keptPinnedApps";

const pinned = ["a", "b", "c", "d"];
const empty: KeptPinnedApps = { versionId: "main", order: [], leastRecentFirst: [] };

function visit(
  shown: (string | null)[],
  input: Partial<Parameters<typeof nextKeptPinnedApps>[1]> = {},
) {
  return shown.reduce<KeptPinnedApps>(
    (kept, root) =>
      nextKeptPinnedApps(kept, {
        versionId: "main",
        shown: root,
        pinned,
        keptTabs: 0,
        notApps: new Set(),
        ...input,
      }),
    empty,
  );
}

describe("nextKeptPinnedApps", () => {
  it("keeps shown apps in first-shown order while recency changes", () => {
    const kept = visit(["a", null, "b", "a", null]);
    expect(kept.order).toEqual(["a", "b"]);
    expect(kept.leastRecentFirst).toEqual(["b", "a"]);
  });

  it("drops the least recently shown app past three, never the shown one", () => {
    const kept = visit(["a", "b", "c", "a", "d"]);
    expect(kept.order).toEqual(["a", "c", "d"]);
  });

  it("leaves room in the window's app views for open app tabs", () => {
    expect(visit(["a", "b", "c"], { keptTabs: 5 }).order).toEqual(["b", "c"]);
    expect(visit(["a", "b"], { keptTabs: 7 }).order).toEqual(["b"]);
    expect(visit(["a", null], { keptTabs: 8 }).order).toEqual([]);
  });

  it("drops a hidden app once unpinned or once it runs no app view", () => {
    const kept = visit(["a", "b", "c"]);
    const next = (input: Partial<Parameters<typeof nextKeptPinnedApps>[1]>) =>
      nextKeptPinnedApps(kept, {
        versionId: "main",
        shown: "c",
        pinned,
        keptTabs: 0,
        notApps: new Set(),
        ...input,
      }).order;
    expect(next({ pinned: ["b", "c"] })).toEqual(["b", "c"]);
    expect(next({ notApps: new Set(["a", "c"]) })).toEqual(["b", "c"]);
  });

  it("keeps only the shown app when the version changes", () => {
    const kept = nextKeptPinnedApps(visit(["a", "b"]), {
      versionId: "v1",
      shown: "b",
      pinned,
      keptTabs: 0,
      notApps: new Set(),
    });
    expect(kept).toEqual({ versionId: "v1", order: ["b"], leastRecentFirst: ["b"] });
  });

  it("keeps a held pinned app mounted across visits to three other pinned apps until unpinned", () => {
    const kept = visit(["a", "b", "c", "d"], { hold: "a" });
    expect(kept.order).toEqual(["a", "c", "d"]);

    const whenTabsFull = nextKeptPinnedApps(kept, {
      versionId: "main",
      shown: "d",
      pinned,
      keptTabs: 8,
      notApps: new Set(["a"]),
      hold: "a",
    });
    expect(whenTabsFull.order).toEqual(["a", "d"]);

    const whenUnpinned = nextKeptPinnedApps(whenTabsFull, {
      versionId: "main",
      shown: "d",
      pinned: ["b", "c", "d"],
      keptTabs: 0,
      notApps: new Set(),
      hold: "a",
    });
    expect(whenUnpinned.order).toEqual(["d"]);
  });
});
