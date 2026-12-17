import type { BigIntStats } from "node:fs";
import { stat } from "node:fs/promises";

// A folder's identity: null when the file system gives folders no number, so
// only the id and the path can match.
export function identityOf(folder: Pick<BigIntStats, "dev" | "ino">): string | null {
  return folder.ino === 0n ? null : `${folder.dev}:${folder.ino}`;
}

export async function folderIdentity(rootPath: string): Promise<string | null> {
  const folder = await stat(rootPath, { bigint: true });
  if (!folder.isDirectory()) throw new Error(`Not a folder: ${rootPath}`);
  return identityOf(folder);
}
