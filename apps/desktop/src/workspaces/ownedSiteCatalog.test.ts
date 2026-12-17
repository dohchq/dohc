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
  const prepare = vi.spyOn(reads, "prepareSearch");
  return { ...createOwnedSiteCatalog({ reads: () => reads }), prepare, reads };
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

  it("propagates owner preparation failures without falling back to disk", async () => {
    await writeUnownedSite();
    const listFiles = vi.fn(async () => ({ files: [], folders: [] }));
    const catalog = createOwnedSiteCatalog({
      reads: vi.fn(() => ({
        prepareLookup: async () => {
          throw Error("Canonical owner unavailable.");
        },
        prepareSearch: vi.fn(async () => {
          throw new Error("Canonical owner unavailable.");
        }),
        listFiles,
      })),
    });

    await expect(catalog.list({ rootPath: root })).rejects.toThrow("Canonical owner unavailable.");
    await expect(catalog.get({ rootPath: root }, "unowned-site")).rejects.toThrow(
      "Canonical owner unavailable.",
    );
    expect(listFiles).not.toHaveBeenCalled();
  });

  it("uses the prepared owner listing without reading raw workspace files", async () => {
    await writeUnownedSite();
    const listFiles = vi.fn(async () => ({
      files: [{ path: "unowned-site/package.json", kind: "file" as const }],
      folders: ["unowned-site"],
    }));
    const catalog = createOwnedSiteCatalog({
      reads: vi.fn(() => ({
        prepareLookup: async () => {
          throw Error("Canonical owner unavailable.");
        },
        prepareSearch: vi.fn(async () => ({
          listing: { files: [], folders: [] },
          allowPath: () => false,
        })),
        listFiles,
      })),
    });

    await expect(catalog.list({ rootPath: root })).resolves.toEqual([]);
    expect(listFiles).not.toHaveBeenCalled();
  });
});
