import { bytesToBase64 } from "../base64";
import { bridge } from "../bridge";

// Leave room for the rest of the story. 768 KiB takes 1 MiB in base64.
const TARGET_BYTES = 768 * 1024;
const LONG_EDGE = 2048;
// A full RGBA frame at this size is 256 MiB, before resizing for the reader.
const MAX_RASTER_PIXELS = 64 * 1024 * 1024;

type PictureFile = { path: string; expectedObjectId?: string };

async function readPicture(
  workspaceId: string,
  { path, expectedObjectId }: PictureFile,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const api = bridge();
  const request = { workspaceId, requestId: crypto.randomUUID() };
  const cancel = () => {
    void api.readDocumentPreview({ ...request, cancel: true }).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await api.readDocumentPreview({
      ...request,
      relativePath: path,
      picture: { expectedObjectId },
    });
    signal.throwIfAborted();
    if (result.kind !== "picture") throw new Error("Could not open this picture for export.");
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

const unreadablePicture = () =>
  new Error("Could not read this picture. Check that it opens, then try again.");

// Keep the original in image mode and only for the lifetime of the paint.
// Compare needs the original pixels before the story encoder reduces them.
export async function withPicture<T>(
  workspaceId: string,
  file: PictureFile,
  signal: AbortSignal,
  paint: (image: HTMLImageElement, mediaType: string) => T | Promise<T>,
): Promise<T> {
  const { mediaType, bytes } = await readPicture(workspaceId, file, signal);
  signal.throwIfAborted();
  const image = new Image();
  const loaded = Promise.withResolvers<void>();
  const unreadable = unreadablePicture();
  image.onload = () => loaded.resolve();
  image.onerror = () => loaded.reject(unreadable);
  const cancel = () => {
    loaded.reject(signal.reason);
    image.removeAttribute("src");
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    image.src = `data:${mediaType};base64,${bytesToBase64(bytes)}`;
    await loaded.promise;
    signal.throwIfAborted();
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!width || !height) throw unreadable;
    const vector = mediaType === "image/svg+xml";
    if (!vector && width * height > MAX_RASTER_PIXELS) {
      const limit = MAX_RASTER_PIXELS.toLocaleString();
      const actual = (width * height).toLocaleString();
      throw new Error(`Export allows ${limit} pixels per photo. This one has ${actual} pixels.`);
    }
    await image.decode();
    signal.throwIfAborted();
    const result = await paint(image, mediaType);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException) throw unreadable;
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    image.removeAttribute("src");
  }
}

export async function storyPicture(
  workspaceId: string,
  file: PictureFile,
  signal: AbortSignal,
): Promise<string> {
  return withPicture(workspaceId, file, signal, (image, mediaType) =>
    encodePicture(image, mediaType, signal),
  );
}

// Only a fresh encoding of the displayed pixels can leave here, even for
// an already tiny PNG or JPEG.
async function encodePicture(image: HTMLImageElement, mediaType: string, signal: AbortSignal) {
  const canvas = new OffscreenCanvas(1, 1);
  try {
    const { naturalWidth: width, naturalHeight: height } = image;
    const vector = mediaType === "image/svg+xml";
    const scale = Math.min(vector ? Infinity : 1, LONG_EDGE / Math.max(width, height));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not draw this picture for export.");
    const draw = (factor: number) => {
      canvas.width = Math.max(1, Math.round(width * factor));
      canvas.height = Math.max(1, Math.round(height * factor));
      context.imageSmoothingQuality = "high";
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
    };
    draw(scale);
    // Keep lettering and line art lossless when it fits. Try the full
    // resolution in WebP before reducing detail in a large photograph.
    let encoded = await canvas.convertToBlob({
      type: vector || mediaType === "image/png" ? "image/png" : "image/webp",
      quality: 0.92,
    });
    signal.throwIfAborted();
    if (encoded.size > TARGET_BYTES && encoded.type === "image/png") {
      encoded = await canvas.convertToBlob({ type: "image/webp", quality: 0.92 });
      signal.throwIfAborted();
    }
    if (encoded.size > TARGET_BYTES) {
      draw(scale * Math.sqrt(TARGET_BYTES / encoded.size));
      encoded = await canvas.convertToBlob({ type: "image/webp", quality: 0.84 });
    }
    if (encoded.type !== "image/png" && encoded.type !== "image/webp") throw unreadablePicture();
    const pixels = new Uint8Array(await encoded.arrayBuffer());
    signal.throwIfAborted();
    return `data:${encoded.type};base64,${bytesToBase64(pixels)}`;
  } finally {
    canvas.width = 0;
  }
}
