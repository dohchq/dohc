import { isCanvasBackground } from "@dohc/workspace-contracts/canvas";
import { isWorkCard, type Layout } from "../../canvasLayout";
import { overlaps, sameBounds } from "../../canvasPlacement";
import { dirnameOf } from "../path";
import { isImage } from "./canvasImageCompareModel";
import { inCanvasOrder } from "./canvasPlayModel";
import { insideFolders } from "./fileScope";
import { enclosingBounds } from "./stageGeometry";
import type { Bounds, CanvasContext, Placement, Source } from "./types";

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

// Keep small compositions intact. On a large canvas show the area around
// this place at a useful scale, preserving gaps and clipping (never moving)
// its neighbours. Navigation still works on the full reading order.
export function wallView(frames: Picture[], whole: Bounds, target: Picture) {
  const b = target.bounds;
  // Allow a four-by-three grid and its gutters to fit as a whole.
  if (whole.width <= 4.5 * b.width && whole.height <= 3.25 * b.height)
    return { box: whole, visible: frames };

  const width = 4 * b.width;
  const height = 2.8 * b.height;
  const area = {
    x: whole.width <= width ? whole.x : b.x - (width - b.width) / 2,
    y: whole.height <= height ? whole.y : b.y - (height - b.height) / 2,
    width,
    height,
  };
  const visible = frames.filter((p) => overlaps(p.bounds, area));
  // An isolated picture can use the entire preview. Remove empty margins
  // before fitting, including the far side of the first or last row.
  const local = enclosingBounds(visible.map((p) => p.bounds));
  const x = Math.max(area.x, local.x);
  const y = Math.max(area.y, local.y);
  const box = {
    x,
    y,
    width: Math.min(area.x + width, local.x + local.width) - x,
    height: Math.min(area.y + height, local.y + local.height) - y,
  };
  return { box, visible };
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
