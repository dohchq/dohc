import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { FileType, GripVertical, LocateFixed, X } from "lucide-react";
import type { DragEvent } from "react";
import { dragIdentity, isCanvasDragFile } from "../../canvasFileDrag";
import type { DragCanvasFilePayload } from "../../ipc/contracts/files";
import { isActionRefused } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { assetUrl } from "../editor/imageSrc";
import { ipcErrorMessage } from "../ipcError";
import { basenameOf } from "../path";
import { useRequestSequence } from "../useRequestSequence";
import type { CanvasContext, Placement } from "./types";

export function fileDragTarget(ctx: CanvasContext | undefined, card: Placement | undefined) {
  if (
    !ctx?.directOpen ||
    ctx.openVersion ||
    ctx.channel.roomShared ||
    card?.source?.kind !== "file" ||
    card.privateThread ||
    card.decision ||
    !card.reference ||
    !isCanvasDragFile(card.source.path) ||
    isSharedWithMePath(card.source.path) ||
    classifyEngineFilePath(card.source.path).kind !== "tracked"
  )
    return;
  return {
    workspaceId: ctx.workspaceId,
    channelId: ctx.channel.id,
    cardId: card.id,
    reference: card.reference,
    path: card.source.path,
    expectedObjectId: card.source.expectedObjectId,
  };
}

// While the camera moves, keep a handle for just this placement. Nothing
// is staged for the OS until a real drag.
export type HeldFile = { input: DragCanvasFilePayload; epoch: number | undefined };

export function heldPlacement(
  held: HeldFile,
  ctx: CanvasContext | undefined,
  card: Placement | undefined,
) {
  if (held.epoch !== ctx?.versionEpoch) return;
  const current = fileDragTarget(ctx, card);
  if (current && dragIdentity(current) === dragIdentity(held.input)) return card;
}

export function DragFileCopy({
  ctx,
  input,
  held,
  onClick,
  onRelease,
}: {
  ctx: CanvasContext;
  input: DragCanvasFilePayload;
  held?: boolean;
  onClick(): void;
  onRelease?(): void;
}) {
  const { workspaceId, path, expectedObjectId } = input;
  const key = dragIdentity(input);
  const requests = useRequestSequence([key, ctx.versionEpoch]);
  const name = basenameOf(path);
  const hint = `Drag a copy of ${name} into another app. Esc cancels.`;
  const detail =
    "This read-only copy includes metadata. Use Save As to keep edits outside dohc’s temporary folder.";
  const props = {
    draggable: true,
    "data-cv-drag-copy": key,
    onClick,
    onDragStart(event: DragEvent<HTMLButtonElement>) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.isTrusted) return;
      const request = requests.next();
      void bridge()
        .dragCanvasFile(input)
        .catch((error: unknown) => {
          if (!requests.isCurrent(request)) return;
          const message = ipcErrorMessage(error, `Couldn’t drag a copy of ${name}.`);
          if (isActionRefused(error)) ctx.notice(message);
          else ctx.report(message, error);
        });
    },
  };
  if (onRelease)
    return (
      <div role="group" aria-label="File at hand" className="cv-held-file cv-glass">
        <button
          type="button"
          {...props}
          title={hint + " Click to return to the widget.\n" + detail}
          aria-description={detail}
          aria-label={`Drag ${name} into another app or click to return to its widget`}
        >
          <GripVertical size={16} aria-hidden />
          {/\.pdf$/i.test(path) ? (
            <FileType size={28} className="cv-red" aria-hidden />
          ) : (
            <img
              alt=""
              src={
                assetUrl(workspaceId, path, expectedObjectId) +
                (expectedObjectId === undefined ? "?" : "&") +
                "v=" +
                ctx.revision
              }
              draggable={false}
            />
          )}
          <span>
            <bdi>{name}</bdi>
            <small>Drag a read-only copy</small>
          </span>
          <LocateFixed size={16} aria-hidden />
        </button>
        <button
          type="button"
          className="cv-icon"
          aria-label="Release file"
          title="Release file (Esc)"
          onClick={onRelease}
        >
          <X size={16} aria-hidden />
        </button>
      </div>
    );
  // A sibling of the grip, so dragging the title still moves only the widget.
  return (
    <button
      type="button"
      {...props}
      title={
        hint +
        (held ? " Click to release." : " Click to keep it at the edge while you pan.") +
        "\n" +
        detail
      }
      aria-label={`Drag a copy of ${name}`}
      aria-pressed={held}
      aria-description={
        (held
          ? "Click or press Esc to release. "
          : "Click to keep the handle at the edge of the canvas. ") + detail
      }
    >
      <GripVertical size={14} aria-hidden />
      Drag a copy
    </button>
  );
}
