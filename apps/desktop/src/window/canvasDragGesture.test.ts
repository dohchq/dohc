// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { dragIdentity } from "../canvasFileDrag";
import { canvasDragGesture } from "./canvasDragGesture";

it("keeps a retry protected from its own drop when the previous drag finishes late", async () => {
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
  const first = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  const send = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
  const listen = vi.spyOn(doc, "addEventListener");
  const drag = canvasDragGesture(doc, send);
  // jsdom doesn't generate trusted gestures. Supply the capture callback
  // with the state it would see during a browser dragstart dispatch.
  const capture = listen.mock.calls.find(([type]) => type === "dragstart")![1] as EventListener;
  listen.mockRestore();
  function start() {
    capture({
      target: button,
      isTrusted: true,
      eventPhase: Event.CAPTURING_PHASE,
      preventDefault: vi.fn(),
    } as unknown as DragEvent);
    return drag(input);
  }
  const pending = start();
  await expect(drag(input)).rejects.toThrow();
  const next = start();
  first.resolve();
  await pending;
  const drop = () => button.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
  expect(doc.documentElement.hasAttribute("data-cv-copying-out")).toBe(true);
  expect(drop()).toBe(false);
  retry.resolve();
  await next;
  expect(doc.documentElement.hasAttribute("data-cv-copying-out")).toBe(false);
  expect(drop()).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
  // A cancelled HTML dragstart can still deliver the press's click.
  const click = (detail: number) =>
    button.dispatchEvent(new MouseEvent("click", { detail, bubbles: true, cancelable: true }));
  expect(click(1)).toBe(false);
  expect(click(0)).toBe(true);
  button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  expect(click(1)).toBe(true);
});
