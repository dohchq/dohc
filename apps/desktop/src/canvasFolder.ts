import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
export { inkPath, isCanvasFolder } from "@dohc/workspace-contracts/canvas";

// A canvas's own layout file. The window and canvas operations change it.
export function isCanvasLayoutPath(path: string): boolean {
  const [folder, name, ...rest] = path.split(/[\\/]/);
  return rest.length === 0 && name === "canvas.dohc.json" && isCanvasFolder(folder);
}
