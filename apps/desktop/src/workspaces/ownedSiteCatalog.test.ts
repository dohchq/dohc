import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspacePathListing } from "../ipc/bridgeContract";
import { createOwnedWorkspaceReadPort } from "./ownedWorkspaceReadPort";
import { matchesFileListingScope } from "@dohc/workspace-contracts/workspace-paths";
import { createOwnedSiteCatalog } from "./ownedSiteCatalog";
import { createTestScratch } from "./testTemp";

let root: string;

beforeEach(async () => {
  root = await createTestScratch("dohc-owned-site-catalog-");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function catalogWith(listing: WorkspacePathListing) {
  const reads = createOwnedWorkspaceReadPort({
    hasShareState: false,
    searchSources: [],
    repairProjection: async () => new Set<string>(),
    listFiles: vi.fn(async (scope) => ({
      ...listing,
      files: listing.files.filter((file) => matchesFileListingScope(file.path, scope)),
    })),
    lookupFiles: vi.fn(async (paths) => ({
      ...listing,
      files: listing.files.filter((file) => paths.includes(file.path)),
    })),
  });
  return createOwnedSiteCatalog({ reads: () => reads });
}

async function writeUnownedSite(): Promise<void> {
  await mkdir(join(root, "unowned-site"), { recursive: true });
  await writeFile(
    join(root, "unowned-site", "package.json"),
    JSON.stringify({ scripts: { dev: "vite" } }),
  );
}

describe("owned site catalog", () => {
  it("does not list a raw disk site that its owner listing excludes", async () => {
    await writeUnownedSite();
    const catalog = catalogWith({ files: [], folders: [] });

    await expect(catalog.list({ rootPath: root })).resolves.toEqual([]);
  });
});
