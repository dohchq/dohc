import { CanvasFolder, inkPath } from "@dohc/workspace-contracts/canvas";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";

// Paths a canvas folder gives meaning to. A canvas folder sits at the workspace root.

/** Whether the path's first segment is a canvas folder. */
export function inCanvasFolder(path: string): boolean {
  return CanvasFolder.safeParse(path.split("/", 1)[0]).success;
}

/** Whether the path is a canvas's layout file, `canvas-<id>/canvas.dohc.json`. */
export function isCanvasLayoutPath(path: string): boolean {
  const slash = path.lastIndexOf("/");
  return (
    pathCollisionKey(path.slice(slash + 1)) === "canvas.dohc.json" &&
    CanvasFolder.safeParse(pathCollisionKey(path.slice(0, slash))).success
  );
}

export function isCanvasDrawing(path: string): boolean {
  const key = pathCollisionKey(path);
  const folder = key.split("/", 1)[0]!;
  return CanvasFolder.safeParse(folder).success && key === pathCollisionKey(inkPath(folder));
}

// A list folder is one holding a Data Collection's dataset.json or a Document
// Collection's collection.yaml.
const LIST_MARKERS = ["dataset.json", "collection.yaml"];

/** The list folder inside a canvas folder that this marker path names, or null. */
export function canvasListFolderOf(path: string): string | null {
  const slash = path.lastIndexOf("/");
  if (slash < 0 || !LIST_MARKERS.includes(pathCollisionKey(path.slice(slash + 1)))) return null;
  const folder = path.slice(0, slash);
  // A marker at the canvas folder's own top names the whole canvas, which a share then leaves out.
  return inCanvasFolder(folder) ? folder : null;
}
