import { dragIdentity, isStagedDragCopy } from "../canvasFileDrag";
import type { DragCanvasFilePayload } from "../ipc/contracts/files";

// In the isolated preload, bind one invocation to the exact native drag
// dispatch. A click, a synthetic event, a different card or a later call
// (even one in the same user activation) cannot ask the OS to drag a file.
export function canvasDragGesture(
  document: Document,
  send: (input: DragCanvasFilePayload) => Promise<void>,
  filePath: (file: File) => string,
  platform: NodeJS.Platform,
) {
  let pending: { event: DragEvent; key: string } | undefined;
  let copying: DragEvent | undefined;
  // AppKit starts a session and returns before the drop. Chromium's own
  // dragstart was cancelled, so there is no matching HTML dragend. Keep the
  // shield until a real drop, cancellation or ordinary pointer input resumes.
  const finish = () => {
    if (!copying) return;
    copying = undefined;
    document.documentElement.removeAttribute("data-cv-copying-out");
  };
  document.defaultView?.addEventListener("blur", (event) => {
    if (event.isTrusted) finish();
  });
  document.addEventListener(
    "pointermove",
    (event) => {
      if (copying && event.isTrusted && event.buttons === 0) finish();
    },
    true,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.isTrusted && event.key === "Escape") finish();
    },
    true,
  );
  // Cancelling Chromium's own drag can leave a click on the handle. Don't
  // pin or jump back on release. Keyboard clicks and the next press work.
  let dragged: string | undefined;
  document.addEventListener(
    "mousedown",
    (event) => {
      if (!event.isTrusted) return;
      finish();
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
  const block = (event: DragEvent) => {
    if (!copying) {
      // Another dohc window can receive this file too. Editors and drawings
      // can read bytes directly, before main's .dohc import exclusion runs.
      // The backing paths are only available at drop, never on dragover.
      if (event.type !== "drop" || !event.isTrusted) return;
      const files = event.dataTransfer?.files;
      if (files?.length !== 1 || !isStagedDragCopy(filePath(files[0]!))) return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    if (event.type === "drop" && event.isTrusted) {
      if (copying) finish();
      // Clear another window's drop affordance without sending it the file.
      else event.target?.dispatchEvent(new Event("dragleave", { bubbles: true }));
    }
  };
  document.addEventListener("dragenter", block, true);
  document.addEventListener("dragover", block, true);
  document.addEventListener("drop", block, true);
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
    document.documentElement.setAttribute("data-cv-copying-out", "");
    try {
      await send(input);
      // Windows blocks inside startDrag until DoDragDrop returns.
      if (platform === "win32" && copying === held.event) finish();
    } catch (error) {
      // A retry can outlive an earlier read.
      if (copying === held.event) finish();
      throw error;
    }
  };
}
