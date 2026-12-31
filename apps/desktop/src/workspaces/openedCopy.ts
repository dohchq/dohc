import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  const discard = () => rm(folder, { force: true, recursive: true }).catch(() => undefined);
  try {
    await mkdir(staging, { mode: 0o700 });
    await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
    // An editor may open the temporary file in place. Ask it to use Save As.
    await chmod(file, 0o444);
    return { file, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}
