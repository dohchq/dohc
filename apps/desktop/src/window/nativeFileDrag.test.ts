import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMainInvokeEvent, NativeImage } from "electron";
import { expect, it, vi } from "vitest";
import { beginFileDrag, trackFileDrags } from "./nativeFileDrag";

it("never starts a late drag after release, Escape, blur, navigation or another press", () => {
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: {},
    isFocused: () => true,
    isDestroyed: () => false,
    startDrag: vi.fn(),
  });
  const window = Object.assign(new EventEmitter(), { webContents: sender });
  const icon = { isEmpty: vi.fn(() => false) } as unknown as NativeImage;
  trackFileDrags(window as unknown as BrowserWindow, () => icon);
  const begin = (senderFrame = sender.mainFrame) =>
    beginFileDrag({ sender, senderFrame } as unknown as IpcMainInvokeEvent);
  const press = () => sender.emit("before-mouse-event", {}, { type: "mouseDown", button: "left" });
  expect(() => begin()).toThrow();
  press();
  expect(() => begin({})).toThrow();
  const early = begin();
  sender.emit("before-mouse-event", {}, { type: "mouseUp", button: "left" });
  expect(() => early.pressed()).toThrow("Drag again");
  for (const cancel of [
    () => sender.emit("before-input-event", {}, { key: "Escape" }),
    () => window.emit("blur"),
    () => sender.emit("blur"),
    () => sender.emit("did-start-navigation", { isMainFrame: true }),
    press,
  ]) {
    press();
    const { pressed, start } = begin();
    expect(pressed()).toBe(true);
    cancel();
    expect(pressed()).toBe(false);
    expect(start("cancelled")).toBe(false);
  }
  press();
  vi.mocked(icon.isEmpty).mockReturnValueOnce(true);
  const broken = begin();
  expect(() => broken.start("invisible")).toThrow("icon");
  expect(broken.start("again")).toBe(false);
  expect(sender.startDrag).not.toHaveBeenCalled();
  press();
  const { start } = begin();
  expect(() => begin()).toThrow();
  expect(start("ready")).toBe(true);
  expect(start("again")).toBe(false);
  expect(sender.startDrag).toHaveBeenCalledExactlyOnceWith({ file: "ready", icon });
});
