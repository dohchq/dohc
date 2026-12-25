// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { CanvasStage } from "./CanvasStage";
import type { Placement } from "./types";

vi.mock("./CanvasInkLayer", () => ({ CanvasInk: () => null }));

type Props = ComponentProps<typeof CanvasStage>;
type Motion = {
  id: string;
  element: HTMLElement;
  frames: Keyframe[];
  options: KeyframeAnimationOptions;
  at: number;
  cancel: ReturnType<typeof vi.fn>;
  onfinish?(): void;
};
const size = { width: 200, height: 100 };
const card = (id: string, x: number, y = 0, more: Partial<Placement> = {}): Placement => ({
  id,
  source: { kind: "app", path: id },
  z: 1,
  bounds: { ...size, x, y },
  ...more,
});
const press = { pointerId: 3, button: 0, clientX: 100, clientY: 100 };
let motions: Motion[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  motions = [];
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1000, 800),
  );
  Element.prototype.animate = function (
    this: HTMLElement,
    frames: Keyframe[],
    options: KeyframeAnimationOptions,
  ) {
    const id = this.dataset.cvId!;
    const motion: Motion = { id, element: this, frames, options, at: 0.5, cancel: vi.fn() };
    motions.push(motion);
    return Object.assign(motion, {
      playState: "running",
      effect: { getComputedTiming: () => ({ progress: motion.at }) },
    }) as never;
  } as never;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (Element.prototype as Partial<Element>).animate;
  delete document.documentElement.dataset.systemReducedMotion;
});

function setup(first: Placement[], more: Partial<Props> = {}) {
  let props: Props = {
    placements: first,
    camera: { x: 0, y: 0, zoom: 1 },
    activeId: null,
    expandedId: null,
    onCamera: vi.fn(),
    onFocus: vi.fn(),
    onMove: vi.fn(),
    onExpand: vi.fn(),
    renderTitle: (p) => p.id,
    renderBody: () => null,
    ink: { ctx: { versionEpoch: 0 } } as never,
    ...more,
  };
  const { rerender } = render(<CanvasStage {...props} />);
  const element = (id: string) => screen.getByRole("article", { name: id, hidden: true });
  return {
    stage: screen.getByRole("region", { name: "Canvas" }),
    grip: (id: string) => screen.getByRole("group", { name: id }),
    show: (next: Partial<Props>) => {
      props = { ...props, ...next };
      rerender(<CanvasStage {...props} />);
    },
    at: (id: string) => element(id).style.transform,
  };
}

// A widget dragged onto a canvas tab. `answer` is what the canvas says to the drop.
function tabSetup(answer?: true) {
  const shell = document.body.appendChild(document.createElement("div"));
  shell.className = "cv-shell";
  shell.innerHTML = '<button data-cv-tab="fair"><i></i><span>Fair</span></button>';
  const tab = shell.querySelector("button")!;
  let over: Element | null = null;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => over });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this === tab) return tab.isConnected ? new DOMRect(500, 700, 90, 34) : new DOMRect();
    return this.dataset.cvId ? new DOMRect(20, 30, 200, 100) : new DOMRect(0, 0, 1000, 800);
  });
  onTestFinished(() => {
    shell.remove();
    Reflect.deleteProperty(document, "elementFromPoint");
  });
  const onReuse = vi.fn(async () => answer);
  const stage = setup([card("a", 0)], { onReuse });
  const to = { ...press, clientX: 400, clientY: 300 };
  const isSlide = (m: Motion) => m.id === "a" && /translate/.test(String(m.frames[0]!.transform));
  return {
    ...stage,
    onReuse,
    tab,
    drag(onTab: boolean) {
      over = onTab ? tab : null;
      fireEvent.pointerMove(stage.stage, to);
    },
    start: () => void fireEvent.pointerDown(stage.grip("a"), press),
    drop: () => act(async () => void fireEvent.pointerUp(stage.stage, to)),
    outlines: () => document.querySelectorAll(".cv-flight"),
    slides: () => motions.filter(isSlide),
  };
}

it("slides a widget home over a tab, and back to the pointer when it leaves", () => {
  const { at, start, drag, slides } = tabSetup();
  start();
  drag(false);
  expect(at("a")).toBe("translate(300px, 200px)");
  expect(slides()).toHaveLength(0);
  drag(true);
  drag(true);
  expect(at("a")).toBe("translate(0px, 0px)");
  drag(false);
  drag(false);
  expect(at("a")).toBe("translate(300px, 200px)");
  expect(slides().map((m) => m.frames[0]!.transform)).toEqual([
    "translate(300px, 200px)",
    "translate(-300px, -200px)",
  ]);
  for (const slide of slides()) {
    expect(slide.options.composite).toBe("add");
    expect(slide.cancel).not.toHaveBeenCalled();
  }
});

it("picks up a widget still sliding home from where it is on screen", async () => {
  const { at, start, drag, drop } = tabSetup();
  start();
  drag(false);
  drag(true);
  await drop();
  expect(at("a")).toBe("translate(0px, 0px)");
  // Halfway through a slide of 300 by 200, then dragged as far again.
  start();
  drag(false);
  expect(at("a")).toBe("translate(450px, 300px)");
  // Over a tab again, it goes all the way home, where letting go leaves it.
  drag(true);
  expect(at("a")).toBe("translate(0px, 0px)");
  await drop();
  expect(at("a")).toBe("translate(0px, 0px)");
});

it("ends the slide when the drag is cancelled or the widget is grabbed or expanded", async () => {
  const ends: ((of: ReturnType<typeof tabSetup>) => void | Promise<unknown>)[] = [
    ({ stage }) => void fireEvent.pointerCancel(stage, press),
    ({ grip }) => void fireEvent.keyDown(grip("a"), { key: "Escape" }),
    async ({ drop, start, slides }) => {
      await drop();
      expect(slides().some((m) => m.cancel.mock.calls.length)).toBe(false);
      start();
    },
    async ({ drop, show }) => {
      await drop();
      show({ expandedId: "a" });
    },
  ];
  for (const end of ends) {
    motions = [];
    const setup = tabSetup();
    setup.start();
    setup.drag(false);
    setup.drag(true);
    const slides = setup.slides();
    expect(slides).toHaveLength(1);
    await end(setup);
    for (const slide of slides) expect(slide.cancel).toHaveBeenCalled();
    cleanup();
  }
});

it("flies an outline into the tab once the widget is added, then the tab gives", async () => {
  const { tab, start, drag, drop, outlines } = tabSetup(true);
  start();
  drag(true);
  expect(outlines()).toHaveLength(0);
  await drop();
  const [outline] = outlines();
  const flight = motions.find((m) => m.element === outline)!;
  expect(flight.frames).toEqual([
    { transform: "translate(20px, 30px)", width: "200px", height: "100px" },
    { transform: "translate(500px, 700px)", width: "90px", height: "34px" },
  ]);
  const inTab = () => motions.filter((m) => tab.contains(m.element)).map((m) => m.element);
  expect(inTab()).toEqual([]);
  flight.onfinish!();
  expect(outlines()).toHaveLength(0);
  // Never the tab itself, whose edge must stay where a click expects it.
  expect(inTab()).toEqual([...tab.children]);
});

it("flies nothing when the add is refused, or there is nowhere to show it", async () => {
  const cases: [answer: true | undefined, before: (of: ReturnType<typeof tabSetup>) => void][] = [
    [undefined, () => {}],
    // Another canvas or a dialog is in front, a widget is expanded or the tab is gone by the time it is added.
    [true, ({ stage }) => void (stage.parentElement!.hidden = true)],
    [true, ({ stage }) => stage.parentElement!.append(dialog())],
    [true, ({ show }) => show({ expandedId: "a" })],
    [true, ({ tab }) => tab.remove()],
    [true, () => void (document.documentElement.dataset.systemReducedMotion = "true")],
  ];
  function dialog() {
    const panel = document.createElement("div");
    panel.setAttribute("aria-modal", "true");
    return panel;
  }
  for (const [answer, before] of cases) {
    const setup = tabSetup(answer);
    setup.start();
    setup.drag(true);
    const dropped = setup.drop();
    before(setup);
    await dropped;
    expect(setup.onReuse).toHaveBeenCalledExactlyOnceWith("a", "fair");
    expect(setup.outlines()).toHaveLength(0);
    cleanup();
  }
});
