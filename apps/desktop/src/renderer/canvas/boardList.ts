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
  // The list as this board left it, until someone else changes it.
  let made: Review | null = await review().catch(() => null);
  if (!made) return;
  // Undo asked to archive it and nothing has restored it since, whether or not an answer came back.
  let setAside = false;
  let archived: Review | null = null;
  const sameWork = (now: Review, then: Review) =>
    sameCursor(now.cursor, then.cursor) && !now.apps.length;
  async function bringBack() {
    if (!setAside) return;
    await bridge().dataset({ ...list, action: "restore" });
    setAside = false;
    archived = null;
  }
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
        const used = () => usedElsewhere().catch(() => true);
        if (!made || (await used())) {
          await bringBack();
          return false;
        }
        const now = await review();
        if (setAside && now.archived) return true;
        if (now.reviewToken !== made.reviewToken) return false;
        setAside = true;
        await bridge().dataset({ ...list, action: "archive" });
        const then = await review();
        // An edit, an app or a widget that got in just before counts too.
        if (sameWork(then, made) && !(await used())) {
          archived = then;
          return true;
        }
        made = null;
        await bringBack();
        return false;
      }),
    restore: () =>
      inTurn(async () => {
        if (!setAside) return;
        const left = archived;
        const now = left && (await review().catch(() => null));
        made = null;
        await bringBack();
        // Someone who changed it meanwhile keeps it.
        if (!left || now?.reviewToken !== left.reviewToken) return;
        const back = await review().catch(() => null);
        if (back && sameWork(back, left)) made = back;
      }),
  };
}
