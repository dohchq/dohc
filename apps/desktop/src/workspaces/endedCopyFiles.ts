import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

// What a copy of an ended share holds that the share may not. The copy's own
// store says what the share last sent, so a file on disk that differs from it,
// or that it never held, may exist nowhere else. This only reads: the capture
// that runs before a refresh would write an ended copy's files back from the
// store, and lose the edits a person is asking about.

export interface StoredCopyFile {
  path: string;
  sha256: string | null;
  byteLength: number | null;
}

export interface UnsentFiles {
  paths: string[];
  // Copies dohc set aside inside the folder when it replaced a file: edits an
  // access change, a sync or a program outside dohc left behind.
  recovery: string[];
  // False when the time ran out or a file could not be read.
  complete: boolean;
}

// Where dohc sets copies aside. Only the person clears them, so one here may be
// the last trace of an edit the owner never got.
const RECOVERY_FOLDERS = [
  ".dohc/local/recovery",
  ".dohc/local/rebuild/saved",
  ".dohc/local/protected-copies",
  ".dohc/engine/displaced",
];
// The list an access change writes beside the copies it kept.
const RECOVERY_LIST = /^\.dohc\/local\/recovery\/[^/]+\/contents\.md$/;

// A link on the way leads outside the copy, to files that never move with it.
async function holdsFolder(rootPath: string, folder: string): Promise<boolean> {
  let at = rootPath;
  for (const part of folder.split("/")) {
    at = join(at, part);
    if (!(await lstat(at)).isDirectory()) return false;
  }
  return true;
}

export async function findUnsentFiles(input: {
  rootPath: string;
  // Null when the store can't be read. Every file would look unsent then, so
  // only the copies set aside are looked for.
  stored: readonly StoredCopyFile[] | null;
  // Paths something else already reported, such as unconfirmed deliveries.
  reported: Iterable<string>;
  deadlineMs?: number;
  now?: () => number;
}): Promise<UnsentFiles> {
  const now = input.now ?? Date.now;
  const deadline = now() + (input.deadlineMs ?? 8_000);
  const stored = new Map((input.stored ?? []).map((file) => [file.path, file]));
  const found = new Set(input.reported);
  const recovery: string[] = [];
  let complete = input.stored !== null;
  const result = () => ({ paths: [...found].sort(), recovery: recovery.sort(), complete });

  async function check(path: string): Promise<void> {
    if (found.has(path)) return;
    const known = stored.get(path);
    if (!known || known.sha256 === null) {
      found.add(path);
      return;
    }
    const absolute = join(input.rootPath, path);
    const stats = await lstat(absolute);
    // Never read through a link, or wait on a pipe.
    if (!stats.isFile() || (known.byteLength !== null && known.byteLength !== stats.size)) {
      found.add(path);
      return;
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(absolute)) {
      if (now() > deadline) {
        complete = false;
        return;
      }
      hash.update(chunk as Buffer);
    }
    if (hash.digest("hex") !== known.sha256) found.add(path);
  }

  // The last is read first, so a long check still finds the copies set aside.
  const folders = [...(input.stored ? [""] : []), ...RECOVERY_FOLDERS];
  while (folders.length > 0) {
    const folder = folders.pop()!;
    let entries;
    try {
      if (RECOVERY_FOLDERS.includes(folder) && !(await holdsFolder(input.rootPath, folder))) {
        complete = false;
        continue;
      }
      entries = await readdir(join(input.rootPath, folder), { withFileTypes: true });
    } catch (error) {
      const absent = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (!absent || !RECOVERY_FOLDERS.includes(folder)) complete = false;
      continue;
    }
    for (const entry of entries) {
      if (now() > deadline) {
        complete = false;
        return result();
      }
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      // dohc's own records, which the preview names on their own.
      if (path === ".dohc") continue;
      // A link counts as one entry. What it points at is outside the copy and
      // never moves with it.
      if (entry.isDirectory()) folders.push(path);
      else if (path.startsWith(".dohc/")) {
        if (!RECOVERY_LIST.test(path)) recovery.push(path);
      } else {
        try {
          await check(path);
        } catch {
          complete = false;
        }
      }
    }
  }
  return result();
}
