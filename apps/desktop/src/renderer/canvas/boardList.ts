import { sameCursor } from "../../datasetCursor";
import { bridge } from "../bridge";
import type { TableSource } from "./canvasNewList";

/** The list a new board made, which Undo archives and Redo restores. */
export interface BoardList {
  datasetId: string;
  name: string;
  // Starts over with the choices open, once Undo has taken this board back.
  startOver?: () => void;
  /** Answers whether it was archived. A list someone changed, shared or uses elsewhere stays. */
  archive(usedElsewhere: () => Promise<boolean>): Promise<boolean>;
  restore(): Promise<void>;
}

/** Remembers a new board's list as it was made. Without that, nothing can tell a later edit from it. */
export async function trackBoardList(
  workspaceId: string,
  source: TableSource,
  name: string,
): Promise<BoardList | undefined> {
  const list = { workspaceId, datasetPath: source.path, expectedDatasetId: source.datasetId };
  // Its token changes with every edit, app, grant, archive and restore.
  const review = async () => {
    const result = await bridge().dataset({ ...list, action: "deletePreview", limit: 1 });
    if (result.kind !== "delete-preview") throw Error("Couldn’t check this list.");
    return result;
  };
  type Review = Awaited<ReturnType<typeof review>>;
  let made: Review | null = await review().catch(() => null);
  if (!made) return;
  let archived: Review | null = null;
  // Undo and Redo pressed quickly still run in order.
  let last: Promise<unknown> = Promise.resolve();
  function inTurn<T>(run: () => Promise<T>) {
    const next = last.then(run);
    last = next.catch(() => undefined);
    return next;
  }
  return {
    datasetId: source.datasetId,
    name,
    archive: (usedElsewhere) =>
      inTurn(async () => {
        if (archived) return true;
        if (!made || (await usedElsewhere())) return false;
        if ((await review()).reviewToken !== made.reviewToken) return false;
        await bridge().dataset({ ...list, action: "archive" });
        archived = await review();
        // An edit that landed just before it was archived counts too.
        if (sameCursor(archived.cursor, made.cursor)) return true;
        await bridge().dataset({ ...list, action: "restore" });
        archived = made = null;
        return false;
      }),
    restore: () =>
      inTurn(async () => {
        if (!archived) return;
        const left = archived;
        const now = await review();
        await bridge().dataset({ ...list, action: "restore" });
        archived = made = null;
        if (now.reviewToken !== left.reviewToken) return;
        const back = await review();
        if (sameCursor(back.cursor, left.cursor)) made = back;
      }),
  };
}
