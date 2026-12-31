import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// Only the real folders in this profile. Never follow a redirect out of it.
export async function isRealFolder(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  return info !== null && !info.isSymbolicLink() && info.isDirectory();
}

export async function openedCopyFolder(run: string) {
  for (const path of [dirname(run), run]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await isRealFolder(path))) throw new Error(`${path} is a link or not a folder.`);
  }
  return mkdtemp(join(run, "open-"));
}

async function realCopyFolder(folder: string) {
  const run = dirname(folder);
  for (const path of [dirname(run), run, folder]) {
    if (!(await isRealFolder(path))) return false;
  }
  return true;
}

// Before handoff, only roll back a file we created exclusively. It may
// still be writable if the write, download mark or chmod failed.
export async function discardUnopenedCopy(folder: string, created?: string) {
  if (!(await realCopyFolder(folder))) return;
  const staging = join(folder, ".dohc");
  const staged = await isRealFolder(staging);
  if (created && (dirname(created) === folder || (staged && dirname(created) === staging)))
    await unlink(created);
  if (staged) await rmdir(staging);
  await rmdir(folder);
}

// Keep the receipt outside the folder offered to other apps. Its name binds
// the original name and file identity to the bytes we handed off. It contains
// no path to follow, and rmdir can only remove it while it's still empty.
const receiptName = /^\.drag-[\w-]{43}-[\w-]{43}$/u;

function dragStamp(name: string, info: BigIntStats) {
  const stamp = [name, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("\0");
  return ".drag-" + createHash("sha256").update(stamp).digest("base64url") + "-";
}

function readOnlyCopy(info: BigIntStats) {
  return info.isFile() && info.nlink === 1n && (info.mode & 0o222n) === 0n;
}

async function unchangedDrag(staging: string, receipt: string) {
  for (const name of await readdir(staging)) {
    const file = join(staging, name);
    const info = await lstat(file, { bigint: true });
    const stamp = dragStamp(name, info);
    if (!readOnlyCopy(info) || !receipt.startsWith(stamp)) continue;

    // Only read the original candidate. Check the handle before hashing.
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (dragStamp(name, await handle.stat({ bigint: true })) !== stamp) return;
      const hash = createHash("sha256");
      const stream = handle.createReadStream({ autoClose: false });
      for await (const chunk of stream) {
        if (BigInt(stream.bytesRead) > info.size) return;
        hash.update(chunk);
      }
      if (stamp + hash.digest("base64url") === receipt) return { file, stamp };
    } finally {
      await handle.close();
    }
    return;
  }
}

// A Save As dialog can leave anything beside a copy, even another read-only
// file. Never recursively remove a folder after an app could have seen it.
export async function removeOpenedCopy(folder: string) {
  if (!(await realCopyFolder(folder))) return;
  const entries = await readdir(folder);
  const receipt = entries.find((name) => receiptName.test(name));
  if (receipt) {
    const marker = join(folder, receipt);
    if (!(await isRealFolder(marker))) return;
    const staging = join(folder, ".dohc");
    if (await isRealFolder(staging)) {
      const copy = await unchangedDrag(staging, receipt);
      // A recipient could have replaced the file or redirected a parent
      // while we were reading. Recheck both before removing anything.
      if (!(await realCopyFolder(folder)) || !(await isRealFolder(staging))) return;
      if (copy) {
        const current = await lstat(copy.file, { bigint: true });
        if (readOnlyCopy(current) && dragStamp(basename(copy.file), current) === copy.stamp)
          await unlink(copy.file);
      }
      await rmdir(staging);
    }
    // Keep the distinction from a legacy copy on later starts, even if the
    // recipient moved the read-only file up beside .dohc.
    if ((await readdir(folder)).some((name) => name !== receipt)) return;
    await rmdir(marker);
  } else if (entries.length === 1) {
    // Legacy marked copies are a single read-only file directly under
    // open-XXXXXX. An old .dohc folder without a receipt is ambiguous.
    const file = join(folder, entries[0]!);
    if (readOnlyCopy(await lstat(file, { bigint: true }))) await unlink(file);
  }
  await rmdir(folder);
}

// Use only the bytes already checked against the engine. Never reopen the
// original or give a drop target its path, even if the OS chooses Move.
// A target may read later. Handed-off snapshots live with the external-open
// copies until quit, with another cleanup attempt at the next launch.
export async function stageDragCopy(run: string, path: string, bytes: Buffer) {
  // Screen out renamed files before putting them in the hands of another
  // app. As for the PDF preview, this is a header check, not a decoder.
  const matches =
    (/\.pdf$/i.test(path) && bytes.subarray(0, 1024).includes("%PDF-")) ||
    (/\.png$/i.test(path) && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) ||
    (/\.jpe?g$/i.test(path) && bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")));
  if (!matches) throw new Error("This file doesn’t match its PDF, PNG or JPEG extension.");
  const folder = await openedCopyFolder(run);
  // Every window's import screen already excludes .dohc after realpath.
  // Moving the named file into a normal folder makes it importable again.
  const staging = join(folder, ".dohc");
  const file = join(staging, basename(path));
  let created: string | undefined;
  try {
    await mkdir(staging, { mode: 0o700 });
    const handle = await open(file, "wx", 0o600);
    created = file;
    try {
      await handle.writeFile(bytes);
      // An editor may open the temporary file in place. Ask it to use Save As.
      await handle.chmod(0o444);
    } finally {
      await handle.close();
    }
    const stamp = dragStamp(basename(file), await lstat(file, { bigint: true }));
    const receipt = stamp + createHash("sha256").update(bytes).digest("base64url");
    await mkdir(join(folder, receipt), { mode: 0o700 });
    return { file, discard: () => removeOpenedCopy(folder).catch(() => undefined) };
  } catch (error) {
    await discardUnopenedCopy(folder, created).catch(() => undefined);
    throw error;
  }
}
