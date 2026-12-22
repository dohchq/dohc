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
  // False when the time ran out or a file could not be read.
  complete: boolean;
}

export async function findUnsentFiles(input: {
  rootPath: string;
  stored: readonly StoredCopyFile[];
  // Paths something else already reported, such as unconfirmed deliveries.
  reported: Iterable<string>;
  deadlineMs?: number;
  now?: () => number;
}): Promise<UnsentFiles> {
  const now = input.now ?? Date.now;
  const deadline = now() + (input.deadlineMs ?? 8_000);
  const stored = new Map(input.stored.map((file) => [file.path, file]));
  const found = new Set(input.reported);
  let complete = true;

  async function check(path: string): Promise<void> {
    if (found.has(path)) return;
    const known = stored.get(path);
    if (!known || known.sha256 === null) {
      found.add(path);
      return;
    }
    const absolute = join(input.rootPath, path);
    const { size } = await lstat(absolute);
    if (known.byteLength !== null && known.byteLength !== size) {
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

  const folders = [""];
  while (folders.length > 0) {
    const folder = folders.pop()!;
    let entries;
    try {
      entries = await readdir(join(input.rootPath, folder), { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }
    for (const entry of entries) {
      if (now() > deadline) return { paths: [...found].sort(), complete: false };
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      // dohc's own records, which the preview names on their own.
      if (path === ".dohc") continue;
      // A link counts as one entry. What it points at is outside the copy and
      // never moves with it.
      if (entry.isDirectory()) folders.push(path);
      else {
        try {
          await check(path);
        } catch {
          complete = false;
        }
      }
    }
  }
  return { paths: [...found].sort(), complete };
}
