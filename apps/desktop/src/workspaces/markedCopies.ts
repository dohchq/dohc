import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isInsideOrUnknown } from "../security/pathContainment";
import { SHARED_WITH_ME_FOLDER } from "./createWorkspaceFolder";
import type { RegistryEntry } from "./registryStore";
import { shareViewIsPresent } from "./shareViewMarker";

// Files from other people open as a read-only copy with the system's download
// mark, so the system checks them the way it checks a download, and the other
// app asks before saving it anywhere. The copies live in the profile folder,
// which only one running dohc uses. Each copy gets a fresh folder inside this
// run's folder. Quit cleans up this run's copies and the next start retries
// earlier runs. Other apps can save files beside those copies, so nothing here
// removes a folder that still holds something else.

export interface MarkedCopies {
  /** This run's folder, inside the profile's `opened` folder. */
  readonly folder: string;
  copy(source: string, target: string): Promise<void>;
  mark(path: string): Promise<void>;
}

/** A marked copy could not be made. The message is the cause, for Copy details only. */
export class MarkedCopyError extends Error {
  constructor(cause: unknown) {
    super(String(cause), { cause });
    this.name = "MarkedCopyError";
  }
}

export function systemMarkedCopies(profile: string): MarkedCopies {
  return {
    folder: join(profile, "opened", randomUUID()),
    // A clone where the volume supports one. The copy keeps the original's
    // mode, plus the owner's write so the mark can be written.
    copy: async (source, target) => {
      await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      const { mode } = await stat(target);
      if ((mode & 0o200) === 0) await chmod(target, (mode & 0o777) | 0o200);
    },
    mark: (path) => markAsDownloaded(path, process.platform),
  };
}

export async function markAsDownloaded(path: string, platform: NodeJS.Platform): Promise<void> {
  if (platform === "win32") {
    // Zone 3 is the Internet zone.
    await writeFile(`${path}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
  } else if (platform === "darwin") {
    // The flags macOS 27 writes for a file it downloads, read back from macOS.
    // Bit 0x0001 is QTN_FLAG_DOWNLOAD in WebKit's
    // Source/WebCore/PAL/pal/spi/mac/QuarantineSPI.h. Then seconds since 1970
    // in hex, and the name of the app that wrote the file.
    const seconds = Math.floor(Date.now() / 1000)
      .toString(16)
      .padStart(8, "0");
    await new Promise<void>((resolve, reject) => {
      execFile(
        "/usr/bin/xattr",
        ["-w", "com.apple.quarantine", `0081;${seconds};dohc;`, path],
        { timeout: 10_000 },
        (error) => (error ? reject(error) : resolve()),
      );
    });
  }
  // Linux has no download mark.
}

type SharedPlaces = Pick<RegistryEntry, "workspaceId" | "rootPath" | "shareView">;

/**
 * Where a file came from. "own": the person's own work. "received": a received
 * share's file. That is any file of the current standalone shared view, or of
 * the real shared-with-me of the current workspace or of any registered
 * workspace, or of the real root of another registered shared view, since one
 * can sit inside another. When dohc cannot tell, it is "received".
 *
 * Registered roots are saved as real paths, so only entries whose saved place
 * could hold the file are resolved.
 */
export async function fileOrigin(
  workspace: SharedPlaces,
  registered: readonly SharedPlaces[],
  realTarget: string,
): Promise<"own" | "received"> {
  if (shareViewIsPresent(workspace.shareView)) return "received";
  const holds = async (place: string) => {
    try {
      return await isInsideOrUnknown(await realpath(place), realTarget);
    } catch (error) {
      return !(error instanceof Error && "code" in error && error.code === "ENOENT");
    }
  };
  const elsewhere = registered
    .filter((entry) => entry.workspaceId !== workspace.workspaceId)
    .map((entry) =>
      shareViewIsPresent(entry.shareView)
        ? entry.rootPath
        : join(entry.rootPath, SHARED_WITH_ME_FOLDER),
    );
  const answers = await Promise.all([
    holds(join(workspace.rootPath, SHARED_WITH_ME_FOLDER)),
    ...elsewhere.map(async (place) => (await isInsideOrUnknown(place, realTarget)) && holds(place)),
  ]);
  return answers.includes(true) ? "received" : "own";
}

/** Copies the file into a fresh folder, marks the copy and makes it read-only. Opens nothing; throws when any step fails. */
export async function markedCopyOf(copies: MarkedCopies, source: string): Promise<string> {
  let folder: string | undefined;
  let created: string | undefined;
  try {
    for (const path of [dirname(copies.folder), copies.folder]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      if (!(await isRealFolder(path))) throw new Error(`${path} is a link or not a folder.`);
    }
    folder = await mkdtemp(join(copies.folder, "open-"));
    const target = join(folder, basename(source));
    // A copy can fail after it starts the file.
    created = target;
    await copies.copy(source, target);
    // Mark first: neither system writes the mark to a read-only file.
    await copies.mark(target);
    await chmod(target, 0o444);
    return target;
  } catch (error) {
    if (created) await unlink(created).catch(() => undefined);
    if (folder) await rmdir(folder).catch(() => undefined);
    throw new MarkedCopyError(error);
  }
}

// A Save As dialog can leave anything beside a copy, even another read-only
// file. Only a lone read-only file is still the copy we made.
async function removeCopy(folder: string) {
  if (!(await isRealFolder(folder))) return;
  const names = await readdir(folder);
  if (names.length === 1) {
    const file = join(folder, names[0]!);
    const info = await lstat(file);
    if (info.isFile() && info.nlink === 1 && (info.mode & 0o222) === 0) await unlink(file);
  }
  await rmdir(folder);
}

async function removeRun(run: string) {
  if (!(await isRealFolder(dirname(run))) || !(await isRealFolder(run))) return;
  for (const name of await readdir(run)) {
    if (/^open-[a-zA-Z0-9]{6}$/u.test(name))
      await removeCopy(join(run, name)).catch(() => undefined);
  }
  await rmdir(run).catch(() => undefined);
}

/** At quit: this run's folder only. A copy another program holds open stays for the next start. */
export async function removeMarkedCopies(copies: MarkedCopies): Promise<void> {
  await removeRun(copies.folder);
}

/** At start, after the instance lock: what earlier runs left, never this run's copies. */
export async function removeEarlierMarkedCopies(copies: MarkedCopies): Promise<void> {
  const root = dirname(copies.folder);
  if (!(await isRealFolder(root))) return;
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === basename(copies.folder)) continue;
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) await unlink(path).catch(() => undefined);
    else if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(entry.name))
      await removeRun(path).catch(() => undefined);
  }
}

// A link here would lead outside, so dohc works only through a real folder.
async function isRealFolder(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  return info !== null && !info.isSymbolicLink() && info.isDirectory();
}
