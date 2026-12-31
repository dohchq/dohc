import { dragIdentity } from "../canvasFileDrag";
import type { DragCanvasFilePayload } from "../ipc/contracts/files";

// In the isolated preload, bind one invocation to the exact native drag
// dispatch. A click, a synthetic event, a different card or a later call
// (even one in the same user activation) cannot ask the OS to drag a file.
export function canvasDragGesture(
  document: Document,
  send: (input: DragCanvasFilePayload) => Promise<void>,
) {
  let pending: { event: DragEvent; key: string } | undefined;
  let copying: DragEvent | undefined;
  // Cancelling Chromium's own drag can leave a click on the handle. Don't
  // pin or jump back on release. Keyboard clicks and the next press work.
  let dragged: string | undefined;
  document.addEventListener(
    "mousedown",
    () => {
      dragged = undefined;
    },
    true,
  );
  document.addEventListener(
    "click",
    (event) => {
      if (
        dragged &&
        event.detail > 0 &&
        event.target instanceof HTMLButtonElement &&
        event.target.dataset.cvDragCopy === dragged
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true,
  );
  // Releasing over the source window must not import the copy into the
  // canvas, editor or an embedded app. A retry can outlive an earlier read.
  const block = (event: DragEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
  };
  document.addEventListener(
    "dragstart",
    (event) => {
      pending = undefined;
      if (!event.isTrusted || !(event.target instanceof HTMLButtonElement)) return;
      const key = event.target.dataset.cvDragCopy;
      if (key) pending = { event, key };
    },
    true,
  );
  return async (input: DragCanvasFilePayload) => {
    const held = pending;
    pending = undefined;
    if (!held || held.event.eventPhase === Event.NONE || held.key !== dragIdentity(input))
      throw new Error("Drag the copy handle on the file itself.");
    held.event.preventDefault();
    dragged = held.key;
    copying = held.event;
    const root = document.documentElement;
    root.setAttribute("data-cv-copying-out", "");
    document.addEventListener("dragenter", block, true);
    document.addEventListener("dragover", block, true);
    document.addEventListener("drop", block, true);
    try {
      await send(input);
    } finally {
      if (copying === held.event) {
        copying = undefined;
        root.removeAttribute("data-cv-copying-out");
        document.removeEventListener("dragenter", block, true);
        document.removeEventListener("dragover", block, true);
        document.removeEventListener("drop", block, true);
      }
    }
  };
}
