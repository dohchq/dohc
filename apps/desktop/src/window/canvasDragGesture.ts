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
    // Releasing over the source window should leave the canvas alone.
    // A native drag returning here otherwise looks like an incoming file.
    const block = (event: DragEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    };
    const root = document.documentElement;
    root.setAttribute("data-cv-copying-out", "");
    document.addEventListener("dragover", block, true);
    document.addEventListener("drop", block, true);
    try {
      await send(input);
    } finally {
      root.removeAttribute("data-cv-copying-out");
      document.removeEventListener("dragover", block, true);
      document.removeEventListener("drop", block, true);
    }
  };
}
