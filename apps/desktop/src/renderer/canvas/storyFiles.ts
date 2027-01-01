import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import {
  isReservedPath,
  isSafeRelativePath,
  isSharedWithMePath,
} from "@dohc/workspace-contracts/workspace-paths";
import type { TakeNote } from "./canvasTakesModel";
import type { Placement } from "./types";

export type PlacedFile = TakeNote & { reference: string };

export function isPlacedFile(p: Placement): p is PlacedFile {
  if (!p.reference || p.source?.kind !== "file" || p.privateThread || p.decision) return false;
  return ordinaryFile(p.source.path);
}

export function ordinaryFile(path: string) {
  return (
    isSafeRelativePath(path) &&
    !isSharedWithMePath(path) &&
    !isReservedPath(path) &&
    !path.split("/").some((segment) => segment.startsWith(".")) &&
    classifyEngineFilePath(path).kind === "tracked"
  );
}

export type StoryFile = PlacedFile;

// Play can pass through a browser, list or app. A copy takes only the
// selected ordinary notes and still pictures, in the same reading order.
export function canPack(p: Placement): p is StoryFile {
  if (!isPlacedFile(p)) return false;
  const { path } = p.source;
  return (
    fileKindForPath(path).displayKind === "markdown" ||
    /\.(?:png|jpe?g|svg|webp|avif|gif|bmp)$/i.test(path)
  );
}
