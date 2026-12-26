export { editableStem as sketchTitle } from "../server/fileWrites";
import type { WorkspaceFile } from "../server/workspaceReads";

export function uniqueSketchPath(files: readonly WorkspaceFile[]): string {
  const used = new Set(files.map((f) => f.path.toLowerCase()));
  if (!used.has("untitled.excalidraw")) return "Untitled.excalidraw";
  for (let i = 2; ; i += 1) {
    const candidate = `Untitled ${i}.excalidraw`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
