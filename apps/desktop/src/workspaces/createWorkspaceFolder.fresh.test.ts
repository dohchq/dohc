import { existsSync } from "node:fs";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceManifest } from "@dohc/workspace-core";
import {
  createWorkspaceFolderWithFreshness,
  existingFolderRefusal,
  FOLDER_CHANGED,
} from "./createWorkspaceFolder";
import { createTestScratch } from "./testTemp";
import { folderIdentity } from "./folderIdentity";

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

const linkType = process.platform === "win32" ? "junction" : "dir";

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
  it("names a folder it created, by that folder's identity", async () => {
    const root = join(await createTestScratch("dohc-fresh-"), "Trip");
    const { workspace, fresh } = await create(root);
    expect(fresh).toEqual({ folder: await folderIdentity(workspace.rootPath) });
  });

  it("names no folder that already held files", async () => {
    const root = join(await createTestScratch("dohc-fresh-"), "Trip");
    await mkdir(root);
    await writeFile(join(root, "package.json"), "{}");
    expect((await create(root)).fresh).toBeNull();
  });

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

  it("never adopts a manifest that arrived while creating the joined copy", async () => {
    const root = join(await createTestScratch("dohc-fresh-"), "Trip");
    const manifest = createWorkspaceManifest({ workspaceId: "existing-trip", kind: "personal" });
    meanwhile = async (rootPath) => {
      await mkdir(join(rootPath, ".dohc"));
      await writeFile(join(rootPath, ".dohc", "manifest.json"), JSON.stringify(manifest));
    };
    await expect(create(root, true, "synced-trip")).rejects.toMatchObject({
      message: existingFolderRefusal("Trip"),
    });
    expect(await readFile(join(root, ".dohc", "manifest.json"), "utf8")).toBe(
      JSON.stringify(manifest),
    );
  });

  it("names no folder that a file arrived in between the check and the manifest", async () => {
    const root = join(await createTestScratch("dohc-fresh-"), "Trip");
    meanwhile = async (rootPath) => {
      await writeFile(join(rootPath, "package.json"), "{}");
    };
    const { workspace, fresh } = await create(root);
    expect(workspace.workspaceId).toBeTruthy();
    expect(fresh).toBeNull();
  });

  it("names no folder whose manifest arrived in between, and keeps that manifest's identity", async () => {
    const root = join(await createTestScratch("dohc-fresh-"), "Trip");
    const manifest = createWorkspaceManifest({ workspaceId: "synced-trip", kind: "personal" });
    meanwhile = async (rootPath) => {
      await mkdir(join(rootPath, ".dohc"), { recursive: true });
      await writeFile(join(rootPath, ".dohc", "manifest.json"), JSON.stringify(manifest));
    };
    const { workspace, fresh } = await create(root);
    expect(workspace.workspaceId).toBe("synced-trip");
    expect(fresh).toBeNull();
  });

  it("makes no workspace when a link replaces the folder in between", async () => {
    const scratch = await createTestScratch("dohc-fresh-");
    const root = join(scratch, "Trip");
    const elsewhere = join(scratch, "elsewhere");
    await mkdir(elsewhere);
    meanwhile = async (rootPath) => {
      await rename(rootPath, join(scratch, "moved-away"));
      await symlink(elsewhere, rootPath, linkType);
    };
    await expect(create(root)).rejects.toThrow(FOLDER_CHANGED);
    expect(existsSync(join(elsewhere, ".dohc", "manifest.json"))).toBe(false);
  });
});
