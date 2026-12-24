import { createHash } from "node:crypto";

export const DRAWING_PICTURE_PATH = /^assets\/excalidraw\/[0-9a-f]{64}\/[^/]+$/u;

/** The folder the engine keeps one drawing's pictures in (`scene_asset_directory` in Rust). */
export function drawingPictureFolder(
  workspaceId: string,
  versionId: string,
  drawingObjectId: string,
): string {
  const owner = createHash("sha256").update("dohc:excalidraw-asset-owner:v1\0");
  for (const field of [workspaceId, versionId, drawingObjectId]) {
    const bytes = Buffer.from(field, "utf8");
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    owner.update(length).update(bytes);
  }
  return `assets/excalidraw/${owner.digest("hex")}`;
}
