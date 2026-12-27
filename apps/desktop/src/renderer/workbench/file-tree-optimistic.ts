// Project pending changes until a listing after main's answer settles them.
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";

export type PendingTreeMove = {
  id: string;
  kind: "file" | "folder";
  fromPath: string;
  toPath: string;
};

export type PendingTreeChange =
  | PendingTreeMove
  | { id: string; kind: "create-file" | "create-folder"; path: string }
  | { id: string; kind: "delete-file" | "delete-folder"; path: string };

export function sourcePath(change: PendingTreeChange): string {
  return "path" in change ? change.path : change.fromPath;
}

function pathInsideFolder(path: string, folderPath: string): boolean {
  return path === folderPath || path.startsWith(`${folderPath}/`);
}

function projectPathForChange(path: string, change: PendingTreeChange): string | null {
  if (change.kind === "delete-file") {
    return path === change.path ? null : path;
  }
  if (change.kind === "delete-folder") {
    return pathInsideFolder(path, change.path) ? null : path;
  }
  if (change.kind === "file") {
    return path === change.fromPath ? change.toPath : path;
  }
  if (change.kind === "folder") {
    if (!pathInsideFolder(path, change.fromPath)) return path;
    return `${change.toPath}${path.slice(change.fromPath.length)}`;
  }
  return path;
}

export function projectTreePath(
  path: string | null,
  moves: ReadonlyArray<PendingTreeChange>,
): string | null {
  if (path === null || moves.length === 0) return path;
  return moves.reduce<string | null>(
    (next, move) => (next === null ? null : projectPathForChange(next, move)),
    path,
  );
}

export function applyPendingTreeMoves(
  files: ReadonlyArray<WorkspaceFileEntry>,
  folders: ReadonlyArray<string>,
  moves: ReadonlyArray<PendingTreeChange>,
): { files: ReadonlyArray<WorkspaceFileEntry>; folders: ReadonlyArray<string> } {
  if (moves.length === 0) return { files, folders };
  let nextFiles = [...files];
  let nextFolders = [...folders];

  for (const change of moves) {
    if (change.kind === "create-file") {
      if (!nextFiles.some((file) => file.path === change.path)) {
        nextFiles.push({ path: change.path, kind: "file" });
      }
      continue;
    }
    if (change.kind === "create-folder") {
      if (!nextFolders.includes(change.path)) nextFolders.push(change.path);
      continue;
    }

    nextFiles = nextFiles.flatMap((file) => {
      const path = projectPathForChange(file.path, change);
      return path === null ? [] : [path === file.path ? file : { ...file, path }];
    });
    nextFolders = nextFolders.flatMap((folder) => {
      const nextPath = projectPathForChange(folder, change);
      return nextPath === null ? [] : [nextPath];
    });
  }

  return { files: nextFiles, folders: nextFolders };
}

// A change main answered, with `listing`, the request of the first listing
// asked for after that answer.
export type AnsweredTreeChange = PendingTreeChange & { listing?: number };

// That listing, or any later one, settles the change whatever paths it holds,
// so a file put back at a changed path shows as itself. A listing already in
// flight at the answer settles nothing.
export function pendingTreeChangeSettled(change: AnsweredTreeChange, listing: number): boolean {
  return change.listing !== undefined && listing >= change.listing;
}
