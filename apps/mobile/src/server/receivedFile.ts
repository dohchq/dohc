import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { isSafeRasterImage } from "../pages/rasterImage";
import { segment } from "./api";
import { classifyFilePreview, encodeBase64, MAX_TEXT_PREVIEW_BYTES } from "./binaryFiles";
import { ServerError, type ServerClient } from "./client";
import { receivedPath, type OpenedCanvas } from "./receivedCanvases";

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
export type ReceivedFile =
  | { kind: "picture"; uri: string }
  | { kind: "text"; text: string }
  | { kind: "unavailable"; reason: string };

// A compressed photo can expand far beyond the phone's memory. Inspect the PNG header or
// the first JPEG frame before passing anything to the native decoder.
function pixels(bytes: Uint8Array, mime: string) {
  if (!isSafeRasterImage(mime, bytes)) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (mime === "image/png") {
    return bytes.length >= 24 && view.getUint32(12) === 0x49484452
      ? view.getUint32(16) * view.getUint32(20)
      : 0;
  }
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 255) {
    const code = bytes[at + 1]!;
    if (code === 255) {
      at++;
      continue;
    }
    if (code === 0xda || code === 0xd9) return 0;
    const length = view.getUint16(at + 2);
    if (length < 2 || at + 2 + length > bytes.length) return 0;
    if (code >= 0xc0 && code <= 0xc3)
      return length >= 8 ? view.getUint16(at + 5) * view.getUint16(at + 7) : 0;
    at += 2 + length;
  }
  return 0;
}

export async function readReceivedFile(
  client: ServerClient,
  canvas: OpenedCanvas,
  file: OpenedCanvas["files"][number],
  signal: AbortSignal,
): Promise<ReceivedFile> {
  const unavailable = (reason: string): ReceivedFile => ({ kind: "unavailable", reason });
  if (!file.revision) return unavailable(sharingWords.previewUnavailable);
  const mime = /\.png$/i.test(file.path)
    ? "image/png"
    : /\.jpe?g$/i.test(file.path)
      ? "image/jpeg"
      : null;
  if (!mime && (file.contentKind === "binary" || /\.(html?|xhtml|svgz?|pdf)$/i.test(file.path)))
    return unavailable(workspaceWords.filePreviewUnavailable);
  let bytes: Uint8Array;
  try {
    bytes = await client.bytes(
      "GET",
      receivedPath + "/" + segment(canvas.shareId) + "/files/" + segment(file.revision),
      undefined,
      {
        signal,
        maxBytes: mime ? MAX_PHOTO_BYTES : MAX_TEXT_PREVIEW_BYTES,
        explains413: true,
      },
    );
  } catch (error) {
    if (error instanceof ServerError && error.status === 413) {
      const detail = error.previewLimit;
      // The index may have grown since open. Retry the canvas without pinning this revision.
      if (detail?.unit === "files") throw error;
      if (detail?.unit === "bytes")
        return unavailable(sharingWords.previewSize(detail.actual, detail.limit, "bytes"));
      return unavailable(mime ? sharingWords.filePreviewLimit : workspaceWords.fileTextTooLarge);
    }
    throw error;
  }
  if (mime) {
    const count = pixels(bytes, mime);
    if (!count) return unavailable(workspaceWords.filePreviewUnavailable);
    if (!Number.isSafeInteger(count)) return unavailable(sharingWords.filePreviewLimit);
    if (count > MAX_PIXELS)
      return unavailable(sharingWords.previewSize(count, MAX_PIXELS, "pixels"));
    return { kind: "picture", uri: `data:${mime};base64,${encodeBase64(bytes)}` };
  }
  const preview = classifyFilePreview(file.path, bytes);
  return preview.kind === "text" || preview.kind === "csv"
    ? { kind: "text", text: preview.text }
    : unavailable(workspaceWords.filePreviewUnavailable);
}
