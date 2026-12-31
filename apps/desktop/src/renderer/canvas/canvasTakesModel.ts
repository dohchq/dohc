import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { isReservedPath, isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";
import type { Placement, Source } from "./types";

export type TakeNote = Placement & { source: Extract<Source, { kind: "file" }> };

export function canTakeNotes(
  selected: readonly Placement[],
): selected is readonly [TakeNote] | readonly [TakeNote, TakeNote] {
  if (selected.length !== 1 && selected.length !== 2) return false;
  const paths = new Set<string>();
  for (const { source } of selected) {
    if (
      source?.kind !== "file" ||
      fileKindForPath(source.path).displayKind !== "markdown" ||
      !isSafeRelativePath(source.path) ||
      isReservedPath(source.path)
    )
      return false;
    paths.add(pathCollisionKey(source.path));
  }
  const [a, b] = selected;
  return (
    paths.size === selected.length &&
    (!b || (a!.id !== b.id && (!a!.reference || a!.reference !== b.reference)))
  );
}
