// @vitest-environment jsdom
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { createRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppViewEvent } from "../../ipc/bridgeContract";
import { CanvasStage, type CanvasStageHandle } from "./CanvasStage";
import { world } from "./stageGeometry";
import type { Bounds, MoveInput, Placement } from "./types";

// A slow run would turn a quick pan into a flick. Tests that flick set their own event times.
// React reads the clock itself when an event's time is 0.
let eventTime: { mockRestore(): void };
beforeEach(() => {
  eventTime = vi.spyOn(Event.prototype, "timeStamp", "get").mockReturnValue(1);
});
afterEach(() => {
  eventTime.mockRestore();
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const initial = { x: 80, y: -60, zoom: 0.5 };
const stock = { x: -80, y: 180, width: 500, height: 300 };
const stockMoved = (to: Partial<Bounds>, input: MoveInput = "drag", from: Bounds = stock) =>
  [[{ id: "stock", from, to: { ...from, ...to } }], input] as const;
const placements: Placement[] = [
  { id: "stock", source: { kind: "app", path: "inventory" }, z: 1, bounds: stock },
  { id: "room", source: { kind: "room" }, z: 2, bounds: { ...stock, x: 300 } },
];

function setup() {
  const ref = createRef<CanvasStageHandle>();
  const camera = { current: initial };
  const zoomLabel = { current: document.createElement("button") };
  const rendered = vi.fn();
  const move = vi.fn();
  const reuse = vi.fn(async () => undefined);
  const onCamera = vi.fn();
  const onDropFiles = vi.fn();
  const onNewNote = vi.fn();
  const onPaste = vi.fn();
  const onFocus = vi.fn();
  function Surface() {
    const [activeId, focus] = useState("room");
    const [inFocus, setFocus] = useState(true);
    const [expandedId, expand] = useState<string | null>(null);
    return (
      <CanvasStage
        ref={ref}
        wheelZoom
        placements={placements
          .map((p) => (p.id === activeId ? { ...p, z: 5 } : p))
          .sort((a, b) => a.z - b.z)}
        camera={camera.current}
        zoomLabel={zoomLabel}
        activeId={activeId}
        expandedId={expandedId}
        onFocus={(id) => {
          onFocus(id);
          focus(id);
        }}
        onMove={move}
        onReuse={reuse}
        onExitFocus={inFocus ? () => setFocus(false) : undefined}
        onCamera={(next) => {
          onCamera(next);
          camera.current = next;
        }}
        onExpand={(id) => expand(expandedId === id ? null : id)}
        onDropFiles={onDropFiles}
        onNewNote={onNewNote}
        onPaste={onPaste}
        dropLabel="Copy into Fair"
        onRemove={vi.fn()}
        renderTitle={(p) => p.id}
        renderBody={(p) => {
          rendered(p.id);
          return p.id === "room" ? (
            <>
              <textarea data-canvas-room />
              {inFocus && <button onClick={() => setFocus(false)}>Exit focus</button>}
            </>
          ) : (
            <webview data-cv-view="guest" src="about:blank" partition="test" />
          );
        }}
      />
    );
  }
  const { container } = render(<Surface />);
  const stage = screen.getByRole("region", { name: "Canvas" });
  stage.getBoundingClientRect = () => new DOMRect(40, 20, 900, 700);
  const app = screen.getByRole("article", { name: "stock" });
  const grip = screen.getByRole("group", { name: "stock" });
  const input = screen.getByRole("textbox");
  return {
    ref,
    stage,
    app,
    grip,
    input,
    container,
    move,
    reuse,
    onCamera,
    onDropFiles,
    onNewNote,
    onPaste,
    onFocus,
    rendered,
    camera,
    zoomLabel,
  };
}

const press = { pointerId: 3, button: 0, clientX: 130, clientY: 200 };
const next = { ...press, clientX: 180, clientY: 164 };

it("drops a widget on another tab without moving it, except when resizing or cancelling", () => {
  const { stage, app, grip, move, reuse } = setup();
  const tab = document.createElement("button");
  tab.dataset.cvTab = "fair";
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => tab });
  try {
    const before = app.style.transform;
    fireEvent.pointerDown(grip, press);
    fireEvent.pointerMove(stage, next);
    expect(tab.hasAttribute("data-cv-reuse")).toBe(true);
    expect(app.style.transform).toBe(before);
    fireEvent.pointerCancel(stage, next);
    expect(tab.hasAttribute("data-cv-reuse")).toBe(false);
    expect(reuse).not.toHaveBeenCalled();
    fireEvent.pointerDown(grip, press);
    fireEvent.pointerMove(stage, next);
    fireEvent.pointerUp(stage, next);
    expect(reuse).toHaveBeenCalledWith("stock", "fair");
    expect(app.style.transform).toBe(before);
    expect(move).not.toHaveBeenCalled();
    fireEvent.pointerDown(app.querySelector("[data-cv-edge=se]")!, press);
    fireEvent.pointerUp(stage, next);
    expect(move).toHaveBeenCalledOnce();
    expect(reuse).toHaveBeenCalledOnce();
  } finally {
    Reflect.deleteProperty(document, "elementFromPoint");
  }
});

it("makes a note at the double-click and leaves widget clicks and panning alone", () => {
  const { stage, input, onNewNote } = setup();
  fireEvent.doubleClick(input, press);
  expect(onNewNote).not.toHaveBeenCalled();
  fireEvent.doubleClick(stage, press);
  expect(onNewNote).toHaveBeenCalledWith(world(initial, { x: 90, y: 180 }));
  fireEvent.pointerDown(stage, press);
  fireEvent.pointerMove(stage, next);
  fireEvent.pointerUp(stage, next);
  fireEvent.doubleClick(stage, next);
  expect(onNewNote).toHaveBeenCalledOnce();
});

it("pastes when the canvas has no focused control, except under a modal or on a hidden canvas", () => {
  const { stage, onPaste } = setup();
  const clipboardData = { files: [], getData: () => "Pick up prints" };
  fireEvent.paste(document.body, { clipboardData });
  expect(onPaste).toHaveBeenCalledWith("Pick up prints", []);
  stage.hidden = true;
  fireEvent.paste(document.body, { clipboardData });
  stage.hidden = false;
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("role", "dialog");
  document.body.append(modal);
  try {
    fireEvent.paste(document.body, { clipboardData });
  } finally {
    modal.remove();
  }
  expect(onPaste).toHaveBeenCalledOnce();
});

it("pastes only on the paper, leaving the Room and gestures alone", () => {
  const { stage, input, onPaste } = setup();
  const clipboardData = { files: [], getData: () => "Shopping list" };
  expect(fireEvent.paste(input, { clipboardData })).toBe(true);
  expect(onPaste).not.toHaveBeenCalled();
  expect(fireEvent.paste(stage, { clipboardData })).toBe(false);
  expect(onPaste).toHaveBeenCalledWith("Shopping list", []);
  fireEvent.pointerDown(stage, press);
  expect(fireEvent.paste(stage, { clipboardData })).toBe(true);
  expect(onPaste).toHaveBeenCalledOnce();
});

// A real double-click lands after two stationary presses on the same spot.
function doubleClick(grip: HTMLElement, stage: HTMLElement) {
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerUp(stage, press);
  fireEvent.doubleClick(grip);
}

it("raises without reparenting the guest, previews in world units, and saves only on release", () => {
  const { app, grip, input, move, stage, onFocus } = setup();
  const view = app.querySelector("webview")!;
  const saved = app.style.transform;
  fireEvent.change(input, { target: { value: "draft" } });
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, next);
  expect(app.style.transform).toBe("translate(20px, 108px)");
  expect(move).not.toHaveBeenCalled();
  expect(app.style.zIndex).toBe("5");
  expect(onFocus).toHaveBeenCalledOnce();
  expect(stage.querySelector("article")).toBe(app);
  fireEvent.pointerUp(stage, next);
  expect(move).toHaveBeenCalledTimes(1);
  expect(move).toHaveBeenCalledWith(...stockMoved({ x: 20, y: 108 }));
  expect(app.style.transform).toBe(saved);
  doubleClick(grip, stage);
  expect(input.closest("[inert]")).toBeTruthy();
  expect(app.querySelector("webview")).toBe(view);
  fireEvent.keyDown(grip, { key: "Escape" });
  expect(screen.getByRole("textbox")).toBe(input);
  expect((input as HTMLTextAreaElement).value).toBe("draft");
  expect(app.querySelector("webview")).toBe(view);
});

it("holds the opposite corner when clamped and discards interrupted moves", () => {
  const { app, grip, move, stage } = setup();
  const corner = app.querySelector("[data-cv-edge=nw]")!;
  fireEvent.pointerDown(corner, press);
  fireEvent.pointerUp(stage, { ...press, clientX: 600, clientY: 600 });
  expect(move).toHaveBeenCalledWith(
    ...stockMoved({ x: 180, y: 320, width: 240, height: 160 }, "resize"),
  );
  for (const interrupt of [
    () => fireEvent.pointerCancel(stage, next),
    () => fireEvent.keyDown(grip, { key: "Escape" }),
    () => fireEvent.blur(window),
    () => fireEvent.lostPointerCapture(grip, next),
  ]) {
    fireEvent.pointerDown(grip, press);
    fireEvent.pointerMove(stage, next);
    expect(stage.hasAttribute("data-cv-dragging")).toBe(true);
    interrupt();
    expect(stage.hasAttribute("data-cv-dragging")).toBe(false);
    fireEvent.pointerUp(stage, next);
  }
  expect(move).toHaveBeenCalledOnce();
});

it("pans the paper while preserving body scroll and text input, with keyboard control from the grip", () => {
  const { grip, stage, input, move, onCamera } = setup();
  fireEvent.wheel(input, { deltaY: 30 });
  fireEvent.keyDown(input, { key: "ArrowLeft" });
  fireEvent.pointerDown(stage, press);
  fireEvent.pointerUp(stage, press);
  expect(move).not.toHaveBeenCalled();
  expect(onCamera).not.toHaveBeenCalled();
  fireEvent.wheel(stage, { deltaX: 5, deltaY: -20 });
  expect(onCamera).toHaveBeenLastCalledWith({ ...initial, x: 75, y: -40 });
  fireEvent.pointerDown(input, { ...press, button: 1 });
  fireEvent.pointerUp(stage, { ...next, button: 1 });
  expect(onCamera).toHaveBeenLastCalledWith({ ...initial, x: 125, y: -76 });
  fireEvent.keyDown(grip, { key: "ArrowLeft", shiftKey: true });
  expect(move).toHaveBeenCalledWith(...stockMoved({ x: -81 }, "key"));
  fireEvent.keyDown(grip, { key: "ArrowDown", altKey: true });
  expect(move).toHaveBeenCalledWith(...stockMoved({ height: 308 }, "key"));
});

it("zooms with a plain wheel at the pointer and leaves scrolling inside widgets alone", () => {
  const { stage, input, camera, grip } = setup();
  const at = { x: 90, y: 180 };
  fireEvent.wheel(stage, { ...press, deltaY: -100 });
  const zoomed = camera.current;
  expect(zoomed.zoom).toBeGreaterThan(initial.zoom);
  expect(world(zoomed, at).y).toBeCloseTo(world(initial, at).y);
  fireEvent.wheel(input, { ...press, deltaY: 100 });
  expect(camera.current).toBe(zoomed);
  fireEvent.wheel(grip, { ...press, deltaY: 100 });
  expect(camera.current.zoom).toBeCloseTo(initial.zoom);
  fireEvent.wheel(stage, { ...press, shiftKey: true, deltaY: 12 });
  expect(camera.current.x).toBeCloseTo(initial.x - 12);
});

it("drops copies in world coordinates and leaves chat and app drops alone", () => {
  const { app, input, stage, onDropFiles } = setup();
  const files = [new File(["bytes"], "notes.txt")];
  const send = (type: string, to: Element) =>
    fireEvent(
      to,
      Object.assign(new MouseEvent(type, { ...press, bubbles: true, cancelable: true }), {
        dataTransfer: { types: ["Files"], files },
      }),
    );
  send("dragover", stage);
  expect(screen.getByText("Copy into Fair")).toBeTruthy();
  send("drop", input);
  send("drop", app.querySelector("webview")!);
  expect(onDropFiles).not.toHaveBeenCalled();
  send("drop", stage);
  expect(screen.queryByText("Copy into Fair")).toBeNull();
  expect(onDropFiles).toHaveBeenCalledWith(files, { x: 20, y: 480 });
});

it("accepts gestures only from the mounted guest in the active canvas and hands off from native to DOM input", () => {
  let emit!: (event: AppViewEvent) => void;
  vi.stubGlobal("dohcDesktop", {
    onAppViewEvent: (fn: typeof emit) => {
      emit = fn;
    },
  });
  const { stage, container, onCamera, grip, app } = setup();
  const event = {
    kind: "canvas-input",
    phase: "zoom",
    placementId: "stock",
    viewId: "guest",
    x: 130,
    y: 200,
    delta: -100,
  } as const;
  act(() => emit({ ...event, viewId: "old" }));
  act(() => emit({ ...event, placementId: "room" }));
  container.setAttribute("inert", "");
  act(() => emit(event));
  container.removeAttribute("inert");
  expect(onCamera).not.toHaveBeenCalled();
  act(() => emit({ ...event, phase: "start" }));
  fireEvent.pointerMove(stage, { ...next, buttons: 4 });
  fireEvent.pointerUp(stage, { ...next, button: 1 });
  expect(onCamera).toHaveBeenLastCalledWith({ ...initial, x: 130, y: -96 });
  act(() => emit(event));
  expect(onCamera.mock.lastCall![0].zoom).toBeGreaterThan(initial.zoom);

  const cancel = { ...event, phase: "cancel" } as const;
  doubleClick(grip, stage);
  act(() => emit(cancel));
  expect(app.hasAttribute("data-cv-expanded")).toBe(false);
  act(() => emit({ ...event, phase: "start" }));
  act(() => emit(cancel));
  act(() => emit({ ...cancel, viewId: "old" }));
  expect(screen.getByText("Exit focus")).toBeTruthy();
  act(() => emit(cancel));
  expect(screen.queryByText("Exit focus")).toBeNull();
});

it("keeps a dragged card at its committed drop position even when the parent re-renders mid-drag", () => {
  function ControlledSurface() {
    const [items, setItems] = useState(placements);
    const [tick, setTick] = useState(0);
    return (
      <>
        <button type="button" onClick={() => setTick((n) => n + 1)}>
          Re-render {tick}
        </button>
        <CanvasStage
          placements={items}
          camera={initial}
          activeId="stock"
          expandedId={null}
          onFocus={vi.fn()}
          onMove={([move]) =>
            setItems((current) =>
              current.map((item) => (item.id === move!.id ? { ...item, bounds: move!.to } : item)),
            )
          }
          onCamera={vi.fn()}
          onExpand={vi.fn()}
          onDropFiles={vi.fn()}
          onRemove={vi.fn()}
          renderTitle={(p) => p.id}
          renderBody={(p) => <div data-tick={tick}>{p.id}</div>}
        />
      </>
    );
  }
  render(<ControlledSurface />);
  const stage = screen.getByRole("region", { name: "Canvas" });
  stage.getBoundingClientRect = () => new DOMRect(40, 20, 900, 700);
  const app = screen.getByRole("article", { name: "stock" });
  const grip = screen.getByRole("group", { name: "stock" });

  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, next);
  expect(app.style.transform).toBe("translate(20px, 108px)");

  // Trigger an unrelated parent re-render while the pointer is held at `next`.
  fireEvent.click(screen.getByRole("button", { name: /Re-render/ }));
  expect(app.style.transform).toBe("translate(20px, 108px)");

  // Drop at the exact same point: DOM must stay at the committed drop bounds.
  fireEvent.pointerUp(stage, next);
  expect(app.style.transform).toBe("translate(20px, 108px)");
});

// jsdom has no drag events.
class FakeDragEvent extends MouseEvent {
  dataTransfer: unknown;
  constructor(type: string, init: MouseEventInit & { dataTransfer?: unknown }) {
    super(type, init);
    this.dataTransfer = init.dataTransfer;
  }
}
beforeEach(() => vi.stubGlobal("DragEvent", FakeDragEvent));
afterEach(() => vi.unstubAllGlobals());

// Stands in for the drawing editor CanvasInk puts over the canvas.
function editorOver(stage: HTMLElement) {
  const draw = document.createElement("div");
  draw.className = "cv-draw";
  draw.dataset.on = "";
  const [paper, panel] = [document.createElement("canvas"), document.createElement("div")];
  draw.append(paper, panel);
  stage.append(draw);
  return { draw, paper, panel };
}

it("leaves pictures dropped on the drawing to the editor and takes every other file", () => {
  const { stage, onDropFiles } = setup();
  const { draw, paper } = editorOver(stage);
  const drop = (file: File) => {
    const items = [{ kind: "file", type: file.type }];
    fireEvent(
      paper,
      Object.assign(new MouseEvent("drop", { ...press, bubbles: true, cancelable: true }), {
        dataTransfer: { types: ["Files"], files: [file], items },
      }),
    );
  };
  const picture = new File(["bytes"], "stall.png", { type: "image/png" });
  drop(picture);
  expect(onDropFiles).not.toHaveBeenCalled();
  const notes = new File(["bytes"], "notes.txt", { type: "text/plain" });
  drop(notes);
  expect(onDropFiles).toHaveBeenLastCalledWith([notes], { x: 20, y: 480 });
  // A drawing that can't change leaves pictures to the canvas too.
  delete draw.dataset.on;
  drop(picture);
  expect(onDropFiles).toHaveBeenLastCalledWith([picture], { x: 20, y: 480 });
  draw.remove();
});

it("offers no way to rearrange a stage without move, remove and drop handlers", () => {
  const onExpand = vi.fn();
  render(
    <CanvasStage
      placements={placements}
      camera={initial}
      activeId={null}
      expandedId={null}
      onCamera={vi.fn()}
      onFocus={vi.fn()}
      onExpand={onExpand}
      renderTitle={(p) => p.id}
      renderBody={() => null}
    />,
  );
  const stage = screen.getByRole("region", { name: "Canvas" });
  stage.getBoundingClientRect = () => new DOMRect(40, 20, 900, 700);
  const app = screen.getByRole("article", { name: "stock" });
  const grip = screen.getByRole("group", { name: "stock" });
  const saved = app.style.transform;
  expect(stage.querySelector(".cv-edge")).toBeNull();
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, next);
  fireEvent.pointerUp(stage, next);
  fireEvent.keyDown(grip, { key: "ArrowRight" });
  expect(app.style.transform).toBe(saved);
  // Panning first still leaves double-click to expand.
  fireEvent.pointerDown(stage, press);
  fireEvent.pointerMove(stage, next);
  fireEvent.pointerUp(stage, next);
  doubleClick(grip, stage);
  expect(onExpand).toHaveBeenCalledWith("stock");
  fireEvent(
    stage,
    Object.assign(new MouseEvent("dragover", { ...press, bubbles: true, cancelable: true }), {
      dataTransfer: { types: ["Files"], files: [] },
    }),
  );
  expect(stage.querySelector(".cv-drop")).toBeNull();
  // Nothing here can change, so the widget has no menu.
  expect(within(app).queryByRole("button", { name: "Widget settings" })).toBeNull();
});

it("brings a widget into view only when part of it is out of view, framing what it is given", () => {
  const { ref, onCamera } = setup();
  act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 1 }));
  onCamera.mockClear();

  act(() =>
    ref.current!.reveal(
      { x: -420, y: -260, width: 300, height: 200 },
      { x: -420, y: -260, width: 3000, height: 2000 },
    ),
  );
  expect(onCamera).not.toHaveBeenCalled();

  act(() => ref.current!.reveal({ x: 300, y: 0, width: 300, height: 200 }));
  expect(ref.current!.center()).toEqual({ x: 450, y: 100 });
  expect(onCamera.mock.lastCall![0]).toMatchObject({ zoom: 1 });

  act(() =>
    ref.current!.reveal(
      { x: 1600, y: 0, width: 200, height: 200 },
      { x: 1000, y: 0, width: 800, height: 400 },
    ),
  );
  expect(ref.current!.center()).toEqual({ x: 1400, y: 200 });
});

// Frames and event times both run on the fake clock.
function moving() {
  vi.useFakeTimers();
  const s = setup();
  s.container.classList.add("cv-desk");
  const plane = s.stage.querySelector<HTMLElement>(".cv-plane")!;
  const camera = () => {
    const [x, y, zoom] = plane.style.transform.match(/-?[\d.]+(e-?\d+)?/g)!.map(Number);
    return { x: x!, y: y!, zoom: zoom! };
  };
  const frame = (count = 1) =>
    act(() => {
      for (let i = 0; i < count; i++) vi.advanceTimersToNextFrame();
    });
  const fire = (type: "pointerDown" | "pointerMove" | "pointerUp", x: number) => {
    const event = createEvent[type](s.stage, { ...press, clientX: x, clientY: 300 });
    Object.defineProperty(event, "timeStamp", { value: performance.now() + 1 });
    fireEvent(s.stage, event);
  };
  // Drag right at 1 px/ms, then let go.
  const flick = () => {
    fire("pointerDown", 200);
    for (let i = 1; i <= 6; i++) {
      vi.advanceTimersByTime(10);
      fire("pointerMove", 200 + i * 10);
    }
    fire("pointerUp", 260);
  };
  const saved = () => s.onCamera.mock.lastCall![0];
  return { ...s, camera, frame, flick, saved };
}

it("glides to a zoom, saving the goal at once and moving on the first frame", () => {
  const { ref, camera, frame, saved, onCamera, zoomLabel, container, rendered } = moving();
  const before = ref.current!.center();
  rendered.mockClear();
  act(() => ref.current!.zoomBy(2));
  expect(saved().zoom).toBe(1);
  expect(camera()).toEqual(initial);
  frame();
  expect(camera().zoom).toBeGreaterThan(initial.zoom);
  expect(camera().zoom).toBeLessThan(1);
  expect(container.hasAttribute("data-cv-moving")).toBe(true);
  frame(12);
  expect(camera()).toEqual(saved());
  expect(zoomLabel.current.textContent).toBe("100%");
  expect(ref.current!.center().x).toBeCloseTo(before.x);
  expect(onCamera).toHaveBeenCalledOnce();
  expect(rendered).not.toHaveBeenCalled();
  act(() => void vi.advanceTimersByTime(130));
  expect(container.hasAttribute("data-cv-moving")).toBe(false);
});

it("stops a flick on any press, wheel, key or blur, and saves where it stopped", () => {
  const { flick, frame, camera, saved, input } = moving();
  for (const interrupt of [
    () => fireEvent.pointerDown(document.body),
    () => fireEvent.wheel(input, { deltaY: 30 }),
    () => fireEvent.keyDown(input, { key: "a" }),
    () => fireEvent.blur(window),
  ]) {
    flick();
    frame(3);
    const at = camera();
    // Space held for the hand repeats while the canvas coasts.
    fireEvent.keyDown(document.body, { key: " ", code: "Space", repeat: true });
    expect(saved()).not.toEqual(at);
    interrupt();
    expect(saved()).toEqual(at);
    frame(20);
    expect(camera()).toEqual(at);
  }
});
