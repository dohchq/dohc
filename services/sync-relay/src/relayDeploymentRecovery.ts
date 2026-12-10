import { createHash, randomUUID } from "node:crypto";
import { createReadStream, constants } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";
import {
  validateRelayDeploymentMarker,
  withRelayDeploymentMaintenance,
  type DeploymentConfig,
} from "./relayDeployment";
import { datasetBlobPath } from "@dohc/app-backend-runtime/dataset-blobs";
import {
  copyRelayBlob,
  describeRelaySnapshot,
  parseRelaySnapshotManifest,
  relayBlobBytes,
  relayDatabaseBlobs,
  relayDatasetBlobDirectory,
  relayRelease,
  type RelayBlobRef,
} from "./relaySnapshot";

type Deployment = { config: Readonly<DeploymentConfig>; stamp: number; nonce: string };
const snapshotName = "relay.sqlite";
const blobsName = "dataset-blobs";
const normalize = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);
function contains(parent: string, child: string): boolean {
  const path = relative(normalize(parent), normalize(child));
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}
async function canonical(path: string): Promise<void> {
  if (
    !isAbsolute(path) ||
    resolve(path) !== path ||
    normalize(await realpath(path)) !== normalize(path)
  ) {
    throw new Error("Recovery paths must be absolute, canonical paths without symbolic links.");
  }
}
async function directoryOutsideDeployment(
  directory: string,
  deployment: Deployment,
  creating: boolean,
  configPath?: string,
): Promise<void> {
  await canonical(creating ? dirname(directory) : directory);
  if (!isAbsolute(directory) || resolve(directory) !== directory)
    throw new Error("Use an absolute backup directory.");
  const protectedDirectories = [
    dirname(deployment.config.relayPath),
    deployment.config.continuityDirectory,
  ];
  if (configPath) protectedDirectories.push(dirname(configPath));
  for (const protectedDirectory of protectedDirectories) {
    if (contains(protectedDirectory, directory) || contains(directory, protectedDirectory)) {
      throw new Error("Keep backups outside relay data and independent continuity directories.");
    }
  }
}
async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function syncFile(path: string): Promise<void> {
  // Windows rejects fsync on a read-only descriptor.
  const handle = await open(path, process.platform === "win32" ? "r+" : "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function syncDirectory(path: string): Promise<void> {
  // Windows cannot open directory handles for fsync through Node.
  if (process.platform !== "win32") await syncFile(path);
}
async function inspectSnapshot(path: string, deployment: Deployment): Promise<void> {
  await canonical(path);
  if (!(await lstat(path)).isFile()) throw new Error("The relay snapshot must be a regular file.");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (
      await stat(path + suffix).then(
        () => true,
        (error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      )
    ) {
      throw new Error("A completed relay snapshot must not have SQLite side files.");
    }
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const checks = db.prepare("PRAGMA integrity_check").all();
    if (checks.length !== 1 || checks[0]?.integrity_check !== "ok")
      throw new Error("The relay snapshot failed SQLite integrity checks.");
    validateRelayDeploymentMarker(db, deployment.config, deployment.stamp, deployment.nonce);
  } finally {
    db.close();
  }
}

function databaseBlobs(path: string): RelayBlobRef[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return relayDatabaseBlobs(db);
  } finally {
    db.close();
  }
}
/** Syncs the folders new files went into, then each folder above them up to `root`'s parent. */
async function syncFolders(root: string, files: readonly string[]): Promise<void> {
  const folders = new Set<string>();
  for (const file of files)
    for (let folder = dirname(file); contains(root, folder); folder = dirname(folder))
      folders.add(folder);
  for (const folder of [...folders].sort((a, b) => b.length - a.length))
    await syncDirectory(folder);
  await syncDirectory(dirname(root));
}

/** A cold snapshot contains relay data and its Collection files. Independent continuity remains on the original host. */
export async function backupRelayDeployment(configPath: string, directory: string): Promise<void> {
  await withRelayDeploymentMaintenance(configPath, "backup", async (deployment) => {
    await directoryOutsideDeployment(directory, deployment, true, configPath);
    await canonical(deployment.config.relayPath);
    const uri = pathToFileURL(deployment.config.relayPath);
    uri.searchParams.set("immutable", "1");
    const source = new DatabaseSync(uri.href, { readOnly: true });
    try {
      validateRelayDeploymentMarker(source, deployment.config, deployment.stamp, deployment.nonce);
      await mkdir(directory, { mode: 0o700 });
      const path = join(directory, snapshotName);
      await backup(source, path);
      // SQLite backup captures committed WAL pages in the standalone database.
      const snapshot = new DatabaseSync(path);
      try {
        snapshot.exec("PRAGMA journal_mode=DELETE");
      } finally {
        snapshot.close();
      }
      await inspectSnapshot(path, deployment);
      await syncFile(path);
      const live = relayDatasetBlobDirectory(deployment.config.relayPath),
        blobs = join(directory, blobsName),
        copied: string[] = [];
      for (const blob of databaseBlobs(path)) {
        const to = datasetBlobPath(blobs, blob.workspaceId, blob.sha256);
        await copyRelayBlob(datasetBlobPath(live, blob.workspaceId, blob.sha256), to, blob);
        copied.push(to);
      }
      await syncFolders(blobs, copied);
      const manifest = await describeRelaySnapshot(path, relayRelease());
      await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      await syncDirectory(directory);
      await syncDirectory(dirname(directory));
    } finally {
      source.close();
    }
  });
}

async function checkedSnapshot(
  directory: string,
  deployment: Deployment,
): Promise<{ path: string; sha256: string; blobs: string }> {
  await directoryOutsideDeployment(directory, deployment, false);
  const manifestPath = join(directory, "manifest.json");
  await canonical(manifestPath);
  const manifest = parseRelaySnapshotManifest(JSON.parse(await readFile(manifestPath, "utf8")));
  if (
    manifest.namespace !== deployment.config.namespace ||
    manifest.generation !== deployment.config.generation ||
    manifest.stamp !== deployment.stamp ||
    manifest.nonce !== deployment.nonce
  ) {
    throw new Error(
      "This snapshot does not match current deployment continuity. Preserve it for recovery; do not reset continuity.",
    );
  }
  const path = join(directory, snapshotName);
  await inspectSnapshot(path, deployment);
  if (manifest.sha256 !== (await digest(path)))
    throw new Error("The relay snapshot checksum changed.");
  const blobs = join(directory, blobsName);
  for (const blob of databaseBlobs(path)) {
    const file = datasetBlobPath(blobs, blob.workspaceId, blob.sha256);
    try {
      await canonical(file);
      if (!(await lstat(file)).isFile()) throw new Error("not a file");
      for await (const _ of relayBlobBytes(file, blob));
    } catch (error) {
      // Permission and disk errors keep their own message.
      const code = (error as NodeJS.ErrnoException).code;
      if (code && code !== "ENOENT" && code !== "ENOTDIR") throw error;
      throw new Error(
        "The snapshot is missing Collection files its database names, or holds changed ones.",
      );
    }
  }
  return { path, sha256: manifest.sha256, blobs };
}

export async function checkRelayBackup(configPath: string, directory: string): Promise<void> {
  await withRelayDeploymentMaintenance(configPath, "check-backup", async (deployment) => {
    await checkedSnapshot(directory, deployment);
  });
}

async function intact(path: string, blob: RelayBlobRef): Promise<boolean> {
  try {
    if (!(await lstat(path)).isFile()) return false;
    for await (const _ of relayBlobBytes(path, blob));
    return true;
  } catch {
    return false;
  }
}

/** Restore only current relay authority. Auth, service-host data and continuity are never replaced. */
export async function restoreRelayDeployment(
  configPath: string,
  directory: string,
): Promise<{ preservedDirectory: string }> {
  return withRelayDeploymentMaintenance(configPath, "restore", async (deployment) => {
    const source = await checkedSnapshot(directory, deployment);
    const relayPath = deployment.config.relayPath;
    const parent = dirname(relayPath);
    const preservedDirectory = join(parent, `recovery-${randomUUID()}`);
    await mkdir(preservedDirectory, { mode: 0o700 });
    const candidate = join(preservedDirectory, "candidate.sqlite");
    await copyFile(source.path, candidate, constants.COPYFILE_EXCL);
    // Validate the bytes actually installed, not a source that could change after inspection.
    await inspectSnapshot(candidate, deployment);
    if ((await digest(candidate)) !== source.sha256)
      throw new Error("The snapshot changed while copying it.");
    await syncFile(candidate);
    // The startup sweep removes files only the original names, so the original keeps them here.
    const live = relayDatasetBlobDirectory(relayPath),
      kept: string[] = [];
    for (const entry of await readdir(live, { recursive: true, withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    )) {
      const from = join(entry.parentPath, entry.name);
      if (!entry.isFile() || relative(live, from).split(sep)[0] === "tmp") continue;
      const to = join(preservedDirectory, blobsName, relative(live, from));
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      await link(from, to);
      kept.push(to);
    }
    await syncFolders(join(preservedDirectory, blobsName), kept);
    await syncDirectory(preservedDirectory);
    // Files go in before the database that names them, each checked as it is copied.
    const installed: string[] = [];
    for (const blob of databaseBlobs(candidate)) {
      const to = datasetBlobPath(live, blob.workspaceId, blob.sha256);
      if (await intact(to, blob)) continue;
      const part = join(live, "tmp", `${randomUUID()}.part`);
      await copyRelayBlob(datasetBlobPath(source.blobs, blob.workspaceId, blob.sha256), part, blob);
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      await rename(part, to);
      installed.push(to);
    }
    await syncFolders(live, installed);
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const original = relayPath + suffix;
      const exists = await lstat(original).then(
        () => true,
        (error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
      if (!exists) continue;
      await canonical(original);
      if (!(await lstat(original)).isFile())
        throw new Error("Refusing to replace a relay path that is not a regular file.");
    }
    // Interruption preserves every original byte. Startup either sees the verified
    // snapshot or refuses a missing database; maintenance never opens the listener.
    try {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        try {
          await rename(relayPath + suffix, join(preservedDirectory, `original.sqlite${suffix}`));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      await syncDirectory(preservedDirectory);
      await syncDirectory(parent);
      await rename(candidate, relayPath);
      await syncDirectory(parent);
    } catch (error) {
      throw new Error(
        `Relay files were moved to ${preservedDirectory} before the install failed. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { preservedDirectory };
  });
}
