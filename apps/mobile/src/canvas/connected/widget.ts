import { marker, type ArrangeCanvas } from "@dohc/workspace-contracts/canvas";
import type { SignIn } from "../../server/account";
import type { Model } from "../../server/api";
import { fileWriteOperations } from "../../server/fileWrites";
import { writesIn } from "../../server/phoneWrites";
import { views, type WorkspaceData } from "../../server/workspaceData";
import { connectedCanvases, type CanvasCard, type ConnectedCanvas } from "./model";

export type ReadyCanvas = Extract<ConnectedCanvas, { status: "ready" }>;
export type Target = Pick<ArrangeCanvas, "id" | "objectId" | "roomId" | "channelName">;

export function targetOf({ id, objectId, roomId, layout }: ReadyCanvas): Target {
  return { id, objectId, roomId, channelName: layout.channelName };
}

export function matches(
  target: Target,
  canvas: ConnectedCanvas | null | undefined,
): canvas is ReadyCanvas {
  return (
    canvas?.status === "ready" &&
    canvas.id === target.id &&
    canvas.objectId === target.objectId &&
    canvas.roomId === target.roomId &&
    canvas.layout.channelName === target.channelName
  );
}

type Result =
  | { status: "added"; original?: CanvasCard }
  | { status: "removed" | "closed" | "refused" | "unconfirmed" };

// A lost reply can follow a successful write. Reconcile with the live canvas
// even on refusal. Never replay an Add that someone may already have removed.
export async function changeWidget(
  data: WorkspaceData,
  signIn: Pick<SignIn, "client" | "isCurrent">,
  input: Model<typeof ArrangeCanvas>,
): Promise<Result> {
  const current = () => writesIn(data) && data.isOpen() && signIn.isCurrent();
  const home = connectedCanvases(data, signIn);
  const read = () => home.snapshot().canvases.find((entry) => entry.id === input.id);
  if (!current()) return { status: "closed" };
  if (!matches(input, read())) return { status: "refused" };
  const response = await fileWriteOperations(signIn.client, data.workspaceId)
    .arrangeCanvas(input)
    .catch(() => null);
  if (!current()) return { status: "closed" };
  const view = views.canvas(input.id, input.objectId);
  try {
    await Promise.all([data.refresh(views.files), data.refresh(views.chats), data.refresh(view)]);
    if (!current()) return { status: "closed" };
    // A live feed change during a read can supersede the marker response.
    if (data.state(view).loading || data.state(view).stale) await data.refresh(view);
  } catch {
    return { status: "unconfirmed" };
  }
  if (!current()) return { status: "closed" };
  const canvas = read();
  if (
    !matches(input, canvas) ||
    data.state(views.files).loading ||
    data.state(views.chats).loading ||
    data.state(view).loading ||
    (response?.ok && (response.path !== marker(input.id) || response.objectId !== input.objectId))
  )
    return { status: "unconfirmed" };
  const addition = input.additions?.[0];
  const id = addition?.id ?? input.changes[0]!.before.id;
  const found = canvas.layout.cards.find((card) => card.id === id);
  if (!addition && !found) return { status: "removed" };
  if (addition && found) {
    // The relay chooses the opaque reference and z. The first read can
    // already include a desktop edit, so never use it as Undo's before.
    const original = response?.ok && response.insertedCard;
    return original && JSON.stringify(original) === JSON.stringify(found)
      ? { status: "added", original }
      : { status: "added" };
  }
  return { status: response?.ok === false ? "refused" : "unconfirmed" };
}
