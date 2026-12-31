import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { isCaptureRecoveryOrigin } from "@dohc/workspace-contracts/engine";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { computeTextDiff } from "@dohc/workspace-contracts/text-diff";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import type { EngineMomentDetailRecord, EngineMomentRecord } from "../../ipc/bridgeContract";
import type { Bounds, Camera, Placement, Point } from "./types";

export function ownedPage(path: string) {
  return (
    fileKindForPath(path).displayKind === "markdown" &&
    !isSharedWithMePath(path) &&
    classifyEngineFilePath(path).kind === "tracked"
  );
}

export type LensPage = Placement & { source: { kind: "file"; path: string } };

export function pageAt(pages: readonly LensPage[], point: Point) {
  // Hit the frontmost page. A browser, drawing or app is never a lens target.
  let hit: LensPage | undefined;
  for (const page of pages) {
    const { x, y, width, height } = page.bounds;
    if (
      point.x >= x &&
      point.x <= x + width &&
      point.y >= y &&
      point.y <= y + height &&
      (!hit || page.z >= hit.z)
    )
      hit = page;
  }
  return hit;
}

export function onScreen(bounds: Bounds, camera: Camera): Bounds {
  return {
    x: bounds.x * camera.zoom + camera.x,
    y: bounds.y * camera.zoom + camera.y,
    width: bounds.width * camera.zoom,
    height: bounds.height * camera.zoom,
  };
}

// Follow a page by engine identity, including earlier names of that page. A
// path can belong to a different page today. Kept drafts aren't saves.
export function pageSaves(moments: EngineMomentRecord[], objectId: string) {
  return moments.filter(
    (m) =>
      m.objectId === objectId &&
      m.versionId === "main" &&
      !m.protected &&
      !m.fromOutsideFolder &&
      !isCaptureRecoveryOrigin(m.origin) &&
      m.operation !== "delete" &&
      m.contentKind !== "binary" &&
      ownedPage(m.path),
  );
}

export type Save = { moment: EngineMomentRecord; before?: boolean };

export const saveKey = ({ moment, before }: Save) =>
  JSON.stringify([moment.objectId, moment.id, !!before]);

// The detail IPC doesn't normally include an object id. Bind its answer to
// the exact permitted summary that was chosen, even after a rename.
export function savedText(save: Save, detail: EngineMomentDetailRecord | null) {
  const m = save.moment;
  if (
    !detail ||
    detail.protected ||
    detail.fromOutsideFolder ||
    detail.id !== m.id ||
    detail.versionId !== "main" ||
    detail.path !== m.path ||
    detail.operation !== m.operation ||
    (detail.objectId !== undefined && detail.objectId !== m.objectId)
  )
    return null;
  if (save.before) return detail.beforeBinary ? null : detail.beforeText;
  return detail.afterBinary ? null : detail.afterText;
}

export type Passage = { past: string; latest: string; offset: number; latestOffset: number };

// Keep the two sides of one edit together. Recoverable text must be a real,
// contiguous passage. Never copy a diff's omission markers or treat the first
// part of a large comparison as a complete change.
export function compareSaves(past: string, latest: string) {
  const diff = computeTextDiff(past, latest);
  const passages: Passage[] = [];
  if (diff.degraded || diff.hiddenLines) return { passages, large: true };
  let removed: string[] = [];
  let added: string[] = [];
  // Textarea offsets count UTF-16 units with every line ending normalized to LF.
  let offset = 0;
  let latestOffset = 0;
  function flush() {
    const passage = { past: removed.join("\n"), latest: added.join("\n"), offset, latestOffset };
    if (passage.past.trim() || passage.latest.trim()) passages.push(passage);
    if (removed.length) offset += passage.past.length + 1;
    if (added.length) latestOffset += passage.latest.length + 1;
    removed = [];
    added = [];
  }
  for (const line of diff.lines) {
    if (line.kind === "removed") removed.push(line.text);
    else if (line.kind === "added") added.push(line.text);
    else {
      flush();
      offset += line.text.length + 1;
      latestOffset += line.text.length + 1;
    }
  }
  flush();
  return { passages, large: false };
}
