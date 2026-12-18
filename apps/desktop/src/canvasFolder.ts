export const inkPath = (folder: string) =>
  folder + "/Drawing-" + folder.slice("canvas-".length) + ".excalidraw";

export function isCanvasFolder(path: string | undefined): boolean {
  return path !== undefined && /^canvas-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(path);
}

// A canvas's own layout file. The window and canvas operations change it.
export function isCanvasLayoutPath(path: string): boolean {
  const [folder, name, ...rest] = path.split("/");
  return rest.length === 0 && name?.toLowerCase() === "canvas.dohc.json" && isCanvasFolder(folder);
}
