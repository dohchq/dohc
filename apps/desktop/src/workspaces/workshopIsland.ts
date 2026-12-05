import { constants } from "node:fs";
import { copyFile, mkdir, readdir, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { cloudSyncFolderCancelledError } from "./cloudSyncFolder";
import {
  FOLDER_CHANGED,
  type CreatedWorkspace,
  type FreshWorkspaceFolder,
} from "./createWorkspaceFolder";

// The example's folder in a new workspace. Its app.publish.json names its
// Collection by this path, so the app must sit at the workspace's top.
export const ISLAND_APP_ROOT = "workshop-island";
const ISLAND_FOLDER = "Workshop Island";

// A folder this call made. mkdir without `recursive` refuses any folder
// already there, empty or not, so no other folder is ever taken.
export async function reserveNewFolder(base: string, name: string): Promise<string> {
  await mkdir(base, { recursive: true });
  for (let n = 1; n < 100; n += 1) {
    const path = `${base}/${n === 1 ? name : `${name} ${n}`}`;
    try {
      await mkdir(path);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(
    `dohc could not find a free folder name in ${base}. Remove an old copy, then try again.`,
  );
}

// Copies the example into `target`, which must not exist yet. Every folder
// and file is created exclusively, so nothing already there is overwritten.
export async function seedExample(source: string, target: string): Promise<void> {
  await mkdir(target);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name.endsWith(".test.mts")) continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) await seedExample(from, to);
    else if (entry.isFile()) await copyFile(from, to, constants.COPYFILE_EXCL);
  }
}

/**
 * Play Workshop Island: a new workspace in a new folder, made as New workspace
 * makes one, then the example copied into it. A Play that runs while another
 * is under way joins it, so one press makes one island.
 */
export function createWorkshopIslandPlay<Event>(deps: {
  exampleRoot: string;
  // Where New workspace suggests new workspaces.
  baseFolder(): string;
  confirmNewWorkspaceFolder(rootPath: string, event: Event): Promise<boolean>;
  create(rootPath: string): Promise<{
    workspace: CreatedWorkspace;
    fresh: FreshWorkspaceFolder | null;
  }>;
  trustNewWorkspace(workspace: CreatedWorkspace, fresh: FreshWorkspaceFolder): Promise<unknown>;
  register(workspace: CreatedWorkspace): void;
}): (event: Event) => Promise<CreatedWorkspace> {
  let running: Promise<CreatedWorkspace> | null = null;
  const play = async (event: Event) => {
    // Checked first, so a missing example never leaves an empty workspace.
    await stat(join(deps.exampleRoot, "app.publish.json"));
    const rootPath = await reserveNewFolder(deps.baseFolder(), ISLAND_FOLDER);
    if (!(await deps.confirmNewWorkspaceFolder(rootPath, event))) {
      // Only the empty folder this call made; rmdir refuses one that holds anything.
      await rmdir(rootPath).catch(() => undefined);
      throw cloudSyncFolderCancelledError();
    }
    const { workspace, fresh } = await deps.create(rootPath);
    // Something else wrote into the folder meanwhile: it is not ours to fill.
    if (!fresh) throw new Error(FOLDER_CHANGED);
    // Seeded before trust, so a failed copy never leaves a trusted folder behind.
    await seedExample(deps.exampleRoot, join(workspace.rootPath, ISLAND_APP_ROOT));
    await deps.trustNewWorkspace(workspace, fresh).catch((error: unknown) => {
      console.warn("[desktop] could not trust a new workspace", error);
    });
    deps.register(workspace);
    return workspace;
  };
  return (event) =>
    (running ??= play(event).finally(() => {
      running = null;
    }));
}
