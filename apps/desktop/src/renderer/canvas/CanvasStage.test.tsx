// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, Profiler, useState, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { AppViewEvent } from "../../ipc/bridgeContract";
import { CanvasStage, type CanvasStageHandle } from "./CanvasStage";
import { fitCamera, world } from "./stageGeometry";
import type { Placement } from "./types";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const initial = { x: 80, y: -60, zoom: 0.5 };
const stock = { x: -80, y: 180, width: 500, height: 300 };
const placements: Placement[] = [
  { id: "stock", source: { kind: "app", path: "inventory" }, z: 1, bounds: stock },
  { id: "room", source: { kind: "room" }, z: 2, bounds: { ...stock, x: 300 } },
];

function setup(overlay?: ReactNode, wheelZoom = true) {
  const ref = createRef<CanvasStageHandle>();
  const camera = { current: initial };
  const zoomLabel = { current: document.createElement("button") };
  const rendered = vi.fn();
  const stageCommits = vi.fn();
  const move = vi.fn();
  const onCamera = vi.fn();
  const onDropFiles = vi.fn();
  const onFocus = vi.fn();
  function Surface() {
    const [activeId, focus] = useState("room");
    const [inFocus, setFocus] = useState(true);
    const [expandedId, expand] = useState<string | null>(null);
    return (
      <Profiler id="canvas-stage" onRender={stageCommits}>
        <CanvasStage
          ref={ref}
          wheelZoom={wheelZoom}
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
          onExitFocus={inFocus ? () => setFocus(false) : undefined}
          onCamera={(next) => {
            onCamera(next);
            camera.current = next;
          }}
          onExpand={(id) => expand(expandedId === id ? null : id)}
          onDropFiles={onDropFiles}
          dropLabel="Copy into Fair"
          onRemove={vi.fn()}
          renderTitle={(p) => p.id}
          renderBody={(p) => {
            rendered(p.id);
            return p.id === "room" ? (
              <>
                <textarea data-canvas-room />
                {inFocus && <button onClick={() => setFocus(false)}>Exit focus</button>}
                {overlay}
              </>
            ) : (
              <webview data-cv-view="guest" src="about:blank" partition="test" />
            );
          }}
        />
      </Profiler>
    );
  }
  const { container, unmount } = render(<Surface />);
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
    onCamera,
    onDropFiles,
    onFocus,
    rendered,
    stageCommits,
    camera,
    zoomLabel,
    unmount,
  };
}

const press = { pointerId: 3, button: 0, clientX: 130, clientY: 200 };
const next = { ...press, clientX: 180, clientY: 164 };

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
  expect(move).toHaveBeenCalledWith("stock", { ...stock, x: 20, y: 108 });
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
  expect(move).toHaveBeenCalledWith("stock", { x: 180, y: 320, width: 240, height: 160 });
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
  expect(move).toHaveBeenCalledWith("stock", { ...stock, x: -81 });
  fireEvent.keyDown(grip, { key: "ArrowDown", altKey: true });
  expect(move).toHaveBeenCalledWith("stock", { ...stock, height: 308 });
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

it("pans with Space over a widget, releases on blur and leaves text and buttons alone", () => {
  const { stage, input, grip, camera, move } = setup();
  const space = { key: " ", code: "Space" };
  expect(fireEvent.keyDown(input, space)).toBe(true);
  expect(fireEvent.keyDown(grip, space)).toBe(false);
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerUp(stage, next);
  expect(move).not.toHaveBeenCalled();
  expect(camera.current).toEqual({ ...initial, x: 130, y: -96 });
  fireEvent.blur(window);
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerUp(stage, next);
  expect(move).toHaveBeenCalledOnce();
  fireEvent.keyDown(grip, { key: "@", code: "Digit2", shiftKey: true });
  expect(camera.current.zoom).toBeGreaterThan(1);
  fireEvent.keyDown(stage, { key: "!", code: "Digit1", shiftKey: true });
  expect(camera.current).toEqual(fitCamera(stage.getBoundingClientRect(), placements));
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
          onMove={(id, bounds) =>
            setItems((current) =>
              current.map((item) => (item.id === id ? { ...item, bounds } : item)),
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
