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
import { readLayout } from "./marker";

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
  // It runs behind whatever screen shows, so it goes last, and takes no place among the layouts the canvas reads.
  const last = { order: 0 };
  const { value } = await readLayout(signIn.client, workspaceId, id, signal, last);
  if (
    signal.aborted ||
    !signIn.isCurrent() ||
    value.status !== "ready" ||
    value.layout.deleted ||
    value.layout.roomId !== roomId ||
    value.layout.channelName !== channelName
  )
    return null;
  // If the server applied this capture just before a restart, reuse the
  // widget's bounds. Let the server confirm the marker and file identities
  // even then. A matching layout alone isn't proof of either.
  const existing = value.layout.cards.find((card) => card.id === requestId);
  const source = { kind: "file", path: page.path, objectId: page.objectId } as const;
  const bounds = existing?.bounds ?? boundsBesideRoom(value.layout.cards, widgetSize(source));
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
    (result.insertedCard?.id === requestId || (existing && !result.insertedCard))
    ? value.layout.title
    : null;
}
