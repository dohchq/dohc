import type { BrowserWindow, IpcMainInvokeEvent, NativeImage, WebContents } from "electron";
import { actionRefusedError } from "../ipc/errorWords";

type Press = { icon(): NativeImage; used: boolean; released?: boolean };
const presses = new WeakMap<WebContents, Press>();

// Preparing the snapshot can take longer than the gesture. A release, Esc,
// the next press or leaving this window retires that exact press.
export function trackFileDrags(window: BrowserWindow, icon: () => NativeImage) {
  const sender = window.webContents;
  const cancel = () => presses.delete(sender);
  window.on("blur", cancel);
  // Focus can pass to an embedded view without the whole window blurring.
  sender.on("blur", cancel);
  sender.on("did-start-navigation", (event) => {
    if (event.isMainFrame) cancel();
  });
  sender.on("before-input-event", (_, input) => {
    if (input.key === "Escape") cancel();
  });
  sender.on("before-mouse-event", (_, mouse) => {
    if (mouse.type === "mouseDown" && mouse.button === "left") {
      presses.set(sender, { icon, used: false });
    } else if (mouse.type === "mouseUp" || mouse.type === "mouseDown") {
      const press = presses.get(sender);
      if (press && mouse.type === "mouseUp" && mouse.button === "left") press.released = true;
      cancel();
    }
  });
}

export function beginFileDrag({ sender, senderFrame }: IpcMainInvokeEvent) {
  const press = presses.get(sender);
  if (!press || press.used || senderFrame !== sender.mainFrame)
    throw new Error("Hold the copy handle and drag it into another app.");
  press.used = true;
  const pressed = () => {
    // A quick release can look like a successful drop. Escape, blur and
    // replacing the gesture are deliberate cancellations and stay quiet.
    if (press.released)
      throw actionRefusedError(
        "The copy wasn’t ready. Drag again and hold until the file icon appears.",
      );
    return presses.get(sender) === press && !sender.isDestroyed() && sender.isFocused();
  };
  return {
    pressed,
    start(file: string) {
      if (!pressed()) return false;
      presses.delete(sender);
      const icon = press.icon();
      // Electron can silently skip the drag for an empty image. Throw so the
      // caller discards the unclaimed file and explains why it didn't start.
      if (icon.isEmpty()) throw new Error("Couldn’t load the file icon to start the drag.");
      sender.startDrag({ file, icon });
      return true;
    },
  };
}
