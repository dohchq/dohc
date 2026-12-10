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
    await expect(catalog.get({ rootPath: root }, "unowned-site", undefined)).rejects.toThrow(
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

it("matches the old catalog for files, folders, missing paths, nested apps, and configured output", async () => {
  const bodies: Record<string, string> = {
    "portal/dohc.json": JSON.stringify({ type: "app", build: { output: "public/dist" } }),
    "portal/package.json": JSON.stringify({ scripts: { dev: "vite" } }),
    "portal/public/dist/index.html": "<h1>built</h1>",
    "portal/src/readme.txt": "source",
    "portal/child/index.html": "<h1>child</h1>",
    "other/index.html": "<h1>unrelated</h1>",
  };
  for (const [path, body] of Object.entries(bodies)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), body);
  }
  const listing = {
    files: Object.keys(bodies).map((path) => ({ path, kind: "file" as const })),
    folders: [],
  };
  const catalog = catalogWith(listing);
  const { selectListedSitePackage } = await import("../testing/sitePackageTestOracle");
  const old = await catalog.list({ rootPath: root });
  for (const path of [
    "portal",
    "portal/src/readme.txt",
    "portal/src",
    "portal/missing.txt",
    "portal/child/missing",
    "portal/public",
    "missing",
  ]) {
    catalog.prepare.mockClear();
    vi.mocked(catalog.reads.listFiles).mockClear();
    expect(await catalog.get({ rootPath: root }, path, undefined)).toEqual(
      await selectListedSitePackage(path, old),
    );
    expect(catalog.prepare).not.toHaveBeenCalled();
    expect(
      vi.mocked(catalog.reads.listFiles).mock.calls.every(([scope]) => scope?.path !== "."),
    ).toBe(true);
  }
});
it("keeps a root app's complete inventory after bounded discovery and rejects excluded metadata", async () => {
  await writeFile(join(root, "index.html"), "<h1>root</h1>");
  await writeFile(join(root, "note.txt"), "note");
  await writeUnownedSite();
  const listing = {
    files: ["index.html", "note.txt"].map((path) => ({ path, kind: "file" as const })),
    folders: [],
  };
  const catalog = catalogWith(listing);
  const old = await catalog.list({ rootPath: root });
  const { selectListedSitePackage } = await import("../testing/sitePackageTestOracle");
  for (const path of [".", "note.txt", "missing", "unowned-site", ".dohc/private", "./note.txt"]) {
    expect(await catalog.get({ rootPath: root }, path, undefined)).toEqual(
      await selectListedSitePackage(path, old),
    );
  }
});

it("reads declaredCollections on workspace list() and skips them on share views and get()", async () => {
  await mkdir(join(root, "money"));
  await writeFile(join(root, "money/index.tsx"), "export default () => null;");
  await writeFile(
    join(root, "money/app.publish.json"),
    JSON.stringify({
      entryPath: "index.tsx",
      dataset: { kind: "dataset", datasetPath: "accounts/dataset.json", operations: ["list"] },
    }),
  );
  const catalog = catalogWith({
    files: ["money/index.tsx", "money/app.publish.json"].map((path) => ({
      path,
      kind: "file" as const,
    })),
    folders: ["money"],
  });
  const listed = await catalog.list({ rootPath: root });
  expect(listed[0]?.declaredCollections).toEqual({
    datasetPaths: ["accounts/dataset.json"],
    collectionPaths: [],
  });
  const sharedListed = await catalog.list({ rootPath: root, shareView: { shareId: "s-1" } });
  expect(sharedListed[0]?.declaredCollections).toBeUndefined();
  const single = await catalog.get({ rootPath: root }, "money", undefined);
  expect(single?.declaredCollections).toBeUndefined();
  const singleIncluded = await catalog.get({ rootPath: root }, "money", undefined, {
    includeDeclaredCollections: true,
  });
  expect(singleIncluded?.declaredCollections).toEqual({
    datasetPaths: ["accounts/dataset.json"],
    collectionPaths: [],
  });
  const sharedSingleIncluded = await catalog.get(
    { rootPath: root, shareView: { shareId: "s-1" } },
    "money",
    undefined,
    { includeDeclaredCollections: true },
  );
  expect(sharedSingleIncluded?.declaredCollections).toBeUndefined();
});
