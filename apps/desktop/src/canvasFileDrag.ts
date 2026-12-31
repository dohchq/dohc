import type { DragCanvasFilePayload } from "./ipc/contracts/files";

// Only ordinary photos and PDFs. In particular an SVG or a web page isn't
// interchangeable with an attachment containing the displayed pixels.
export function isCanvasDragFile(path: string) {
  return /\.(?:pdf|png|jpe?g)$/i.test(path) && !path.split("/").some((s) => s.startsWith("."));
}

export function dragIdentity(input: DragCanvasFilePayload) {
  return JSON.stringify([
    input.workspaceId,
    input.channelId,
    input.cardId,
    input.reference,
    input.path,
    input.expectedObjectId,
  ]);
}
