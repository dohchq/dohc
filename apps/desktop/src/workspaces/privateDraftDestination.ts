import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { win32 } from "node:path";
import { checkCloudSyncFolder, type StrictCloudSyncCheck } from "./cloudSyncFolder";
import {
  foldWindowsPath,
  machineRoots,
  type MachineRoots,
  MachineRootsError,
} from "./machineRoots";

// Where Save As may put a rescued private save on Windows: a folder on this
// computer that no workspace, dohc profile or known cloud service holds.
// Anything dohc can't establish is a refusal, and the original stays kept.
//
// Paths can change after they are read. This finds the folder and gives its
// identity; the native save must hold that same folder open, check that its
// disk is local NTFS, and never replace a file.

export type PrivateDraftRefusal =
  | "unsupported"
  | "name"
  | "not-local"
  | "linked"
  | "missing-folder"
  | "taken"
  | "app-storage"
  | "workspace"
  | "cloud"
  | "changed"
  | "busy"
  | "uncertain";

const REFUSALS: Record<PrivateDraftRefusal, string> = {
  unsupported: "dohc can save this copy only on Windows.",
  name: "Windows can't use that file name. Choose another name.",
  "not-local": "Choose a folder on one of this computer's own drives.",
  linked: "That folder is reached through a link. Choose the folder it leads to.",
  "missing-folder": "That folder isn't there anymore. Choose another folder.",
  taken: "A file with that name is already there. Choose another name.",
  "app-storage": "dohc keeps its own files in that folder. Choose another folder.",
  workspace: "That folder is in a workspace, so the copy could sync. Choose a folder outside it.",
  cloud: "A cloud service syncs that folder. Choose a folder that stays on this computer.",
  changed: "That folder changed while dohc was saving. Try again.",
  busy: "Another dohc window is changing folders on this computer. Try again.",
  uncertain: "dohc could not confirm that folder stays on this computer. Choose another folder.",
};

export class PrivateDraftDestinationError extends Error {
  override name = "PrivateDraftDestinationError";
  readonly code: PrivateDraftRefusal;
  /** What could not be checked, for a log. It holds no path. */
  readonly detail: string | undefined;

  constructor(code: PrivateDraftRefusal, detail?: string, cause?: unknown) {
    super(REFUSALS[code], { cause });
    this.code = code;
    this.detail = detail;
  }
}

export interface PrivateDraftDestinationInput {
  /** The path the native picker returned. */
  path: string;
  /**
   * Every folder this profile lists: owned, shared, joined, unfinished joins
   * and mounts. Read again under the lock, so return the current list.
   */
  workspaceRoots(): readonly string[];
  /** This profile's own folders, such as stateDir(). */
  appFolders(): readonly string[];
}

export interface PrivateDraftDestination {
  /** The real path to create, with no link or short name in it. */
  path: string;
  folder: string;
  name: string;
  /** `folder` first, then each parent up to the drive. The numbers are lstat's. */
  ancestors: readonly { path: string; volume: bigint; fileId: bigint }[];
}

export interface PrivateDraftCommit {
  destination: PrivateDraftDestination;
  /** Checks everything except cloud services again. Call it right before the final rename. */
  recheck(): Promise<void>;
}

export interface PrivateDraftDestinationHost {
  platform: NodeJS.Platform;
  lstat(path: string): Promise<Pick<BigIntStats, "dev" | "ino" | "isDirectory" | "isSymbolicLink">>;
  realpath(path: string): Promise<string>;
  cloud(folder: string): Promise<StrictCloudSyncCheck>;
  machine: MachineRoots;
  /** How long one look at a disk may take. An unplugged network folder can hang. */
  waitMs: number;
}

const systemHost: PrivateDraftDestinationHost = {
  platform: process.platform,
  lstat: (path) => lstat(path, { bigint: true }),
  realpath: (path) => realpath(path),
  cloud: checkCloudSyncFolder,
  machine: machineRoots,
  waitMs: 5_000,
};

const LOCAL_PATH = /^[a-z]:[\\/]/iu;
const RESERVED_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/iu;
// Any of these in a folder marks everything under it: a workspace, listed or
// forgotten, and any profile's settings.
const MARKERS = [
  [".dohc", "workspace"],
  ["dohc-workspaces.json", "app-storage"],
] as const;

function refuse(code: PrivateDraftRefusal, detail?: string, cause?: unknown): never {
  throw new PrivateDraftDestinationError(code, detail, cause);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** A folder and each of its parents, up to the drive. */
function upward(folder: string): string[] {
  const all = [folder];
  for (let at = folder; win32.dirname(at) !== at;) all.push((at = win32.dirname(at)));
  return all;
}

function assertUsableName(name: string): void {
  const usable =
    name !== "" &&
    // eslint-disable-next-line no-control-regex
    !/[<>:"/\\|?*\u0000-\u001f]/u.test(name) &&
    !/[. ]$/u.test(name) &&
    !RESERVED_NAME.test(name) &&
    foldWindowsPath(name) !== ".dohc";
  if (!usable) refuse("name");
}

function createChecks(host: PrivateDraftDestinationHost) {
  /** Null when nothing is there. Any other failure is a refusal. */
  async function look<T>(what: string, read: Promise<T>): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), host.waitMs);
    });
    try {
      return await Promise.race([read, late]);
    } catch (error) {
      if (isMissing(error)) return null;
      refuse("uncertain", what, error);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The folder and its parents, as real folders on one disk. */
  async function pin(folder: string): Promise<PrivateDraftDestination["ancestors"]> {
    const ancestors = await Promise.all(
      upward(folder).map(async (path) => {
        const found = await look("folder", host.lstat(path));
        if (!found) refuse("missing-folder");
        if (found.isSymbolicLink()) refuse("linked");
        if (!found.isDirectory()) refuse("missing-folder");
        if (found.ino === 0n) refuse("uncertain", "folder identity");
        return { path, volume: found.dev, fileId: found.ino };
      }),
    );
    // Another disk can be mounted in a folder without a link lstat reports.
    if (ancestors.some(({ volume }) => volume !== ancestors[0]!.volume)) refuse("linked");
    return ancestors;
  }

  async function assertOutside(
    ancestors: PrivateDraftDestination["ancestors"],
    folders: readonly string[],
    code: "workspace" | "app-storage",
  ): Promise<void> {
    const paths = new Set(ancestors.map(({ path }) => foldWindowsPath(path)));
    await Promise.all(
      folders.map(async (folder) => {
        if (paths.has(foldWindowsPath(folder))) refuse(code);
        const real = await look(`${code} folder`, host.realpath(folder));
        // A folder that isn't there holds nothing.
        if (real === null) return;
        const found = await look(`${code} folder`, host.lstat(real));
        if (found === null) return;
        const same = ancestors.some(
          ({ volume, fileId }) => volume === found.dev && fileId === found.ino,
        );
        if (same || paths.has(foldWindowsPath(real))) refuse(code);
      }),
    );
  }

  /** Everything but the cloud check. */
  async function local(input: PrivateDraftDestinationInput): Promise<PrivateDraftDestination> {
    if (host.platform !== "win32") refuse("unsupported");
    if (!LOCAL_PATH.test(input.path)) refuse("not-local");
    const chosen = win32.normalize(input.path);
    const name = win32.basename(chosen);
    assertUsableName(name);
    const chosenFolder = win32.dirname(chosen);
    await pin(chosenFolder);
    const folder = await look("folder", host.realpath(chosenFolder));
    if (folder === null) refuse("missing-folder");
    // A network drive resolves to its share, and a substituted one to another drive.
    if (!LOCAL_PATH.test(folder) || folder[0]!.toLowerCase() !== chosen[0]!.toLowerCase())
      refuse("not-local");
    const ancestors = await pin(folder);

    await assertOutside(ancestors, input.appFolders(), "app-storage");
    await assertOutside(ancestors, input.workspaceRoots(), "workspace");
    await Promise.all(
      ancestors.flatMap(({ path }) =>
        MARKERS.map(async ([marker, code]) => {
          if (await look(marker, host.lstat(win32.join(path, marker)))) refuse(code);
        }),
      ),
    );
    if (await host.machine.anyReserved(ancestors.map(({ path }) => path))) refuse("workspace");
    const path = win32.join(folder, name);
    if (await look("file", host.lstat(path))) refuse("taken");
    return { path, folder, name, ancestors };
  }

  async function full(input: PrivateDraftDestinationInput): Promise<PrivateDraftDestination> {
    const destination = await local(input);
    const cloud = await host.cloud(destination.folder).catch((error: unknown) => {
      refuse("uncertain", "cloud", error);
    });
    if (cloud.kind === "synced") refuse("cloud");
    if (cloud.kind === "uncertain") refuse("uncertain", `cloud: ${cloud.sources.join(", ")}`);
    return destination;
  }

  return { local, full };
}

function sameFolder(left: PrivateDraftDestination, right: PrivateDraftDestination): boolean {
  return (
    left.path === right.path &&
    left.ancestors.length === right.ancestors.length &&
    left.ancestors.every(({ volume, fileId }, index) => {
      const other = right.ancestors[index]!;
      return volume === other.volume && fileId === other.fileId;
    })
  );
}

/** Machine lock failures in this module's words. Every other error passes through. */
async function inOwnWords<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof MachineRootsError)) throw error;
    return refuse(error.code === "busy" ? "busy" : "uncertain", "machine lock", error);
  }
}

/**
 * Whether a private save may go to the chosen path, for an answer before dohc
 * prepares the file. It holds nothing, so withSafePrivateDraftDestination
 * checks again. Throws PrivateDraftDestinationError.
 */
export function checkPrivateDraftDestination(
  input: PrivateDraftDestinationInput,
  host: PrivateDraftDestinationHost = systemHost,
): Promise<PrivateDraftDestination> {
  return inOwnWords(createChecks(host).full(input));
}

/**
 * Checks the chosen path again and runs `commit` while no dohc profile on this
 * computer can make, join or mount a workspace folder.
 *
 * Take any workspace lease before calling this, never inside `commit`: making
 * a mount holds a lease while it waits for this lock. Prepare the file first,
 * so `commit` only rechecks authority and does the final rename. Errors from
 * `commit` pass through unchanged.
 */
export async function withSafePrivateDraftDestination<T>(
  input: PrivateDraftDestinationInput,
  commit: (held: PrivateDraftCommit) => Promise<T>,
  host: PrivateDraftDestinationHost = systemHost,
): Promise<T> {
  const checks = createChecks(host);
  // Reading cloud settings can take seconds, so it comes before the lock.
  const checked = await inOwnWords(checks.full(input));
  const outcome = await inOwnWords(
    host.machine.withLock(async () => {
      const recheck = async () => {
        if (!sameFolder(checked, await inOwnWords(checks.local(input)))) refuse("changed");
      };
      await recheck();
      return commit({ destination: checked, recheck }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    }),
  );
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
