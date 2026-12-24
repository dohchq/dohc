// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { AppViewEvent } from "../../ipc/bridgeContract";
import { CANVAS_MOVED } from "../editor/floatingMenuPosition";
import { CanvasStage } from "./CanvasStage";
import type { CameraLink, Move, Placement } from "./types";

const drawn = vi.hoisted(() => vi.fn());
const ink = vi.hoisted(() => ({ camera: null as unknown }));
vi.mock("./CanvasInkLayer", () => ({
  CanvasInk: (props: { placements: Placement[]; sliding: boolean; camera: CameraLink }) => {
    ink.camera = props.camera;
    drawn(Object.fromEntries(props.placements.map((p) => [p.id, p.bounds.x])), props.sliding);
    return null;
  },
}));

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
  drawn.mockClear();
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
    x: (id: string) => Number(/translate\((-?[\d.]+)px/.exec(element(id).style.transform)![1]),
    element,
    frame: (n = 1) =>
      act(() => {
        for (let i = 0; i < n; i++) vi.advanceTimersToNextFrame();
      }),
  };
}

it("slides a widget someone else moved, from the next frame, and resizes it at once", () => {
  const { show, x, at, element, frame } = setup([card("a", 0), card("b", 400)]);
  const moved = vi.fn();
  window.addEventListener(CANVAS_MOVED, moved);
  show({
    placements: [
      card("a", 300, 0, { bounds: { ...size, x: 300, y: 0, width: 260 } }),
      card("b", 400),
    ],
  });
  expect(element("a").style.width).toBe("260px");
  moved.mockClear();
  frame();
  expect(moved).toHaveBeenCalledOnce();
  expect(x("a")).toBeGreaterThan(0);
  expect(x("a")).toBeLessThan(300);
  expect(at("b")).toBe("translate(400px, 0px)");
  // The ink follows the widget it is drawn to, and knows not to measure itself yet.
  expect(drawn).toHaveBeenLastCalledWith({ a: x("a"), b: 400 }, true);
  frame(12);
  expect(at("a")).toBe("translate(300px, 0px)");
  expect(drawn).toHaveBeenLastCalledWith({ a: 300, b: 400 }, false);
  moved.mockClear();
  frame(3);
  expect(moved).not.toHaveBeenCalled();
  window.removeEventListener(CANVAS_MOVED, moved);
});

it("never slides a move made on this stage", () => {
  const onMove = vi.fn(([move]: readonly Move[]) => {
    show({ placements: [card("a", 0, 0, { bounds: move!.to }), card("b", 600)] });
  });
  const { show, stage, grip, at, frame } = setup([card("a", 0), card("b", 600)], { onMove });
  const to = { ...press, clientX: 230, clientY: 350 };
  fireEvent.pointerDown(grip("a"), press);
  fireEvent.pointerMove(stage, to);
  fireEvent.pointerUp(stage, to);
  expect(at("a")).toBe("translate(130px, 250px)");
  frame();
  expect(at("a")).toBe("translate(130px, 250px)");
  fireEvent.keyDown(grip("a"), { key: "ArrowRight" });
  frame();
  expect(at("a")).toBe("translate(138px, 250px)");
  expect(onMove).toHaveBeenCalledTimes(2);
});

it("turns around from where the widget is, and hands it over to a grab at once", () => {
  const onMove = vi.fn();
  const { show, stage, grip, x, frame } = setup([card("a", 0)], { onMove });
  show({ placements: [card("a", 400)] });
  frame(3);
  const turned = x("a");
  show({ placements: [card("a", 0)] });
  frame();
  expect(x("a")).toBeLessThan(turned);
  expect(x("a")).toBeGreaterThan(0);
  const grabbed = x("a");
  fireEvent.pointerDown(grip("a"), press);
  frame(3);
  expect(x("a")).toBe(grabbed);
  const to = { ...press, clientX: press.clientX + 50, clientY: press.clientY + 40 };
  fireEvent.pointerMove(stage, to);
  expect(x("a")).toBeCloseTo(grabbed + 50);
  fireEvent.pointerUp(stage, to);
  expect(onMove).toHaveBeenCalledOnce();
  expect(onMove.mock.calls[0]![0][0].to.x).toBeCloseTo(grabbed + 50);
});

it("keeps a new size when a grab comes before the first frame of the slide", () => {
  const onMove = vi.fn();
  const { show, stage, grip } = setup([card("a", 0)], { onMove });
  show({ placements: [card("a", 400, 0, { bounds: { x: 400, y: 0, width: 260, height: 140 } })] });
  const to = { ...press, clientX: press.clientX + 50 };
  fireEvent.pointerDown(grip("a"), press);
  fireEvent.pointerMove(stage, to);
  fireEvent.pointerUp(stage, to);
  expect(onMove).toHaveBeenCalledWith(
    [
      {
        id: "a",
        from: { x: 400, y: 0, width: 260, height: 140 },
        to: { x: 50, y: 0, width: 260, height: 140 },
      },
    ],
    "drag",
  );
});

it.each([
  ["before its first frame", 0],
  ["midway", 2],
])("brings a widget focused %s into view where its slide ends", (_, frames) => {
  const onCamera = vi.fn();
  const { show, grip, x, frame } = setup([card("a", 0)], { onCamera });
  // Where the widget is on the canvas. It leaves the camera out, so each correction adds to the last.
  grip("a").getBoundingClientRect = () => new DOMRect(x("a"), 100, 200, 30);
  // The stage is 1000 wide with 16 to spare, and the grip is 200. The second move turns the slide around.
  for (const [to, goal] of [
    [1200, 1000 - 16 - 200 - 1200],
    [-300, 1000 - 16 - 200 - 1200 + 16 + 300],
  ] as const) {
    show({ placements: [card("a", to)] });
    frame(frames);
    expect(x("a") === to).toBe(frames === 0);
    onCamera.mockClear();
    act(() => grip("a").focus());
    expect(onCamera.mock.lastCall![0].x).toBeCloseTo(goal);
    act(() => grip("a").blur());
  }
});

it("leaves a sliding widget where it was heading when a click on it slips", () => {
  const onMove = vi.fn();
  const { show, stage, grip, at, frame } = setup([card("a", 0)], { onMove });
  show({ placements: [card("a", 400)] });
  frame(2);
  const to = { ...press, clientX: press.clientX + 3 };
  fireEvent.pointerDown(grip("a"), press);
  fireEvent.pointerMove(stage, to);
  fireEvent.pointerUp(stage, to);
  expect(onMove).not.toHaveBeenCalled();
  expect(at("a")).toBe("translate(400px, 0px)");
});

it("cancels a drag when someone else moves the widget, which slides there from the pointer", () => {
  const onMove = vi.fn();
  const { show, stage, grip, x, at, frame } = setup([card("a", 0)], { onMove });
  const to = { ...press, clientX: 400, clientY: 100 };
  fireEvent.pointerDown(grip("a"), press);
  fireEvent.pointerMove(stage, to);
  show({ placements: [card("a", 100)] });
  frame();
  expect(x("a")).toBeGreaterThan(100);
  expect(x("a")).toBeLessThan(300);
  frame(12);
  fireEvent.pointerUp(stage, to);
  expect(at("a")).toBe("translate(100px, 0px)");
  expect(onMove).not.toHaveBeenCalled();
});

it("moves at once when far from the view, hidden, still loading or with reduced motion", () => {
  const { show, at, frame } = setup([card("a", 5000)]);
  const lands = (x: number) => {
    frame();
    expect(at("a")).toBe(`translate(${x}px, 0px)`);
  };
  show({ placements: [card("a", 9000)] });
  lands(9000);
  show({ placements: [card("a", 0)], visible: false });
  lands(0);
  // Whatever changed while it was hidden is simply there.
  show({ placements: [card("a", 100)], visible: true });
  lands(100);
  show({ placements: [card("a", 200)], loading: true });
  lands(200);
  show({ loading: false });
  document.documentElement.dataset.systemReducedMotion = "true";
  show({ placements: [card("a", 300)] });
  lands(300);
});

it("lands a slide that the canvas switch or an expanded widget interrupts", () => {
  const { show, at, element, frame } = setup([card("a", 0), card("b", 0, 300)]);
  show({ placements: [card("a", 400), card("b", 400, 300)] });
  frame(2);
  show({ expandedId: "a" });
  expect(element("a").style.transform).toBe("");
  expect(at("b")).toBe("translate(400px, 300px)");
  frame();
  expect(element("a").style.transform).toBe("");
});

it("lands where the last change put a widget when that change also stops the slide", () => {
  const { show, at, frame } = setup([card("a", 0), card("b", 0, 300)]);
  show({ placements: [card("a", 400), card("b", 400, 300)] });
  frame(2);
  show({ placements: [card("a", 200), card("b", 200, 300)], visible: false });
  expect(at("a")).toBe("translate(200px, 0px)");
  expect(at("b")).toBe("translate(200px, 300px)");
  expect(drawn).toHaveBeenLastCalledWith({ a: 200, b: 200 }, false);
});

it("shows the ink where a new change will end before sliding on", () => {
  const { show, x, frame } = setup([card("a", 0)]);
  show({ placements: [card("a", 400)] });
  frame(2);
  drawn.mockClear();
  show({ placements: [card("a", 600)] });
  expect(drawn).toHaveBeenLastCalledWith({ a: 600 }, false);
  frame();
  expect(drawn).toHaveBeenLastCalledWith({ a: x("a") }, true);
  expect(x("a")).toBeLessThan(600);
});

it("pops in a new widget, but not the first ones or private threads that load late", () => {
  const thread = card("thread:1", 0, 200, { source: null, privateThread: true });
  const { show } = setup([card("a", 0)], { loading: true });
  show({ loading: false, placements: [card("a", 0), thread] });
  expect(motions).toHaveLength(0);
  show({ placements: [card("a", 0), thread, card("b", 300), card("far", 9000)] });
  expect(motions.map(({ id }) => id)).toEqual(["b", "b"]);
  expect(motions[1]!.frames).toEqual([{ opacity: 0 }, { opacity: 1 }]);
  // Undo brings it back the same way.
  show({ placements: [card("a", 0), thread] });
  show({ placements: [card("a", 0), thread, card("b", 300)] });
  expect(motions).toHaveLength(4);
});

it.each(["saves", "fails"])(
  "holds a private thread where it was dropped until it %s",
  async (end) => {
    const thread = (x: number) => card("t", x, 0, { source: null, privateThread: true });
    let settle!: () => void;
    const onMove = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          settle = end === "saves" ? resolve : () => reject(new Error("offline"));
        }),
    );
    const { show, stage, grip, at, x, frame } = setup([thread(0)], { onMove });
    const to = { ...press, clientX: 400 };
    fireEvent.pointerDown(grip("t"), press);
    fireEvent.pointerMove(stage, to);
    fireEvent.pointerUp(stage, to);
    frame(3);
    expect(at("t")).toBe("translate(300px, 0px)");
    // An unrelated change arrives while the save is on its way.
    show({ placements: [thread(0), card("b", 500, 300)] });
    frame();
    expect(at("t")).toBe("translate(300px, 0px)");
    if (end === "saves") show({ placements: [thread(300)] });
    await act(async () => settle());
    frame();
    if (end === "saves") expect(at("t")).toBe("translate(300px, 0px)");
    else {
      expect(x("t")).toBeGreaterThan(0);
      expect(x("t")).toBeLessThan(300);
      frame(12);
      expect(at("t")).toBe("translate(0px, 0px)");
    }
  },
);

it("lets go of a widget still being saved once a newer move of it is saved at once", () => {
  const onMove = vi.fn<(moves: readonly Move[]) => void | Promise<void>>();
  onMove.mockReturnValueOnce(new Promise(() => {}));
  const { show, grip, at, frame } = setup([card("a", 0)], { onMove });
  fireEvent.keyDown(grip("a"), { key: "ArrowRight" });
  fireEvent.keyDown(grip("a"), { key: "ArrowRight" });
  show({ placements: [card("a", 16)] });
  frame(12);
  expect(at("a")).toBe("translate(16px, 0px)");
  expect(onMove.mock.calls.map(([[move]]) => [move!.from.x, move!.to.x])).toEqual([
    [0, 8],
    [8, 16],
  ]);
});

it("grows a widget from its card and shrinks it back, turning around midway", () => {
  // The expanded widget fills 900 by 800, 50 from the left and 100 from the top.
  const box = { offsetLeft: 50, offsetTop: 100, offsetWidth: 900, offsetHeight: 800 };
  for (const [key, value] of Object.entries(box))
    vi.spyOn(HTMLElement.prototype, key as "offsetLeft", "get").mockReturnValue(value);
  const { show, element, grip, stage } = setup([card("a", 100, 50)], {
    camera: { x: 0, y: 0, zoom: 2 },
  });
  const node = element("a");
  // On screen the card is 400 by 200 at 200, 100, so its center is 400, 200.
  show({ expandedId: "a" });
  expect(motions[0]!.frames[0]).toEqual({
    transform: "translate(-100px, -300px) scale(0.25)",
  });
  // Halfway back, it is 562.5 by 500 about 450, 350. The card starts from there, in its own units.
  show({ expandedId: null });
  expect(motions[0]!.cancel).toHaveBeenCalledOnce();
  expect(motions[1]!.frames).toEqual([
    { transform: "translate(25px, 75px) scale(1.40625)" },
    { transform: "translate(0px, 0px) scale(1)" },
  ]);
  expect(element("a")).toBe(node);
  // Grabbing it ends the motion, so it is where the drag says it is.
  fireEvent.pointerDown(grip("a"), press);
  expect(motions[1]!.cancel).toHaveBeenCalledOnce();
  fireEvent.pointerUp(stage, press);
  // So does moving the keyboard to it, which measures it to bring it into view.
  act(() => grip("a").blur());
  show({ expandedId: "a" });
  show({ expandedId: null });
  expect(motions[3]!.cancel).not.toHaveBeenCalled();
  act(() => grip("a").focus());
  expect(motions[3]!.cancel).toHaveBeenCalledOnce();
  // Switching to a canvas with an expanded widget just shows it.
  show({ visible: false });
  show({ visible: true, expandedId: "a" });
  expect(motions).toHaveLength(4);
});

it("grows a sliding widget from where it is on screen", () => {
  const box = { offsetLeft: 0, offsetTop: 0, offsetWidth: 1000, offsetHeight: 800 };
  for (const [key, value] of Object.entries(box))
    vi.spyOn(HTMLElement.prototype, key as "offsetLeft", "get").mockReturnValue(value);
  const { show, x, frame } = setup([card("a", 0)]);
  show({ placements: [card("a", 400)] });
  frame(2);
  const from = x("a") + size.width / 2 - 500;
  show({ expandedId: "a" });
  expect(motions[0]!.frames[0]).toEqual({
    transform: `translate(${from}px, -350px) scale(0.125)`,
  });
});

it("shares its camera with the drawing editor both ways", () => {
  const onCamera = vi.fn();
  const { stage, frame, show } = setup([card("a", 0)], { onCamera });
  const camera = ink.camera as CameraLink;
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  const moved = vi.fn();
  const stop = camera.subscribe(moved);
  expect(camera.get()).toEqual({ x: 0, y: 0, zoom: 1 });

  // The editor's own hand tool moves the widgets in the same frame.
  act(() => camera.follow({ x: 40, y: -20, zoom: 1 }));
  expect(plane.style.transform).toBe("translate(40px, -20px) scale(1)");
  expect(moved).toHaveBeenCalled();
  // It zooms further than the canvas does, so it gets the canvas's limit back.
  act(() => camera.follow({ x: 40, y: -20, zoom: 20 }));
  expect(camera.get().zoom).toBe(3);

  moved.mockClear();
  act(() => camera.follow({ x: 0, y: 0, zoom: 1 }));
  fireEvent.wheel(stage, { deltaX: 40 });
  frame(30);
  expect(camera.get().x).toBeLessThan(0);
  expect(moved.mock.calls.length).toBeGreaterThan(1);
  stop();

  // With a widget expanded, the canvas stays where it was.
  const at = camera.get();
  show({ expandedId: "a" });
  act(() => camera.follow({ x: 500, y: 500, zoom: 1 }));
  expect(camera.get()).toEqual(at);
});

const z = { key: "z", code: "KeyZ" };
function peekSetup(more: Partial<Props> = {}) {
  const canvas = setup([card("a", 0), card("b", 3000)], {
    camera: { x: 40, y: 60, zoom: 1 },
    ...more,
  });
  const plane = canvas.stage.querySelector<HTMLElement>(".cv-plane")!;
  const onCamera = vi.fn();
  canvas.show({ onCamera });
  const hold = (key = z) => {
    fireEvent.keyDown(document.body, key);
    act(() => void vi.advanceTimersByTime(200));
    canvas.frame(12);
  };
  const release = (key = z) => {
    fireEvent.keyUp(document.body, key);
    canvas.frame(12);
  };
  const point = (clientX: number, clientY = 390) =>
    fireEvent.pointerMove(window, { clientX, clientY });
  return { ...canvas, onCamera, hold, release, point, view: () => plane.style.transform };
}
const saved = "translate(40px, 60px) scale(1)";

it("shows the whole canvas while Z is held and never changes the saved view", () => {
  const { stage, onCamera, hold, release, point, view, frame } = peekSetup();
  // A tap does nothing.
  fireEvent.keyDown(document.body, z);
  fireEvent.keyUp(document.body, z);
  act(() => void vi.advanceTimersByTime(400));
  expect(view()).toBe(saved);
  hold();
  expect(Number(/scale\((.+)\)/.exec(view())![1])).toBeLessThan(0.4);
  // Presses and the wheel change nothing, and neither does the key repeating.
  const out = view();
  expect(fireEvent.pointerDown(stage, press)).toBe(false);
  fireEvent.wheel(stage, { deltaY: 100 });
  fireEvent.keyDown(document.body, { ...z, repeat: true });
  frame(2);
  expect(view()).toBe(out);
  // A pointer that only trembles picks nothing.
  point(80);
  point(82);
  release();
  expect(view()).toBe(saved);
  // The same physical key ends it, whatever letter it has become.
  hold({ key: "z", code: "KeyY" });
  expect(view()).not.toBe(saved);
  release({ key: "y", code: "KeyY" });
  expect(view()).toBe(saved);
  // A press on the way back meets the saved view, not a halfway one.
  hold();
  fireEvent.keyUp(document.body, z);
  frame(2);
  fireEvent.pointerDown(stage, press);
  expect(view()).toBe(saved);
  expect(onCamera).not.toHaveBeenCalled();
});

it("goes to the widget the pointer chose during a peek and saves that view", () => {
  const { element, onCamera, hold, release, point, view } = peekSetup();
  hold();
  point(500);
  point(940);
  expect(element("b").style.outline).toContain("solid");
  expect(element("a").style.outline).toBe("");
  release();
  expect(element("b").style.outline).toBe("");
  expect(onCamera).toHaveBeenCalledOnce();
  const next = onCamera.mock.calls[0]![0] as { x: number; y: number; zoom: number };
  expect(next.zoom).toBe(1);
  expect(next.x + 3100).toBeCloseTo(500);
  expect(view()).toBe(`translate(${next.x}px, ${next.y}px) scale(1)`);
});

it("picks what is under the pointer on screen, not where the canvas is still heading", () => {
  const { show, element, onCamera, hold, release, point, view, frame } = peekSetup();
  fireEvent.keyDown(document.body, z);
  act(() => void vi.advanceTimersByTime(180));
  frame(2);
  point(500);
  point(940);
  release();
  expect(view()).toBe(saved);
  expect(onCamera).not.toHaveBeenCalled();
  // The canvas arrives under a pointer that stays put, and the widget painted last is on top.
  show({ placements: [card("a", 0), card("b", 3000), card("c", 3000)] });
  fireEvent.keyDown(document.body, z);
  act(() => void vi.advanceTimersByTime(180));
  frame(2);
  point(500);
  point(940);
  expect(element("c").style.outline).toBe("");
  frame(12);
  expect(element("c").style.outline).toContain("solid");
  expect(element("b").style.outline).toBe("");
  release();
  // Someone moves it away just before the key is let go.
  onCamera.mockClear();
  show({ camera: { x: 40, y: 60, zoom: 1 } });
  hold();
  point(500);
  point(940);
  show({ placements: [card("a", 0), card("b", 1000), card("c", 1000)] });
  frame(12);
  release();
  expect(onCamera).not.toHaveBeenCalled();
  // Someone moves one there, and it hasn't arrived yet.
  show({ placements: [card("a", 0), card("b", 3000), card("c", 1000)] });
  frame(12);
  hold();
  const [, x, zoom] = /translate\((.+)px, .+ scale\((.+)\)/.exec(view())!.map(Number);
  point(500);
  point(x! + 2700 * zoom!);
  show({ placements: [card("a", 0), card("b", 3000), card("c", 2600)] });
  frame(1);
  release();
  expect(onCamera).not.toHaveBeenCalled();
});

it("picks nothing once the pointer has left the window", () => {
  const { element, onCamera, hold, release, point, view } = peekSetup();
  hold();
  point(500);
  point(940);
  // Between two parts of the window, it is still inside.
  fireEvent.pointerOut(element("a"), { relatedTarget: element("b") });
  expect(element("b").style.outline).toContain("solid");
  fireEvent.pointerOut(document.body, { relatedTarget: null });
  expect(element("b").style.outline).toBe("");
  release();
  expect(view()).toBe(saved);
  expect(onCamera).not.toHaveBeenCalled();
  // Back inside, it picks again.
  hold();
  point(500);
  point(940);
  fireEvent.pointerOut(document.body, { relatedTarget: null });
  point(940);
  release();
  expect(onCamera).toHaveBeenCalledOnce();
});

it("leaves the drawing tools working during a peek", () => {
  const { stage, hold, view, frame } = peekSetup();
  const tools = stage.appendChild(document.createElement("div"));
  tools.className = "cv-ink-tools";
  const clicked = vi.fn();
  tools.addEventListener("click", clicked);
  hold();
  fireEvent.click(tools);
  expect(clicked).toHaveBeenCalledOnce();
  frame(12);
  expect(view()).toBe(saved);
});

it("zooms and pans from the saved view on the way back from a peek", () => {
  let emit!: (event: AppViewEvent) => void;
  vi.stubGlobal("dohcDesktop", {
    onAppViewEvent: (fn: typeof emit) => {
      emit = fn;
    },
  });
  const { onCamera, hold, frame } = peekSetup({
    renderBody: (p) =>
      p.id === "a" ? createElement("webview", { "data-cv-view": "guest" }) : null,
  });
  hold();
  fireEvent.keyUp(document.body, z);
  frame(2);
  const pinch = { kind: "canvas-input", phase: "zoom", placementId: "a", viewId: "guest" } as const;
  act(() => emit({ ...pinch, x: 100, y: 100, delta: -100 }));
  expect(onCamera).toHaveBeenCalledOnce();
  expect(onCamera.mock.calls[0]![0].zoom).toBeCloseTo(Math.exp(0.18));
  vi.unstubAllGlobals();
  cleanup();

  const held = peekSetup();
  held.hold();
  fireEvent.keyDown(held.stage, { key: "ArrowRight" });
  held.frame(2);
  fireEvent.keyDown(held.stage, { key: "ArrowRight", repeat: true });
  expect(held.onCamera.mock.calls.map(([to]) => to)).toEqual([{ x: -8, y: 60, zoom: 1 }]);
});

it("ends a peek on Escape, blur, a press elsewhere, another key or another canvas", () => {
  const { show, onCamera, hold, point, view, frame } = peekSetup();
  const heard = vi.fn();
  window.addEventListener("keydown", heard);
  const ends = [
    () => expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false),
    () => void fireEvent.keyDown(document.body, { key: "ArrowRight" }),
    () => void fireEvent.blur(window),
    // What a dialog does when it opens.
    () => void fireEvent.focusIn(document.body),
    () => void fireEvent.pointerDown(document.body),
    () => show({ visible: false }),
  ];
  for (const end of ends) {
    hold();
    expect(view()).not.toBe(saved);
    heard.mockClear();
    point(500);
    point(940);
    end();
    expect(heard).not.toHaveBeenCalled();
    frame(12);
    expect(view()).toBe(saved);
    fireEvent.keyUp(document.body, z);
    frame(12);
    expect(view()).toBe(saved);
  }
  expect(onCamera).not.toHaveBeenCalled();
  window.removeEventListener("keydown", heard);
});

it("peeks only for a plain Z pressed on the canvas", () => {
  const { stage, hold, view, frame } = peekSetup();
  const field = document.body.appendChild(document.createElement("textarea"));
  fireEvent.keyDown(field, z);
  act(() => void vi.advanceTimersByTime(400));
  frame(12);
  expect(view()).toBe(saved);
  field.remove();
  for (const more of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }]) {
    hold({ ...z, ...more });
    // Letting go of the modifier first leaves Z repeating on its own.
    hold({ ...z, repeat: true } as never);
    expect(view()).toBe(saved);
    fireEvent.keyUp(document.body, z);
  }
  // Another key inside the hold, such as Ctrl for an undo, is not a peek.
  fireEvent.keyDown(document.body, z);
  fireEvent.keyDown(document.body, { key: "Control", ctrlKey: true });
  act(() => void vi.advanceTimersByTime(400));
  frame(12);
  expect(view()).toBe(saved);
  // The hand has the canvas until Space is let go.
  fireEvent.keyDown(stage, { code: "Space", key: " " });
  hold();
  expect(view()).toBe(saved);
});

it("peeks and returns at once with reduced motion", () => {
  document.documentElement.dataset.systemReducedMotion = "true";
  const { view, frame } = peekSetup();
  fireEvent.keyDown(document.body, z);
  act(() => void vi.advanceTimersByTime(180));
  frame();
  const out = view();
  expect(out).not.toBe(saved);
  frame(5);
  expect(view()).toBe(out);
  fireEvent.keyUp(document.body, z);
  frame();
  expect(view()).toBe(saved);
});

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
