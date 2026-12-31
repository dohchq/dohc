import { isCanvasBackground } from "@dohc/workspace-contracts/canvas";
import { isWorkCard, type Layout } from "../../canvasLayout";
import { sameBounds } from "../../canvasPlacement";
import { dirnameOf } from "../path";
import { isImage } from "./canvasImageCompareModel";
import { inCanvasOrder } from "./canvasPlayModel";
import { insideFolders } from "./fileScope";
import type { CanvasContext, Placement, Source } from "./types";

export type PictureFile = Extract<Source, { kind: "file" }>;
export type Picture = Placement & { reference: string; source: PictureFile };

function ordinaryPicture(file: Placement["source"]): file is PictureFile {
  return (
    isImage(file) &&
    !file.path.split("/").some((part) => part.startsWith(".")) &&
    !isCanvasBackground(file.path)
  );
}

export function isWallPicture(p: Placement): p is Picture {
  return !!p.reference && !p.privateThread && !p.decision && ordinaryPicture(p.source);
}

export function pictureWall(
  placements: readonly Placement[],
  files: CanvasContext["files"],
  deletedFolders: ReadonlySet<string>,
  start: Picture,
) {
  const present = new Set<string>();
  for (const file of files) {
    if (
      file.kind === "file" &&
      ordinaryPicture({ kind: "file", path: file.path }) &&
      !insideFolders(deletedFolders, file.path)
    )
      present.add(file.path);
  }
  const frames = inCanvasOrder(
    placements.filter(isWallPicture).filter((p) => present.has(p.source.path)),
  );
  for (const p of frames) present.delete(p.source.path);
  // Keep the rest of the same shoot within reach, even in a large home.
  const folder = dirnameOf(start.source.path);
  const nearby: string[] = [];
  const other: string[] = [];
  for (const path of present) (dirnameOf(path) === folder ? nearby : other).push(path);
  return { frames, choices: nearby.concat(other) };
}

export function samePicture(before: Picture, now: Picture) {
  return (
    before.id === now.id &&
    before.reference === now.reference &&
    before.source.path === now.source.path &&
    before.source.expectedObjectId === now.source.expectedObjectId &&
    sameBounds(before.bounds, now.bounds)
  );
}

// Runs inside the desk's change callback, against the latest layout. The reference
// lookup can outlive a move, a relink, or someone placing this file elsewhere.
export function replacePicture(layout: Layout, target: Picture, reference: string): Layout {
  const card = layout.cards.find((c) => c.id === target.id);
  if (
    layout.deleted ||
    !card ||
    !isWorkCard(card) ||
    card.reference !== target.reference ||
    !sameBounds(card.bounds, target.bounds) ||
    layout.cards.some((c) => c.reference === reference)
  )
    return layout;
  const { view: _view, ...rest } = card;
  return { ...layout, cards: layout.cards.map((c) => (c === card ? { ...rest, reference } : c)) };
}
