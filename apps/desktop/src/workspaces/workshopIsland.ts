import { ISLAND_APP_ROOT } from "../ipc/bridgeConstants";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";

import type { StagedAppProposal } from "./localStagedApps";
import { cloudSyncFolderCancelledError } from "./cloudSyncFolder";
import {
  FOLDER_CHANGED,
  type CreatedWorkspace,
  type FreshWorkspaceFolder,
} from "./createWorkspaceFolder";
import { resolveWorkspaceMetadataDir } from "./workspaceMetadata";
import { ISLAND_BOOKKEEPING } from "./workshopIslandUpdate";

const ALREADY_ADDED = "This workspace already has a folder or file named workshop-island.";

// Copies the example into `target`, which must not exist yet. Every folder
// and file is created exclusively, so nothing already there is overwritten.
export async function seedExample(source: string, target: string): Promise<void> {
  await mkdir(target);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name.endsWith(".test.mts") || ISLAND_BOOKKEEPING.has(entry.name)) continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) await seedExample(from, to);
    else if (entry.isFile()) await copyFile(from, to, constants.COPYFILE_EXCL);
  }
}

/** Why a staged island is not the one dohc ships, or is already approved here, or undefined. */
export const islandChange =
  (exampleRoot: string) =>
  async (proposal: StagedAppProposal, approvals: readonly { active: boolean }[]) => {
    if (approvals.some((approval) => approval.active)) return "it is already approved";
    // The file seedExample copied to `path`, read now.
    const shipped = (path: string) =>
      path.startsWith(`${ISLAND_APP_ROOT}/`) && !path.endsWith(".test.mts")
        ? readFile(join(exampleRoot, path.slice(ISLAND_APP_ROOT.length + 1))).catch(() => null)
        : null;
    for (const file of proposal.app.candidate.inputs) {
      const bytes = await shipped(file.path);
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== file.sha256)
        return `${file.path} differs from the shipped island`;
    }
    const [step, ...others] = proposal.collections;
    if (step?.action !== "create" || others.length > 0) return "its Collection already exists";
    const text = async (path: string) => (await shipped(path))?.toString("utf8") ?? "";
    const descriptorPath = `${ISLAND_APP_ROOT}/dataset.json`;
    const definition = parseDatasetDefinition(JSON.parse(await text(descriptorPath)), {
      descriptorPath,
    });
    const revision = describeDatasetRevision({
      definition,
      revision: 1,
      schemaSql: await text(definition.schemaPath),
      operationSource: await text(definition.operationsPath),
    });
    if (step.targetRevisionSha256 !== revision.revisionSha256)
      return "its Collection differs from the shipped island";
  };

export async function addWorkshopIsland(source: string, root: string, assertCurrent: () => void) {
  await stat(join(source, "app.publish.json"));
  const metadata = await resolveWorkspaceMetadataDir(root);
  const temporary = await mkdtemp(join(metadata, "workshop-island-"));
  try {
    const target = join(temporary, ISLAND_APP_ROOT);
    await seedExample(source, target);
    if ((await readdir(root)).some((name) => name.toLowerCase() === ISLAND_APP_ROOT))
      throw new Error(ALREADY_ADDED);
    assertCurrent();
    // See the destination check above rename in workspaceFiles.ts.
    await rename(target, join(root, ISLAND_APP_ROOT)).catch((error: NodeJS.ErrnoException) => {
      if (["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM"].includes(error.code ?? ""))
        throw new Error(ALREADY_ADDED);
      throw error;
    });
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * Create and play: a new workspace in the folder the person named, made
 * as New workspace makes one, then the example copied into it. A Play that
 * runs while another is under way joins it, so one press makes one island.
 */
export function createWorkshopIslandPlay<Event>(deps: {
  exampleRoot: string;
  // The checked, normalized folder New workspace would make for this path.
  usableRoot(rootPath: string): string;
  confirmNewWorkspaceFolder(rootPath: string, event: Event): Promise<boolean>;
  create(rootPath: string): Promise<{
    workspace: CreatedWorkspace;
    fresh: FreshWorkspaceFolder | null;
  }>;
  trustNewWorkspace(workspace: CreatedWorkspace, fresh: FreshWorkspaceFolder): Promise<unknown>;
  register(workspace: CreatedWorkspace): void;
}): (rootPath: string, event: Event) => Promise<CreatedWorkspace> {
  let running: Promise<CreatedWorkspace> | null = null;
  const play = async (requested: string, event: Event) => {
    // Checked first, so a missing example never leaves an empty workspace.
    await stat(join(deps.exampleRoot, "app.publish.json"));
    const rootPath = deps.usableRoot(requested);
    // The island only goes into a folder this call makes. New workspace would
    // open a folder already there; Play refuses it before anything is written.
    const taken = new Error(
      `A folder named ${basename(rootPath)} is already there. Choose another name.`,
    );
    if (
      await stat(rootPath).then(
        () => true,
        () => false,
      )
    )
      throw taken;
    if (!(await deps.confirmNewWorkspaceFolder(rootPath, event))) {
      throw cloudSyncFolderCancelledError();
    }
    await mkdir(dirname(rootPath), { recursive: true });
    await mkdir(rootPath).catch((error: NodeJS.ErrnoException) => {
      throw error.code === "EEXIST" ? taken : error;
    });
    let made: { workspace: CreatedWorkspace; fresh: FreshWorkspaceFolder | null };
    try {
      made = await deps.create(rootPath);
    } catch (error) {
      // Only the empty folder this call made; rmdir refuses one that holds anything.
      await rmdir(rootPath).catch(() => undefined);
      throw error;
    }
    const { workspace, fresh } = made;
    // Something else wrote into the folder meanwhile: it is not ours to fill.
    if (!fresh) throw new Error(FOLDER_CHANGED);
    // Added before trust, so a failed copy never leaves a trusted folder behind.
    // Add removes its own partial copy; then dohc's state goes, and the folder
    // too unless something else arrived in it, so the name is free next time.
    await addWorkshopIsland(deps.exampleRoot, workspace.rootPath, () => {}).catch(
      async (error: unknown) => {
        await rm(await resolveWorkspaceMetadataDir(workspace.rootPath), {
          recursive: true,
          force: true,
          maxRetries: 3,
        }).catch(() => undefined);
        await rmdir(rootPath).catch(() => undefined);
        throw error;
      },
    );
    await deps.trustNewWorkspace(workspace, fresh).catch((error: unknown) => {
      console.warn("[desktop] could not trust a new workspace", error);
    });
    deps.register(workspace);
    return workspace;
  };
  return (rootPath, event) =>
    (running ??= play(rootPath, event).finally(() => {
      running = null;
    }));
}
