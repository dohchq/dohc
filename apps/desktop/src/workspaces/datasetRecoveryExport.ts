import { randomUUID } from "node:crypto";
import { link, lstat, open, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { sameFsEntry } from "@dohc/workspace-core";
import { isInsideOrUnknown } from "../security/pathContainment";
import { hardLinksUnsupported } from "./hardLinksUnsupported";

export const DATASET_RECOVERY_EXTENSION = ".dohc-recovery";

async function publishNewArchive(temporary: string, destination: string, current: () => void) {
  try {
    return await link(temporary, destination);
  } catch (error) {
    if (!hardLinksUnsupported(error)) throw error;
  }

  // FAT and exFAT have no hard links. Reserve the name exclusively and
  // rename the flushed archive over our empty file so no partial bytes appear.
  current();
  const claim = await open(destination, "wx", 0o600);
  const identity = await claim.stat({ bigint: true }).catch(async (error) => {
    // Without the file identity we cannot safely remove the reservation.
    await claim.close().catch(() => undefined);
    throw error;
  });
  const stillOurs = async () => {
    const entry = await lstat(destination, { bigint: true }).catch(() => null);
    return entry?.isFile() && entry.size === 0n && sameFsEntry(identity, entry) === "same";
  };
  try {
    await claim.close();
    if (!(await stillOurs()))
      throw new Error("The destination changed during export. Choose another location.");
    current();
    await rename(temporary, destination);
  } catch (error) {
    if (await stillOurs()) await rm(destination, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** The owner chooses the destination; app source never receives this filesystem capability. */
export async function writeDatasetRecoveryExport(input: {
  path: string;
  overwrite?: boolean;
  stream: AsyncIterable<Uint8Array>;
  maxBytes: number;
  signal: AbortSignal;
  authorize(): void;
  workspaceRoots: readonly string[];
}): Promise<{ savedPath: string; byteLength: number }> {
  if (!isAbsolute(input.path) || !input.path.toLowerCase().endsWith(DATASET_RECOVERY_EXTENSION)) {
    throw new Error("Choose an absolute path ending in .dohc-recovery.");
  }
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1)
    throw new Error("The recovery export has an invalid size limit.");
  const current = () => {
    input.signal.throwIfAborted();
    input.authorize();
  };
  current();
  const parent = await realpath(dirname(input.path)).catch(() => {
    throw new Error("Choose an existing folder outside all workspaces.");
  });
  current();
  const destination = join(parent, basename(input.path));
  for (const root of input.workspaceRoots) {
    const canonicalRoot = await realpath(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    current();
    const inside = canonicalRoot && (await isInsideOrUnknown(canonicalRoot, destination));
    current();
    if (inside) {
      throw new Error("Save the private recovery archive outside all workspaces.");
    }
  }
  const exists = () =>
    lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  const original = await exists();
  current();
  if (original && (!input.overwrite || !original.isFile() || original.isSymbolicLink()))
    throw new Error("A file already exists there. Choose another location.");
  const temporary = join(parent, `.${basename(destination)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  let closed = false,
    byteLength = 0;
  try {
    for await (const chunk of input.stream) {
      current();
      if (
        !(chunk instanceof Uint8Array) ||
        chunk.byteLength > 1024 * 1024 + 5 ||
        byteLength + chunk.byteLength > input.maxBytes
      ) {
        throw new Error("The recovery export exceeds its size limit.");
      }
      await handle.writeFile(chunk);
      byteLength += chunk.byteLength;
    }
    if (!byteLength) throw new Error("The recovery export is empty.");
    current();
    await handle.sync();
    current();
    await handle.close();
    closed = true;
    current();
    const latest = await exists();
    current();
    if (
      !original
        ? latest
        : !latest ||
          !latest.isFile() ||
          latest.isSymbolicLink() ||
          latest.dev !== original.dev ||
          latest.ino !== original.ino ||
          latest.mtimeMs !== original.mtimeMs ||
          latest.size !== original.size
    ) {
      throw new Error("The destination changed during export. Choose another location.");
    }
    if (original && input.overwrite) await rename(temporary, destination);
    else await publishNewArchive(temporary, destination, current);
    return { savedPath: destination, byteLength };
  } finally {
    if (!closed) await handle.close();
    await rm(temporary, { force: true });
  }
}
