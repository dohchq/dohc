// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ACK_MS } from "../reducedMotion";
import { WidgetLight } from "./widgetLight";

let motions: { frames: Keyframe[]; cancel: ReturnType<typeof vi.fn> }[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  motions = [];
  Element.prototype.animate = function (frames: Keyframe[]) {
    const motion = { frames, cancel: vi.fn() };
    motions.push(motion);
    return motion as never;
  } as never;
});
afterEach(() => {
  cleanup();
  // The laps end by themselves once no light is left.
  vi.advanceTimersByTime(30_000);
  vi.useRealTimers();
  delete (Element.prototype as Partial<Element>).animate;
  delete document.documentElement.dataset.systemReducedMotion;
});

function show(lit: boolean) {
  const view = render(<WidgetLight lit={lit} succeeded={false} zoom={1} />);
  return {
    ring: () => view.container.querySelector<HTMLElement>(".cv-light"),
    set: (next: boolean, succeeded = false, zoom = 1) =>
      view.rerender(<WidgetLight lit={next} succeeded={succeeded} zoom={zoom} />),
  };
}
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const pulsed = () => motions.some((m) => m.frames.some((f) => f.opacity === 1));

it("draws nothing at rest", () => {
  expect(show(false).ring()).toBeNull();
  expect(motions).toHaveLength(0);
});

it("shows a light that was already on without an entrance", () => {
  expect(show(true).ring()).not.toBeNull();
  expect(motions).toHaveLength(0);
});

it("fades in when work starts", () => {
  const light = show(false);
  light.set(true);
  expect(light.ring()).not.toBeNull();
  expect(motions).toHaveLength(1);
});

it("ends finished work with one pulse, then goes", () => {
  const light = show(true);
  light.set(false, true);
  expect(pulsed()).toBe(true);
  expect(motions).toHaveLength(1);
  wait(2000);
  expect(light.ring()).toBeNull();
});

it("ends any other work without a pulse", () => {
  const light = show(true);
  light.set(false, false);
  expect(pulsed()).toBe(false);
  wait(2000);
  expect(light.ring()).toBeNull();
});

it("stays when work starts again while it fades", () => {
  const light = show(true);
  light.set(false);
  light.set(true);
  expect(motions[0]!.cancel).toHaveBeenCalled();
  wait(2000);
  expect(light.ring()).not.toBeNull();
});

it("holds still with reduced motion, and longer after finished work", () => {
  document.documentElement.dataset.systemReducedMotion = "true";
  const light = show(false);
  light.set(true);
  expect(light.ring()).not.toBeNull();
  light.set(false, true);
  wait(ACK_MS - 1);
  expect(light.ring()).not.toBeNull();
  wait(1);
  expect(light.ring()).toBeNull();
  light.set(true);
  light.set(false, false);
  wait(0);
  expect(light.ring()).toBeNull();
  expect(motions).toHaveLength(0);
});

it("keeps its width on screen when zoomed out, up to a limit", () => {
  const light = show(true);
  const scale = () => light.ring()!.style.getPropertyValue("--cv-light-scale");
  light.set(true, false, 0.5);
  expect(scale()).toBe("2");
  light.set(true, false, 0.05);
  expect(scale()).toBe("4");
  light.set(true, false, 2);
  expect(scale()).toBe("1");
});

it("says nothing to assistive technology", () => {
  const ring = show(true).ring()!;
  expect(ring.getAttribute("aria-hidden")).toBe("true");
  expect(ring.textContent).toBe("");
});

const lapping = () => document.documentElement.hasAttribute("data-cv-light-lap");

it("travels one lap, rests, and goes again without starting or ending the light", () => {
  const light = show(true);
  const ring = light.ring();
  expect(lapping()).toBe(true);
  wait(12_000);
  expect(lapping()).toBe(false);
  wait(18_000);
  expect(lapping()).toBe(true);
  wait(12_000);
  expect(light.ring()).toBe(ring);
  expect(motions).toHaveLength(0);
});

it("rests as long when short lights keep coming on, and stops when none is left", () => {
  const long = show(true);
  const short = show(false);
  let moving = 0;
  for (let second = 0; second < 60; second++) {
    short.set(second % 5 < 4);
    if (lapping()) moving += 1;
    wait(1000);
  }
  expect(moving).toBe(24);

  short.set(false);
  long.set(false);
  wait(2000);
  wait(30_000);
  expect(lapping()).toBe(false);
  wait(60_000);
  expect(lapping()).toBe(false);
  show(true);
  expect(lapping()).toBe(true);
});
