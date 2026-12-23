import { isCanvasFile } from "@dohc/workspace-contracts/canvas";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { folderName } from "../canvas/connected/model";
import type { HomeRow } from "../home/homeModel";
import type { WorkspaceFile } from "../server/workspaceReads";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dir = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

export const sketchTitle = (path: string) => base(path).replace(/\.excalidraw$/i, "");

export function allSketchRows(
  files: readonly WorkspaceFile[],
  names?: ReadonlyMap<string, string>,
): HomeRow[] {
  const owners = new Set<string>();
  for (const f of files) if (base(f.path) === "dataset.json") owners.add(dir(f.path));
  // A path is owned when it, or a prefix of it that ends before a "/", holds a dataset: one set lookup per ancestor.
  const owned = (p: string) => {
    if (owners.size === 0) return false;
    for (let end = p.length; end >= 0; end = p.lastIndexOf("/", end - 1)) {
      if (owners.has(p.slice(0, end))) return true;
      if (end === 0) break;
    }
    return false;
  };
  return files
    .filter(
      (f) =>
        !isCanvasFile(f.path) &&
        !owned(f.path) &&
        fileKindForPath(f.path).displayKind === "drawing",
    )
    .sort(
      (a, b) => collator.compare(base(a.path), base(b.path)) || collator.compare(a.path, b.path),
    )
    .map((f) => ({
      kind: "sketch" as const,
      key: `sketch:${f.path}`,
      path: f.path,
      objectId: f.objectId,
      name: base(f.path),
      folder: folderName(dir(f.path), names),
    }));
}

export function uniqueSketchPath(files: readonly WorkspaceFile[]): string {
  const used = new Set(files.map((f) => f.path.toLowerCase()));
  if (!used.has("untitled.excalidraw")) return "Untitled.excalidraw";
  for (let i = 2; i < 10_000; i += 1) {
    const candidate = `Untitled ${i}.excalidraw`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `Untitled ${Date.now()}.excalidraw`;
}
