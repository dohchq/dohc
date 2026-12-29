import { each, isFields, okAnswer, segment, text } from "./api";
import type { ServerClient } from "./client";
import { asked } from "./readLane";

export interface DeletedFile {
  readonly path: string;
  readonly objectId: string;
  readonly deleteMomentId: string;
  readonly deletedAtMs: number;
  /** Why it can't be restored now. A reason this build doesn't know still blocks it. */
  readonly blocked?: "path-exists" | "restore-unavailable";
}

export interface DeletedFilesPage {
  readonly files: readonly DeletedFile[];
  readonly nextBefore: number | null;
}

const deletedFile = (item: unknown): DeletedFile | null =>
  isFields(item) &&
  text(item.path, 1024) &&
  text(item.objectId, 256) &&
  text(item.deleteMomentId, 256) &&
  typeof item.deletedAtMs === "number" &&
  Number.isFinite(item.deletedAtMs)
    ? {
        path: item.path,
        objectId: item.objectId,
        deleteMomentId: item.deleteMomentId,
        deletedAtMs: item.deletedAtMs,
        ...(item.blocked !== undefined && {
          blocked: item.blocked === "path-exists" ? "path-exists" : "restore-unavailable",
        }),
      }
    : null;

export function readDeletedFiles(body: unknown): DeletedFilesPage | null {
  const result = okAnswer(body)?.result;
  if (!isFields(result) || result.ok !== true) return null;
  const files = each(result.files, deletedFile);
  const { nextBefore } = result;
  if (!files || (nextBefore !== null && !Number.isSafeInteger(nextBefore))) return null;
  return { files, nextBefore: nextBefore as number | null };
}

/** Deleted pages, newest first, from `before` on. Reads past parts of the history with none to show. */
export async function listDeletedFiles(
  client: ServerClient,
  workspaceId: string,
  before: number | null,
  signal: AbortSignal,
): Promise<DeletedFilesPage> {
  const turn = asked();
  for (let from = before; ;) {
    const page: DeletedFilesPage = await client.send(
      "POST",
      `/sync/${segment(workspaceId)}/ops/deletedFiles`,
      readDeletedFiles,
      from === null ? {} : { before: from },
      { signal, turn },
    );
    const next = page.nextBefore;
    if (page.files.length > 0 || next === null || (from !== null && next >= from)) return page;
    from = next;
  }
}
