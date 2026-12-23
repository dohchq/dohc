// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
type Motion = { id: string; frames: Keyframe[]; at: number; cancel: ReturnType<typeof vi.fn> };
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
  Element.prototype.animate = function (this: HTMLElement, frames: Keyframe[]) {
    const motion: Motion = { id: this.dataset.cvId!, frames, at: 0.5, cancel: vi.fn() };
    motions.push(motion);
    return {
      cancel: motion.cancel,
      playState: "running",
      effect: { getComputedTiming: () => ({ progress: motion.at }) },
    } as never;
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
