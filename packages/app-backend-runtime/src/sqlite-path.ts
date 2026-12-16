import { toNamespacedPath } from "node:path";

/**
 * The name to give SQLite for a database file. On Windows SQLite refuses a
 * plain path with no room for its "-journal" file below 260 characters, but
 * opens the same file by its \\?\ name. Before SQLite 3.54 a \\?\ name makes a
 * process's connections share one handle to a WAL file's index, so two
 * connections reading it at once can stop checkpoints and fail writes until
 * restart (#3705). Shorter paths therefore keep their plain name.
 */
export function sqliteFilePath(path: string): string {
  return process.platform === "win32" && path.length + "-journal".length >= 260
    ? toNamespacedPath(path)
    : path;
}
