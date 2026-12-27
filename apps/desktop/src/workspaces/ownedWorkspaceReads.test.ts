import { describe, expect, it } from "vitest";
import { createOwnedWorkspaceReads } from "./ownedWorkspaceReads";
import { usableShareMountRecord, usableShareMountRecords } from "./shareMounts";
import type { ShareViewFilesTarget } from "./shareViewFiles";

describe("owned workspace search sources", () => {
  it("keeps the single-record verdict and registry order even when damaged rows claim names", () => {
    const first = { shareId: "A", label: "Zulu" };
    const last = { shareId: "a", label: "Alpha" };
    const mounts = [
      first,
      null,
      { shareId: "missing-label" },
      { shareId: "missing-label", label: "valid" },
      { shareId: "other", label: "Team" },
      { shareId: 42, label: "team" },
      { shareId: "duplicate", label: "one" },
      { shareId: "duplicate", label: "two" },
      { shareId: "secret", label: "prod.env" },
      { shareId: "", label: "empty-id" },
      { shareId: "empty-label", label: "" },
      last,
    ];
    const usable = usableShareMountRecords(mounts);
    expect(usable).toEqual([first, last]);
    expect(usable).toEqual(mounts.filter((mount) => usableShareMountRecord(mounts, mount)));
  });

  it("rechecks the registry for each workspace and excludes failed mount prefixes", async () => {
    const shareMounts = [{ shareId: "one", label: "Team" }];
    const repaired: ShareViewFilesTarget[] = [];
    const listFiles = async () => ({
      files: ["local.md", "shared-with-me/Team/file.md"].map((path) => ({
        path,
        kind: "file" as const,
      })),
    });
    const reads = (workspaceId: string) =>
      createOwnedWorkspaceReads({
        workspace: { workspaceId, rootPath: workspaceId, shareMounts },
        listFiles,
        lookupFiles: listFiles,
        repairProjection: async (target) => {
          repaired.push(target);
          throw new Error("repair failed");
        },
      });
    const search = await reads("first").prepareSearch();
    expect(search.allowPath("local.md")).toBe(true);
    expect(search.allowPath("shared-with-me/Team/file.md")).toBe(false);
    shareMounts.push({ shareId: "two", label: "TEAM" });
    await reads("first").prepareLookup();
    shareMounts.shift();
    await reads("second").prepareLookup();
    expect(repaired).toEqual([
      { kind: "mount", workspaceId: "first", shareId: "one" },
      { kind: "mount", workspaceId: "second", shareId: "two" },
    ]);
  });
});
