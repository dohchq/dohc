import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import type { DeletedFile } from "../server/deletedFiles";
import { newFileRequestId } from "../server/fileWrites";

/** How a restore ended, from Undo, the list or a retry of either. */
export interface EndedRestore {
  readonly workspaceId: string;
  readonly path: string;
  readonly deleteMomentId: string;
  readonly outcome: "restored" | "path-exists" | "restore-unavailable";
}

const running = new Set<string>();
const requests = new Map<string, string>();
const listeners = new Set<(ended: EndedRestore) => void>();

/** Starts restoring a deletion, or null while it is being restored. Trying again, from anywhere, sends one request. */
export function beginRestore(deleteMomentId: string): { requestId: string; end(): void } | null {
  if (running.has(deleteMomentId)) return null;
  running.add(deleteMomentId);
  const requestId = requests.get(deleteMomentId) ?? newFileRequestId();
  requests.set(deleteMomentId, requestId);
  return { requestId, end: () => void running.delete(deleteMomentId) };
}

export function tellRestoreEnded(ended: EndedRestore): void {
  for (const listener of listeners) listener(ended);
}

export function onRestoreEnded(listener: (ended: EndedRestore) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The deleted pages left after these restores: a restored one goes, and any other that had its name can't come back. */
export function afterRestores(
  files: readonly DeletedFile[],
  ended: readonly EndedRestore[],
): readonly DeletedFile[] {
  const names = new Set(
    ended.filter((e) => e.outcome === "restored").map((e) => pathCollisionKey(e.path)),
  );
  return files.flatMap((file) => {
    const outcome = ended.filter((e) => e.deleteMomentId === file.deleteMomentId).at(-1)?.outcome;
    if (outcome === "restored") return [];
    const blocked =
      file.blocked ??
      outcome ??
      (names.has(pathCollisionKey(file.path)) ? "path-exists" : undefined);
    return blocked === file.blocked ? [file] : [{ ...file, blocked }];
  });
}
