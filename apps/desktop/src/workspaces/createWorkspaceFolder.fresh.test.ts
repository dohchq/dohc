import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceFolderWithFreshness, existingFolderRefusal } from "./createWorkspaceFolder";
import { createTestScratch } from "./testTemp";

// Runs between New workspace's emptiness check and its manifest write, where
// a sync client or another program can change the folder.
let meanwhile: ((rootPath: string) => Promise<void>) | null = null;
vi.mock("./workspaceMetadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workspaceMetadata")>();
  return {
    ...actual,
    resolveWorkspaceMetadataDir: async (rootPath: string, ...rest: [] | [{ create: false }]) => {
      const run = meanwhile;
      meanwhile = null;
      await run?.(rootPath);
      return (
        actual.resolveWorkspaceMetadataDir as (
          path: string,
          ...more: typeof rest
        ) => Promise<string>
      )(rootPath, ...rest);
    },
  };
});

afterEach(() => {
  meanwhile = null;
});

async function create(rootPath: string, newFolderOnly?: boolean, workspaceId?: string) {
  const homeDir = await createTestScratch("dohc-fresh-home-");
  const stateDir = await createTestScratch("dohc-fresh-state-");
  return createWorkspaceFolderWithFreshness({
    rootPath,
    homeDir,
    stateDir,
    kind: "personal",
    computer: { installId: "install-here", label: "This Mac" },
    newFolderOnly,
    workspaceId,
  });
}

describe("New workspace's claim that it made a folder from nothing", () => {
  it("refuses, for Create, a folder that already holds files or a workspace, and writes nothing", async () => {
    const base = await createTestScratch("dohc-fresh-");
    const files = join(base, "Trip");
    await mkdir(files);
    await writeFile(join(files, "package.json"), "{}");
    await expect(create(files, true)).rejects.toMatchObject({
      name: "WorkspaceFolderRefusalError",
      message: existingFolderRefusal("Trip"),
    });
    expect(existsSync(join(files, ".dohc"))).toBe(false);

    const workspace = join(base, "Shop");
    await create(workspace);
    await expect(create(workspace, true)).rejects.toMatchObject({
      message: existingFolderRefusal("Shop"),
    });

    const empty = join(base, "Print fair");
    await mkdir(empty);
    expect((await create(empty, true)).fresh).not.toBeNull();
    expect((await create(join(base, "New"), true)).fresh).not.toBeNull();
  });

  it("does not join into a folder where a file arrived during creation", async () => {
    const root = join(await createTestScratch("dohc-fresh-"), "Trip");
    meanwhile = (rootPath) => writeFile(join(rootPath, "draft.txt"), "Local work");
    await expect(create(root, true, "synced-trip")).rejects.toMatchObject({
      message: existingFolderRefusal("Trip"),
    });
    expect(await readFile(join(root, "draft.txt"), "utf8")).toBe("Local work");
    expect(existsSync(join(root, ".dohc", "manifest.json"))).toBe(false);
  });
});
