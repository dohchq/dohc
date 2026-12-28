import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import { sameFsEntry } from "@dohc/workspace-core";

export function sameFileVersion(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.isFile() &&
    after.isFile() &&
    sameFsEntry(before, after) === "same" &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

// Check the opened file around the read. Its name may already refer to a
// different file by the time the read finishes.
export async function checkedFileSha256(
  path: string,
  entry: BigIntStats,
  flush = false,
): Promise<string | null> {
  if (!entry.isFile() || entry.ino === 0n) return null;
  const access = flush && process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY;
  const file = await open(path, access | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFileVersion(entry, await file.stat({ bigint: true }))) return null;
    const hash = createHash("sha256");
    const stream = file.createReadStream({ autoClose: false });
    for await (const chunk of stream) {
      if (BigInt(stream.bytesRead) > entry.size) return null;
      hash.update(chunk);
    }
    if (BigInt(stream.bytesRead) !== entry.size) return null;
    if (flush) await file.sync();
    return sameFileVersion(entry, await file.stat({ bigint: true })) ? hash.digest("hex") : null;
  } finally {
    await file.close();
  }
}

// unlink cannot condition on identity. Take the entry under a fresh private
// name first and verify what actually moved (rename itself can change ctime).
// If a save won the race, restore without replacing a newer save. Return the
// path to the retained file whenever we cannot finish.
export async function discardUnchangedFile(
  path: string,
  entry: BigIntStats,
  sha256: string,
  staged: string,
  backupStillPresent?: () => Promise<boolean>,
): Promise<string | null> {
  if (!sameFileVersion(entry, await lstat(path, { bigint: true }))) return path;
  await rename(path, staged);
  try {
    const moved = await lstat(staged, { bigint: true });
    if (!moved.isFile()) return staged;
    if (
      sameFsEntry(entry, moved) === "same" &&
      moved.size === entry.size &&
      (await checkedFileSha256(staged, moved)) === sha256 &&
      (!backupStillPresent || (await backupStillPresent())) &&
      sameFileVersion(moved, await lstat(staged, { bigint: true }))
    ) {
      await unlink(staged);
      return null;
    }
  } catch {
    // An unreadable copy is just as important to put back as a changed one.
  }
  try {
    await link(staged, path);
    await unlink(staged);
    return path;
  } catch {
    return staged;
  }
}
