// Images in a live Sketch. The Sketch's Y.Doc never carries image bytes: an
// image element names a file, and an asset record says where the engine keeps
// that file. Both ways in, a file someone picks, pastes or drops and an
// element pasted from another drawing, store the bytes first, then write the
// record, then the element, so no reader meets an image it cannot load.
import type { FoldedScene } from "@dohc/excalidraw-scene";
import type { ArtifactAssetDescriptor } from "@dohc/workspace-engine-client";
import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import type {
  BinaryFileData,
  DataURL,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";
import type * as Y from "yjs";
import {
  MAX_CANVAS_FILE_BYTES,
  sketchTooLargeWords,
} from "../../workspaces/workspaceEngineCaptureLimits";
import { base64ToBytes, bytesToBase64 } from "../base64";
import { binaryFileDataFromArtifact } from "../excalidrawAssets";
import type { ExcalidrawSceneBinding } from "./excalidrawSceneAdapter";
import type { UseEngineDoc } from "./useEngineDoc";

/** The open Sketch's image storage. `useEngineDoc(workspaceId, path)` supplies it. */
export type SketchImageStore = Pick<
  UseEngineDoc,
  "readArtifactAsset" | "addImage" | "flushPendingLocalUpdates"
>;

export type SketchImages = {
  /** Pass to Excalidraw. Stores the file, then answers with the id to use. */
  generateIdForFile(file: File): Promise<string>;
  /** Write a canvas change to the Sketch, leaving out images still being stored. */
  apply(change: {
    elements: readonly unknown[];
    appState: Record<string, unknown>;
    files: Record<string, unknown>;
  }): void;
  /** What to show for these Sketch elements: them, and this canvas's images still being stored. */
  shown(elements: readonly unknown[]): readonly unknown[];
  /** Load the images the Sketch shows that this canvas does not have yet. */
  load(): void;
  /** Load again what failed to load. */
  retry(): void;
  /** Start. The answer stops: nothing still under way changes the Sketch after that. */
  connect(): () => void;
};

type CanvasImage = { id: string; fileId: string | null; isDeleted: boolean };

const LOADS_AT_ONCE = 4;
// Room for what an image writes beside its bytes, as the engine allows.
const IMAGE_ENTRY_BYTES = 4 * 1024;
// Excalidraw scales a larger image down to this before it adds it.
const MAX_IMAGE_SIDE = 1440;
const SCALED_QUALITY = 0.92;

const NOT_ADDED = "dohc could not add this image. Try again.";
const SKETCH_CLOSED = "dohc could not add this image. Open the sketch again, then add it.";

/** A reason worth showing as it is. Anything else reads as `NOT_ADDED`. */
class SketchImageError extends Error {}

// Panes of one Sketch share its size limit, so they share a queue, and the
// saved size of what they stored and have not added yet.
type PendingImages = { last: Promise<unknown>; reserved: Map<string, number> };
const pendingByDoc = new WeakMap<Y.Doc, PendingImages>();

function pendingFor(doc: Y.Doc): PendingImages {
  let pending = pendingByDoc.get(doc);
  if (!pending) {
    pending = { last: Promise.resolve(), reserved: new Map() };
    pendingByDoc.set(doc, pending);
  }
  return pending;
}

export function createSketchImages(input: {
  scene: Pick<ExcalidrawSceneBinding, "doc" | "current" | "addAsset" | "apply">;
  /** The transaction origin this canvas writes with. */
  origin: unknown;
  getApi: () => ExcalidrawImperativeAPI | null;
  store: () => SketchImageStore | undefined;
  canEdit: () => boolean;
  onLoadFailures?: (count: number) => void;
}): SketchImages {
  const { scene, origin, getApi, store, canEdit } = input;
  const pending = pendingFor(scene.doc);
  const reservedHere = new Set<string>();
  const storing = new Set<string>();
  const loaded = new Set<string>();
  const loading = new Set<string>();
  const failed = new Set<string>();
  const waiting: ArtifactAssetDescriptor[] = [];
  // Changes when this canvas connects or stops, so work begun before a stop
  // finds out that it no longer counts.
  let session: object | null = null;

  const release = (id: string): void => {
    if (reservedHere.delete(id)) pending.reserved.delete(id);
  };

  /** Store a file, then record it in the Sketch. */
  const add = (file: { id: string; mimeType: string; bytes: Uint8Array }): Promise<void> => {
    const begun = session;
    const assertOpen = (): void => {
      if (begun === null || session !== begun || !canEdit()) {
        throw new SketchImageError(SKETCH_CLOSED);
      }
    };
    const turn = pending.last.then(async () => {
      assertOpen();
      const images = store();
      if (!images) throw new SketchImageError(SKETCH_CLOSED);
      // The size limit is on the whole Sketch, so the engine must have every
      // earlier image first.
      await images.flushPendingLocalUpdates();
      assertOpen();
      const before = scene.current();
      const record = before.assets[file.id];
      if (record && showsFile(before, file.id)) return;
      let reservedBytes = 0;
      for (const [id, bytes] of pending.reserved) if (id !== file.id) reservedBytes += bytes;
      const added = await images.addImage({
        ...file,
        created: record?.created ?? Date.now(),
        reservedBytes,
      });
      assertOpen();
      if (added.status === "unavailable") throw new SketchImageError(SKETCH_CLOSED);
      if (added.status === "too-large") {
        throw new SketchImageError(
          sketchTooLargeWords("The sketch would be", added.actualBytes, added.limitBytes),
        );
      }
      scene.addAsset(added.asset, origin);
      pending.reserved.set(
        file.id,
        dataUrlLength(file.mimeType, file.bytes.byteLength) + IMAGE_ENTRY_BYTES,
      );
      reservedHere.add(file.id);
    });
    pending.last = turn.catch(() => undefined);
    return turn;
  };

  /** The picture of an image cut before it loaded. The Sketch still has its file. */
  const storedPicture = async (fileId: string): Promise<string | undefined> => {
    const begun = session;
    const asset = scene.current().assets[fileId];
    const answer = asset && (await store()?.readArtifactAsset(asset));
    const file = answer && binaryFileDataFromArtifact(asset, answer);
    if (session !== begun) throw new SketchImageError(SKETCH_CLOSED);
    if (file) getApi()?.addFiles([file]);
    return file?.dataURL;
  };

  /** Store the file of a pasted element, whichever drawing it came from. */
  const addPasted = async (fileId: string, dataUrl: string | undefined): Promise<void> => {
    if (storing.has(fileId)) return;
    storing.add(fileId);
    const begun = session;
    try {
      const file = fileOfDataUrl(dataUrl ?? (await storedPicture(fileId)) ?? "");
      if (!file) throw new SketchImageError(NOT_ADDED);
      assertCanFit(file.bytes.byteLength);
      await add({ id: fileId, ...file });
      if (session !== begun || !canEdit()) throw new SketchImageError(SKETCH_CLOSED);
      loaded.add(fileId);
      const api = getApi();
      if (api)
        write({
          elements: api.getSceneElementsIncludingDeleted(),
          appState: {},
          files: api.getFiles(),
        });
    } catch (error) {
      const api = getApi();
      if (session !== begun || !api) return;
      const inSketch = elementIds(scene.current());
      api.updateScene({
        elements: api
          .getSceneElementsIncludingDeleted()
          .filter((element) => canvasImage(element)?.fileId !== fileId || inSketch.has(element.id)),
        appState: { errorMessage: shownReason(error) },
        // Undoing the next change must not bring it back.
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    } finally {
      storing.delete(fileId);
    }
  };

  const write: SketchImages["apply"] = ({ elements, appState, files }) => {
    const before = scene.current();
    const pasted = new Map<string, string | undefined>();
    scene.apply({
      elements,
      appState,
      origin,
      waits: (element) => {
        const image = canvasImage(element);
        if (!image) return false;
        // One that left the canvas before it reached the Sketch never was in it.
        if (image.isDeleted || image.fileId === null) return true;
        if (pending.reserved.has(image.fileId) || showsFile(before, image.fileId)) return false;
        const dataUrl = (files[image.fileId] as Partial<BinaryFileData> | undefined)?.dataURL;
        // A file the Sketch no longer shows does not count toward its size, so
        // it goes through the size check again.
        pasted.set(image.fileId, dataUrl);
        return true;
      },
    });
    for (const [fileId, dataUrl] of pasted) void addPasted(fileId, dataUrl);
    if (reservedHere.size === 0) return;
    const images = elements.flatMap((element) => canvasImage(element) ?? []);
    const unplaced = images.some((image) => !image.isDeleted && image.fileId === null);
    const now = scene.current();
    for (const id of reservedHere) {
      const coming = unplaced || images.some((image) => !image.isDeleted && image.fileId === id);
      if (showsFile(now, id) || !coming) release(id);
    }
  };

  const pump = (): void => {
    while (loading.size < LOADS_AT_ONCE && waiting.length > 0) {
      const asset = waiting.shift()!;
      loading.add(asset.id);
      const begun = session;
      const read = store()?.readArtifactAsset(asset) ?? Promise.reject(new Error(SKETCH_CLOSED));
      void read
        .then((answer) => {
          if (session !== begun) return;
          const file = binaryFileDataFromArtifact(asset, answer);
          // One that reads but cannot show is still a missing image.
          if (!file) throw new Error("The image cannot be shown.");
          getApi()?.addFiles([file]);
          loaded.add(asset.id);
        })
        .catch(() => {
          if (session === begun) failed.add(asset.id);
        })
        .finally(() => {
          if (session !== begun) return;
          loading.delete(asset.id);
          pump();
          if (loading.size === 0) input.onLoadFailures?.(failed.size);
        });
    }
  };

  const load = (): void => {
    if (session === null || !getApi()) return;
    const { elements, assets } = scene.current();
    const queued = new Set(waiting.map((asset) => asset.id));
    for (const element of elements) {
      const image = canvasImage(element);
      if (!image || image.isDeleted || image.fileId === null) continue;
      const id = image.fileId;
      const asset = assets[id];
      if (!asset || loaded.has(id) || loading.has(id) || failed.has(id) || queued.has(id)) continue;
      queued.add(id);
      waiting.push(asset);
    }
    pump();
  };

  return {
    async generateIdForFile(file) {
      try {
        const begun = session;
        const image = await prepareImage(file);
        await add(image);
        const api = getApi();
        if (session !== begun || !api) throw new SketchImageError(SKETCH_CLOSED);
        // Excalidraw uses the bytes already under an id over the file it was
        // given, so what it shows is what was stored.
        api.addFiles([
          {
            id: image.id as BinaryFileData["id"],
            mimeType: image.mimeType as BinaryFileData["mimeType"],
            dataURL: `data:${image.mimeType};base64,${bytesToBase64(image.bytes)}` as DataURL,
            created: Date.now(),
          },
        ]);
        loaded.add(image.id);
        return image.id;
      } catch (error) {
        throw new Error(shownReason(error));
      }
    },
    apply: write,
    shown(elements) {
      const inSketch = new Set(elements.map((element) => (element as { id: string }).id));
      const here = (getApi()?.getSceneElementsIncludingDeleted?.() ?? []).filter(
        (element) => canvasImage(element) !== null && !inSketch.has(element.id),
      );
      return here.length === 0 ? elements : [...elements, ...here];
    },
    load,
    retry() {
      failed.clear();
      input.onLoadFailures?.(0);
      load();
    },
    connect() {
      const opened = {};
      session = opened;
      return () => {
        if (session !== opened) return;
        session = null;
        for (const id of [...reservedHere]) release(id);
        waiting.length = 0;
        loading.clear();
        failed.clear();
        loaded.clear();
      };
    },
  };
}

function shownReason(error: unknown): string {
  return error instanceof SketchImageError ? error.message : NOT_ADDED;
}

function canvasImage(element: unknown): CanvasImage | null {
  const { id, type, fileId, isDeleted } = element as Record<string, unknown>;
  if (type !== "image") return null;
  return {
    id: id as string,
    fileId: typeof fileId === "string" ? fileId : null,
    isDeleted: isDeleted === true,
  };
}

function elementIds(scene: FoldedScene): Set<string> {
  return new Set(scene.elements.map((element) => element.id));
}

function showsFile(scene: FoldedScene, fileId: string): boolean {
  return scene.elements.some((element) => {
    const image = canvasImage(element);
    return image !== null && !image.isDeleted && image.fileId === fileId;
  });
}

function dataUrlLength(mimeType: string, byteLength: number): number {
  return `data:${mimeType};base64,`.length + Math.ceil(byteLength / 3) * 4;
}

/** Refuse an image larger than a whole Sketch before reading or sending it. */
function assertCanFit(byteLength: number): void {
  if (byteLength > MAX_CANVAS_FILE_BYTES) {
    throw new SketchImageError(sketchTooLargeWords("It is", byteLength, MAX_CANVAS_FILE_BYTES));
  }
}

function fileOfDataUrl(dataUrl: string): { mimeType: string; bytes: Uint8Array } | null {
  const parts = /^data:([^;,]+);base64,(.+)$/su.exec(dataUrl);
  if (!parts) return null;
  try {
    return { mimeType: parts[1]!, bytes: base64ToBytes(parts[2]!) };
  } catch {
    return null;
  }
}

async function prepareImage(
  file: File,
): Promise<{ id: string; mimeType: string; bytes: Uint8Array }> {
  const image = await scaledDown(file);
  assertCanFit(image.size);
  const bytes = new Uint8Array(await image.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  // The same picture is the same file, however often it is added.
  const id = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { id, mimeType: image.type, bytes };
}

async function scaledDown(file: File): Promise<Blob> {
  if (file.type === "image/svg+xml") return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new SketchImageError("dohc could not read this image. Choose another file.");
  }
  try {
    const scale = MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height);
    if (scale >= 1) return file;
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    const context = canvas.getContext("2d");
    if (!context) return file;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const keepsType = ["image/jpeg", "image/webp"].includes(file.type);
    const scaled = await canvas.convertToBlob({
      type: keepsType ? file.type : "image/png",
      quality: SCALED_QUALITY,
    });
    return scaled.size < file.size ? scaled : file;
  } finally {
    bitmap.close();
  }
}
