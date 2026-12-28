import { marker, type ArrangeCanvas } from "@dohc/workspace-contracts/canvas";
import type { SignIn } from "../../server/account";
import type { Model } from "../../server/api";
import { fileWriteOperations } from "../../server/fileWrites";
import { views, type WorkspaceData } from "../../server/workspaceData";
import { readMarkerFirst } from "./marker";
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

export function unchanged(canvas: ReadyCanvas, before: CanvasCard) {
  const card = canvas.layout.cards.find((card) => card.id === before.id);
  return JSON.stringify(card) === JSON.stringify(before);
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
  allowed = () => true,
): Promise<Result> {
  const current = () => allowed() && data.isOpen() && signIn.isCurrent();
  const home = connectedCanvases(data, signIn);
  const read = () => home.snapshot().canvases.find((entry) => entry.id === input.id);
  if (!current()) return { status: "closed" };
  const view = views.canvas(input.id, input.objectId);
  async function refresh() {
    // A placement adds no file, so a list still on its way since launch will do.
    const files = data.refresh(views.files, { joinLaunch: true });
    const reads = [files, data.refresh(views.chats), data.refresh(view)];
    readMarkerFirst(signIn.client, input.id);
    await Promise.all(reads);
    if (!current()) return;
    // A live feed change during a read can supersede the marker response.
    if (data.state(view).loading || data.state(view).stale) await data.refresh(view);
  }
  // A feed echo can withhold the marker or leave a prior edit on screen.
  // Resolve that read and recheck the original binding before sending anything.
  const before = input.changes[0]?.before;
  let initial = read();
  if (
    before &&
    (initial?.status === "loading" ||
      home.snapshot().status === "loading" ||
      (matches(input, initial) && !unchanged(initial, before)))
  ) {
    try {
      await refresh();
    } catch {
      return { status: "unconfirmed" };
    }
    if (!current()) return { status: "closed" };
    initial = read();
  }
  if (!matches(input, initial) || (before && !unchanged(initial, before)))
    return { status: "refused" };
  const response = await fileWriteOperations(signIn.client, data.workspaceId)
    .arrangeCanvas(input)
    .catch(() => null);
  if (!current()) return { status: "closed" };
  try {
    await refresh();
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
    return original && original.id === id && unchanged(canvas, original)
      ? { status: "added", original }
      : { status: "added" };
  }
  return { status: response?.ok === false ? "refused" : "unconfirmed" };
}
