import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, utimes } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { AUTOMATIONS_FILE_NAME } from "@dohc/automation-executor/collection-automations";
import { parseAutomationsFile, writeAutomationsFile } from "@dohc/workspace-contracts/automations";
import { hasEngineIgnoredSegment, isReservedPath } from "@dohc/workspace-contracts/workspace-paths";
import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import { resolveEffectivePolicy } from "@dohc/security-contract/effective-policy";
import { isCanvasLayoutPath } from "../canvasFolder";
import { isInsideOrUnknown } from "../security/pathContainment";
import { historyPathAdmission, readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import { resolveWorkspaceMetadataDir } from "./workspaceMetadata";

/** The copy stopped before anything was listed. The message is for the person. */
export class WorkspaceCopyStoppedError extends Error {
  override name = "WorkspaceCopyStoppedError";
}

const POLICY_FILES = ["files.toml", "visibility.toml"] as const;
const FILE_COPIES = 8;
const CHUNK_BYTES = 1024 * 1024;

export interface CopySource {
  /** Files written as they are. */
  files: { path: string }[];
  /** Folders with nothing in them. */
  emptyFolders: string[];
  /** Layouts and automation files, which the copy writes in its own way. */
  canvases: string[];
  automations: string[];
  leftOut: {
    secrets: string[];
    untracked: string[];
    ignoredFolders: string[];
    links: string[];
    /** Access rule files. The server keeps the rule, so it can't come. */
    folderRules: string[];
    /** Names dohc can't keep in History, and anything that isn't a file. */
    other: string[];
  };
}

interface ReadOptions {
  /** Files of a Collection that can't come along. */
  leave: ReadonlySet<string>;
  readFolder?: (path: string) => Promise<Dirent[]>;
  signal?: AbortSignal;
}

/**
 * Everything in the workspace, sorted into what is copied and what stays.
 * Unlike the file tree, an unreadable folder or policy stops here: a copy
 * that leaves work out without saying so would look complete.
 */
export async function readCopySource(rootPath: string, options: ReadOptions): Promise<CopySource> {
  const policy = await readWorkspaceEnginePolicy(rootPath);
  if (policy.errors.length > 0)
    throw new WorkspaceCopyStoppedError(
      `dohc could not read ${policy.unreadable.join(" and ")}, so it can't tell which files to copy. Fix the file and try again.`,
    );
  const admitted = historyPathAdmission(policy);
  const readFolder =
    options.readFolder ?? ((path: string) => readdir(path, { withFileTypes: true }));
  const source: CopySource = {
    files: [],
    emptyFolders: [],
    canvases: [],
    automations: [],
    leftOut: {
      secrets: [],
      untracked: [],
      ignoredFolders: [],
      links: [],
      folderRules: [],
      other: [],
    },
  };
  const walk = async (prefix: string): Promise<void> => {
    options.signal?.throwIfAborted();
    const entries = await readFolder(join(rootPath, prefix)).catch((error: unknown) => {
      throw new WorkspaceCopyStoppedError(
        `dohc could not open the folder ${prefix || "of this workspace"}. Check that you can open it, then try again.`,
        { cause: error },
      );
    });
    if (prefix && entries.length === 0) source.emptyFolders.push(prefix);
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isReservedPath(path)) continue;
      if (hasEngineIgnoredSegment(path, process.platform)) {
        if (entry.isDirectory()) source.leftOut.ignoredFolders.push(path);
      } else if (entry.isSymbolicLink()) source.leftOut.links.push(path);
      else if (entry.isDirectory()) await walk(path);
      else if (options.leave.has(path)) continue;
      else if (isFolderMarkerPath(path)) source.leftOut.folderRules.push(path);
      else if (!entry.isFile()) source.leftOut.other.push(path);
      else if (!admitted(path)) {
        const { floor, tracked } = resolveEffectivePolicy({ path, ...policy });
        if (floor === "secret") source.leftOut.secrets.push(path);
        else if (!tracked) source.leftOut.untracked.push(path);
        else source.leftOut.other.push(path);
      } else if (isCanvasLayoutPath(path)) source.canvases.push(path);
      else if (entry.name.toLowerCase() === AUTOMATIONS_FILE_NAME) source.automations.push(path);
      else source.files.push({ path });
    }
  };
  await walk("");
  return source;
}

async function hashFile(path: string, signal?: AbortSignal, to?: string): Promise<string> {
  const from = await open(path, "r");
  try {
    const stats = await from.stat();
    if (!stats.isFile()) throw new Error("not a file");
    const hash = createHash("sha256");
    // "wx" keeps a file already in the new folder from being replaced.
    const target = to === undefined ? null : await open(to, "wx", stats.mode & 0o777);
    try {
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, stats.size + 1)));
      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead } = await from.read(buffer, 0, buffer.byteLength, null);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
        for (let written = 0; target && written < bytesRead;)
          written += (await target.write(buffer, written, bytesRead - written)).bytesWritten;
      }
      await target?.sync();
    } finally {
      await target?.close();
    }
    if (to !== undefined) await utimes(to, stats.atime, stats.mtime);
    return hash.digest("hex");
  } finally {
    await from.close();
  }
}

async function eachFile<T>(values: readonly T[], work: (value: T) => Promise<void>) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(FILE_COPIES, values.length) }, async () => {
    try {
      while (next < values.length) await work(values[next++]!);
    } catch (error) {
      // The other lanes finish the file they are on and take no more.
      next = values.length;
      throw error;
    }
  });
  const failed = (await Promise.allSettled(lanes)).find((lane) => lane.status === "rejected");
  if (failed) throw failed.reason;
}

export const changedWhileCopying = (path: string) =>
  new WorkspaceCopyStoppedError(
    `${path} changed while dohc was copying. Nothing was added to your workspaces. Try again.`,
  );

const inventory = (source: CopySource) => [
  ...source.files.map((file) => file.path),
  ...source.canvases,
  ...source.automations,
];

/** Copies the listed files. `assertUnchanged` rereads the old folder and must pass before listing the copy. */
export async function copySourceFiles(
  rootPath: string,
  destination: string,
  source: CopySource,
  options: Partial<ReadOptions> = {},
): Promise<{ assertUnchanged(): Promise<void> }> {
  const { signal, leave = new Set<string>() } = options;
  const hashes = new Map<string, string | null>();
  const metadata = await resolveWorkspaceMetadataDir(rootPath, { create: false });
  const newMetadata = await resolveWorkspaceMetadataDir(destination);
  const policyHash = async (name: string, to?: string) =>
    metadata === null
      ? null
      : await hashFile(join(metadata, name), signal, to).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
  // First, so nothing in the new folder is ever judged without them.
  for (const name of POLICY_FILES)
    hashes.set(`.dohc/${name}`, await policyHash(name, join(newMetadata, name)));
  signal?.throwIfAborted();
  for (const folder of source.emptyFolders)
    await mkdir(join(destination, folder), { recursive: true });
  for (const folder of new Set(source.files.map((file) => dirname(file.path))))
    await mkdir(join(destination, folder), { recursive: true });
  await eachFile(source.files, async ({ path }) => {
    signal?.throwIfAborted();
    try {
      hashes.set(path, await hashFile(join(rootPath, path), signal, join(destination, path)));
    } catch (error) {
      signal?.throwIfAborted();
      throw new WorkspaceCopyStoppedError(
        `dohc could not copy ${path}. Nothing was added to your workspaces.`,
        { cause: error },
      );
    }
  });
  for (const path of [...source.canvases, ...source.automations])
    hashes.set(path, await hashFile(join(rootPath, path), signal));
  return {
    async assertUnchanged() {
      for (const name of POLICY_FILES)
        if ((await policyHash(name)) !== hashes.get(`.dohc/${name}`))
          throw changedWhileCopying(`.dohc/${name}`);
      const before = new Set(inventory(source));
      const now = inventory(await readCopySource(rootPath, { ...options, leave }));
      const added = now.find((path) => !before.has(path));
      if (added !== undefined) throw changedWhileCopying(added);
      const current = new Set(now);
      const removed = [...before].find((path) => !current.has(path));
      if (removed !== undefined) throw changedWhileCopying(removed);
      await eachFile(now, async (path) => {
        const hash = await hashFile(join(rootPath, path), signal).catch(() => null);
        signal?.throwIfAborted();
        if (hash !== hashes.get(path)) throw changedWhileCopying(path);
      });
    },
  };
}

/**
 * The same automations, all off, or null when the file must stay behind. A
 * working automation still runs beside a broken one, so a file is taken only
 * when every entry can be switched off.
 */
export function automationsSwitchedOff(text: string): string | null {
  const parsed = parseAutomationsFile(text);
  if (parsed.status !== "read") return null;
  const entries = parsed.entries.flatMap((entry) =>
    entry.status === "valid"
      ? [{ ...entry, automation: { ...entry.automation, enabled: false } }]
      : [],
  );
  if (entries.length !== parsed.entries.length) return null;
  const written = writeAutomationsFile(entries);
  if (written.status !== "ok") return null;
  const again = parseAutomationsFile(written.text);
  return again.status === "read" &&
    again.entries.every((entry) => entry.status === "valid" && !entry.automation.enabled)
    ? written.text
    : null;
}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    },
  );

/**
 * A copy inside another workspace would sync or be shared with it. Checks the
 * folders dohc lists and any workspace folder above it that dohc doesn't list.
 */
export async function assertSeparateDestination(
  destination: string,
  workspaceRoots: readonly string[],
): Promise<void> {
  const refuse = () =>
    new WorkspaceCopyStoppedError(
      "Choose a folder outside your other workspaces, so the copy can't sync or be shared with them.",
    );
  let above = resolve(destination);
  const missing: string[] = [];
  while (!(await exists(above)) && dirname(above) !== above) {
    missing.unshift(above.slice(dirname(above).length).replace(/^[\\/]+/u, ""));
    above = dirname(above);
  }
  const real = join(await realpath(above), ...missing);
  for (const root of workspaceRoots) {
    const realRoot = await realpath(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (
      realRoot !== null &&
      ((await isInsideOrUnknown(realRoot, real)) || (await isInsideOrUnknown(real, realRoot)))
    )
      throw refuse();
  }
  // The new folder's own record is not another workspace's.
  for (let at = real; dirname(at) !== at;) {
    at = dirname(at);
    if (await exists(join(at, ".dohc", "manifest.json"))) throw refuse();
  }
}
