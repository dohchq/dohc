import { sameCursor } from "../../datasetCursor";
import { bridge } from "../bridge";
import type { TableSource } from "./canvasNewList";
import type { CanvasContext } from "./types";

/**
 * Remembers a new board's list as it was made, and returns what Undo runs to take it back. A list
 * that anyone changed, shows elsewhere or uses in an app stays in the Library, and a notice says so.
 */
export async function boardDiscard(ctx: CanvasContext, source: TableSource, name: string) {
  const { workspaceId } = ctx;
  const list = { workspaceId, datasetPath: source.path, expectedDatasetId: source.datasetId };
  const review = async () => {
    const result = await bridge().dataset({ ...list, action: "deletePreview", limit: 1 });
    if (result.kind !== "delete-preview") throw Error("Couldn’t check this list.");
    return result;
  };
  // Without this, nothing can tell a later edit from the cards just copied.
  const made = await review().catch(() => null);
  return async (shared: boolean) => {
    const kept = () => ctx.notice(`${name} is still in your Library.`);
    if (!made || shared) return kept();
    let archived = false;
    try {
      // Only an archived list can be deleted. Archiving also holds off new edits during the check.
      await bridge().dataset({ ...list, action: "archive" });
      archived = true;
      const now = await review();
      if (!sameCursor(now.cursor, made.cursor) || now.apps.length) {
        await bridge().dataset({ ...list, action: "restore" });
        return kept();
      }
      const result = await bridge().dataset({
        ...list,
        action: "delete",
        expected: now.cursor,
        reviewToken: now.reviewToken,
        acknowledge: true,
      });
      if (result.kind !== "deleted") throw Error("Couldn’t confirm the list was deleted.");
      archived = false;
      const folder = source.path.slice(0, source.path.lastIndexOf("/"));
      for (const file of ["operations.js", "schema.sql", "dataset.json"])
        await bridge().deleteWorkspacePath({
          workspaceId,
          relativePath: `${folder}/${file}`,
          expectedVersionId: "main",
        });
      // Anything else someone put in the folder stays.
      await bridge().deleteWorkspacePath({
        workspaceId,
        relativePath: folder,
        emptyFolderOnly: true,
      });
    } catch (cause) {
      if (archived)
        await bridge()
          .dataset({ ...list, action: "restore" })
          .catch(() => undefined);
      ctx.report(
        `The board is off the canvas. Couldn’t remove all of ${name}. Check your Library and Files.`,
        cause,
      );
    } finally {
      ctx.refresh();
    }
  };
}
