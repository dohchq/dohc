import { bytesToBase64 } from "./base64";
import { isExcalidrawAssetMimeType } from "@dohc/excalidraw-scene";
import type { BinaryFileData } from "@excalidraw/excalidraw/types";
import type { ArtifactAssetDescriptor } from "@dohc/workspace-engine-client";

export function sameArtifactAssetDescriptor(
  left: ArtifactAssetDescriptor,
  right: ArtifactAssetDescriptor,
): boolean {
  return (
    left.id === right.id &&
    left.mimeType === right.mimeType &&
    left.created === right.created &&
    left.ref === right.ref &&
    left.sha256 === right.sha256 &&
    left.lastRetrieved === right.lastRetrieved &&
    left.version === right.version
  );
}

export function binaryFileDataFromArtifact(
  expected: ArtifactAssetDescriptor,
  loaded: {
    descriptor: ArtifactAssetDescriptor;
    bytes: Uint8Array;
  },
): BinaryFileData | null {
  if (!sameArtifactAssetDescriptor(loaded.descriptor, expected)) return null;
  const { mimeType } = expected;
  if (!isExcalidrawAssetMimeType(mimeType)) return null;
  return {
    id: expected.id as BinaryFileData["id"],
    mimeType,
    dataURL: `data:${mimeType};base64,${bytesToBase64(loaded.bytes)}` as BinaryFileData["dataURL"],
    created: expected.created,
    ...(expected.lastRetrieved === undefined ? {} : { lastRetrieved: expected.lastRetrieved }),
    ...(expected.version === undefined ? {} : { version: expected.version }),
  };
}
