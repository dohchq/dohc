import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { isReservedPath, isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";
import type { Placement, Source } from "./types";
import { inCanvasOrder } from "./canvasPlayModel";

type ImageFile = Extract<Source, { kind: "file" }>;

export function isImage(source: Placement["source"]): source is ImageFile {
  if (source?.kind !== "file") return false;
  const { path } = source;
  // CanvasFile also previews AVIF and BMP, which have no image glyph in the Library.
  return (
    (fileKindForPath(path).displayKind === "image" || /\.(avif|bmp)$/i.test(path)) &&
    isSafeRelativePath(path) &&
    !isReservedPath(path)
  );
}

export function imagePair(selected: readonly Placement[]): [ImageFile, ImageFile] | null {
  if (selected.length !== 2) return null;
  const [a, b] = inCanvasOrder(selected);
  if (a.id === b.id || !isImage(a.source) || !isImage(b.source)) return null;
  if (a.source.path === b.source.path) return null;
  if (a.source.expectedObjectId && a.source.expectedObjectId === b.source.expectedObjectId) {
    return null;
  }
  return [a.source, b.source];
}

export function canCompareImages(selected: readonly Placement[]): boolean {
  return imagePair(selected) !== null;
}
