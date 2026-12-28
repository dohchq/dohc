import { describe, expect, it } from "vitest";
import { createOwnedWorkspaceReadPort } from "./ownedWorkspaceReadPort";
import { createOwnedWorkspaceReads } from "./ownedWorkspaceReads";
import { createOwnedSiteCatalog } from "./ownedSiteCatalog";
import { createTestScratch, writeTestFile } from "./testTemp";
import { listFiles } from "./workspaceFiles";

describe("owned site catalog", () => {
  it("omits held files and failed mounts from app discovery and source inventories", async () => {
    const rootPath = await createTestScratch("dohc-mounted-site-catalog-");
    const workspace = {
      rootPath,
      workspaceId: "ws",
      shareMounts: [
        { shareId: "a", label: "healthy" },
        { shareId: "b", label: "offline" },
      ],
    };
    for (const path of [
      "local/index.html",
      "shared-with-me/healthy/app/index.html",
      "shared-with-me/healthy/app/held.js",
      "shared-with-me/healthy/held/index.html",
      "shared-with-me/offline/app/index.html",
    ])
      await writeTestFile(rootPath, path, "app");
    const reads = createOwnedWorkspaceReads({
      workspace,
      listFiles: () => listFiles(rootPath),
      lookupFiles: (paths) => listFiles(rootPath, { paths }),
      repairProjection: async (target) => {
        if (target.kind !== "mount" || target.shareId !== "a") throw new Error("offline");
        return new Set(["app/held.js", "held/index.html"]);
      },
    });

    const catalog = createOwnedSiteCatalog({ reads: () => reads });
    expect(
      (await catalog.list(workspace)).map(({ root, sourceFiles }) => ({ root, sourceFiles })),
    ).toEqual([
      { root: "local", sourceFiles: ["local/index.html"] },
      {
        root: "shared-with-me/healthy/app",
        sourceFiles: ["shared-with-me/healthy/app/index.html"],
      },
    ]);
  });

  it("does not list a raw disk site that its owner listing excludes", async () => {
    const rootPath = await createTestScratch("dohc-owned-site-catalog-");
    await writeTestFile(
      rootPath,
      "unowned-site/package.json",
      JSON.stringify({ scripts: { dev: "vite" } }),
    );
    const emptyListing = async () => ({ files: [], folders: [] });
    const reads = createOwnedWorkspaceReadPort({
      hasShareState: false,
      searchSources: [],
      repairProjection: async () => new Set<string>(),
      listFiles: emptyListing,
      lookupFiles: emptyListing,
    });
    const catalog = createOwnedSiteCatalog({ reads: () => reads });

    await expect(catalog.list({ rootPath })).resolves.toEqual([]);
  });
});
