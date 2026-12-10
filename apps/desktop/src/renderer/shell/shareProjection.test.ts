import { describe, expect, it } from "vitest";
import {
  goneMountProjections,
  shareRefreshSummary,
  shareUnmountProjection,
} from "./shareProjection";

describe("share unmount projection", () => {
  it("reprojects like a folder delete when the folder went", () => {
    expect(
      shareUnmountProjection({
        shareId: "share-1",
        label: "alex",
        folderLeft: false,
      }),
    ).toEqual([
      {
        id: "unmount-share-1",
        kind: "delete-folder",
        path: "shared-with-me/alex",
      },
    ]);
  });

  it("skips a vanished mount whose folder stayed, whichever surface removed it", () => {
    const previous = [
      { shareId: "s-gone", label: "alex" },
      { shareId: "s-left", label: "sam" },
      { shareId: "s-stays", label: "kim" },
    ];
    const next = [{ shareId: "s-stays" }];
    const foldersLeftBehind = new Set(["s-left"]);

    expect(
      goneMountProjections({ previous, next, foldersLeftBehind }),
      "projecting a delete for a mount whose folder is still there",
    ).toEqual([
      {
        id: "unmount-s-gone",
        kind: "delete-folder",
        path: "shared-with-me/alex",
      },
    ]);
    expect(foldersLeftBehind.has("s-left")).toBe(false);
  });
});

describe("share refresh summary", () => {
  const row = (over: Partial<{ label: string; status: string; changedPaths: number }>) =>
    ({
      label: "alex",
      status: "updated" as const,
      changedPaths: 0,
      ...over,
    }) as Parameters<typeof shareRefreshSummary>[0][number];

  it("states damage and how to fix it, alongside the refresh result", () => {
    const summary = shareRefreshSummary([
      row({ label: "kim", changedPaths: 2 }),
      row({ label: "alex", status: "damaged" }),
    ]);
    expect(summary).toContain("Refreshed 1 of 2 shares. 2 files updated.");
    expect(summary, "the summary replaces the damage notice and the fix is lost").toContain(
      "dohc cannot read what alex grants. Remove it and add the share again.",
    );
    expect(summary).not.toContain("grant.");
  });

  it("says no share refreshed instead of counting none", () => {
    expect(shareRefreshSummary([row({ status: "failed" })])).toBe(
      "dohc could not refresh 1 share.",
    );
    expect(
      shareRefreshSummary([
        row({ label: "kim", status: "failed" }),
        row({ label: "sam", status: "failed" }),
        row({ label: "alex", status: "damaged" }),
      ]),
    ).toBe(
      "dohc could not refresh 3 shares. dohc cannot read what alex grants. Remove it and add the share again.",
    );
  });
});
