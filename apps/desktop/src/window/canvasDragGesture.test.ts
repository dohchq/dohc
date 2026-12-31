// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { dragIdentity } from "../canvasFileDrag";
import { canvasDragGesture } from "./canvasDragGesture";

function gesture(send: () => Promise<void>, path = "", platform: NodeJS.Platform = "darwin") {
  const doc = document.implementation.createHTMLDocument();
  const button = doc.body.appendChild(doc.createElement("button"));
  const input = {
    workspaceId: "home",
    channelId: "channel",
    cardId: crypto.randomUUID(),
    reference: "A".repeat(43),
    path: "Dawn.png",
  };
  button.dataset.cvDragCopy = dragIdentity(input);
  const listen = vi.spyOn(doc, "addEventListener");
  const drag = canvasDragGesture(doc, send, () => path, platform);
  // jsdom doesn't generate trusted gestures. Supply the capture callback
  // with the state it would see during a browser dispatch.
  const calls = [...listen.mock.calls];
  listen.mockRestore();
  function trusted(type: string, fields: object = {}) {
    const capture = calls.find(([name]) => name === type)![1] as EventListener;
    const event = {
      type,
      target: button,
      isTrusted: true,
      eventPhase: Event.CAPTURING_PHASE,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
      ...fields,
    };
    capture(event as unknown as Event);
    return event;
  }
  function start() {
    trusted("dragstart");
    return drag(input);
  }
  const guarded = () => doc.documentElement.hasAttribute("data-cv-copying-out");
  const drop = () => button.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
  return { start, repeat: () => drag(input), button, trusted, guarded, drop };
}

it("keeps a retry protected from its own drop when the previous drag fails late", async () => {
  const first = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  const send = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
  const { start, repeat, button, trusted, guarded, drop } = gesture(send);
  const pending = start();
  await expect(repeat()).rejects.toThrow();
  const next = start();
  first.reject(new Error("Earlier drag stopped"));
  await expect(pending).rejects.toThrow("Earlier");
  expect(guarded()).toBe(true);
  expect(drop()).toBe(false);
  retry.resolve();
  await next;
  // AppKit returns before the user drops. A synthetic event can't end the shield.
  expect(guarded()).toBe(true);
  expect(drop()).toBe(false);
  expect(trusted("drop").stopImmediatePropagation).toHaveBeenCalledOnce();
  expect(guarded()).toBe(false);
  expect(drop()).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
  // A cancelled HTML dragstart can still deliver the press's click.
  const click = (detail: number) =>
    button.dispatchEvent(new MouseEvent("click", { detail, bubbles: true, cancelable: true }));
  expect(click(1)).toBe(false);
  expect(click(0)).toBe(true);
  trusted("mousedown");
  expect(click(1)).toBe(true);
});

it("restores normal input after a native drag outside dohc, Escape or a failed handoff", async () => {
  const send = vi.fn(async () => {});
  const { start, trusted, guarded, drop, button } = gesture(send);
  await start();
  trusted("pointermove", { buttons: 1 });
  button.dispatchEvent(new MouseEvent("pointermove", { buttons: 0, bubbles: true }));
  expect(guarded()).toBe(true);
  trusted("pointermove", { buttons: 0 });
  expect(drop()).toBe(true);
  await start();
  trusted("keydown", { key: "Escape" });
  expect(guarded()).toBe(false);
  await start();
  trusted("mousedown");
  expect(guarded()).toBe(false);
  send.mockRejectedValueOnce(new Error("Failed to stage"));
  await expect(start()).rejects.toThrow("Failed to stage");
  expect(guarded()).toBe(false);
  expect(drop()).toBe(true);
});

it("accepts the next incoming drag as soon as the Windows drag loop returns", async () => {
  const loop = Promise.withResolvers<void>();
  const { start, guarded, drop } = gesture(() => loop.promise, "", "win32");
  const wait = start();
  expect(guarded()).toBe(true);
  expect(drop()).toBe(false);
  loop.resolve();
  await wait;
  expect(guarded()).toBe(false);
  expect(drop()).toBe(true);
});

it("stops a staged drop before another window's editor can read the bytes", () => {
  const file = new File(["picture"], "Dawn.png");
  for (const path of ["/profile/opened/run/open-123456/.dohc/Dawn.png", "C:\\saved\\Dawn.png"]) {
    const { trusted, button } = gesture(async () => {}, path);
    const leave = vi.fn();
    button.addEventListener("dragleave", leave);
    const event = trusted("drop", { dataTransfer: { files: [file] } });
    const blocked = path.includes(".dohc") ? 1 : 0;
    expect(event.stopImmediatePropagation).toHaveBeenCalledTimes(blocked);
    expect(leave).toHaveBeenCalledTimes(blocked);
  }
});
