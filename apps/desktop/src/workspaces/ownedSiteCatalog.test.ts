import { describe, expect, it } from "vitest";
import { createOwnedWorkspaceReadPort } from "./ownedWorkspaceReadPort";
import { createOwnedSiteCatalog } from "./ownedSiteCatalog";
import { createTestScratch, writeTestFile } from "./testTemp";

describe("owned site catalog", () => {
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
