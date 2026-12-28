import {
  ArrangeCanvas,
  boundsBesideRoom,
  Layout,
  marker,
  widgetSize,
} from "@dohc/workspace-contracts/canvas";
import { z } from "zod";
import type { SignIn } from "../../server/account";
import type { Model } from "../../server/api";
import { fileWriteOperations } from "../../server/fileWrites";
import { canvasView } from "./marker";

/** Kept with the capture. A canvas with the same title or folder is not enough. */
export const CaptureCanvas = z.strictObject({
  id: ArrangeCanvas.shape.id,
  objectId: ArrangeCanvas.shape.objectId,
  roomId: ArrangeCanvas.shape.roomId,
  channelName: ArrangeCanvas.shape.channelName,
  title: Layout.shape.title,
});
export type CaptureCanvas = Model<typeof CaptureCanvas>;

/** Place the Incoming page once. A retry after a crash uses the same operation and widget IDs. */
export async function placeCapture(
  signIn: SignIn,
  workspaceId: string,
  canvas: CaptureCanvas,
  requestId: string,
  page: { path: string; objectId: string },
  signal: AbortSignal,
) {
  const { id, objectId, roomId, channelName } = canvas;
  const { value } = await canvasView(id, objectId).read(signIn.client, workspaceId, signal);
  if (
    signal.aborted ||
    !signIn.isCurrent() ||
    value.status !== "ready" ||
    value.layout.deleted ||
    value.layout.roomId !== roomId ||
    value.layout.channelName !== channelName
  )
    return null;
  // A restart can land between the server commit and removing the queued
  // capture. Its widget may have moved since then. Never place it again.
  if (value.layout.cards.some((card) => card.id === requestId)) return value.layout.title;
  const source = { kind: "file", path: page.path, objectId: page.objectId } as const;
  const bounds = boundsBesideRoom(value.layout.cards, widgetSize(source));
  const result = await fileWriteOperations(signIn.client, workspaceId).arrangeCanvas(
    {
      id,
      objectId,
      roomId,
      channelName,
      requestId,
      changes: [],
      additions: [{ id: requestId, bounds, source }],
    },
    signal,
  );
  return result.ok &&
    result.path === marker(id) &&
    result.objectId === objectId &&
    result.insertedCard?.id === requestId
    ? value.layout.title
    : null;
}
