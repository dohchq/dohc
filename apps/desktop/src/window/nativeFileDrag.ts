import type { BrowserWindow, IpcMainInvokeEvent, NativeImage, WebContents } from "electron";

type Press = { icon(): NativeImage; used: boolean };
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
    if (mouse.type === "mouseDown" && mouse.button === "left")
      presses.set(sender, { icon, used: false });
    else if (mouse.type === "mouseUp" || mouse.type === "mouseDown") cancel();
  });
}

export function beginFileDrag({ sender, senderFrame }: IpcMainInvokeEvent) {
  const press = presses.get(sender);
  if (!press || press.used || senderFrame !== sender.mainFrame)
    throw new Error("Hold the copy handle and drag it into another app.");
  press.used = true;
  const pressed = () =>
    presses.get(sender) === press && !sender.isDestroyed() && sender.isFocused();
  return {
    pressed,
    start(file: string) {
      if (!pressed()) return false;
      presses.delete(sender);
      sender.startDrag({ file, icon: press.icon() });
      return true;
    },
  };
}
