// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, Profiler, useState, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { AppViewEvent } from "../../ipc/bridgeContract";
import { Overlay, dialogPanel } from "../Overlay";
import { CANVAS_MOVED } from "../editor/floatingMenuPosition";
import { CanvasStage, type CanvasStageHandle } from "./CanvasStage";
import { beside, fitCamera, world } from "./stageGeometry";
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

it("can share the initial view with another widget without shifting the original", () => {
  const table = { x: 0, y: 0, width: 748, height: 470 };
  expect(beside(stock, table, { width: 1300, height: 600 })).toEqual({ ...table, x: 440, y: 95 });
  expect(beside(stock, table, { width: 1100, height: 600 })).toBeNull();
});

it("expands and restores from the title with Enter without stealing it from chat", () => {
  const { grip, app, input } = setup();
  expect(screen.queryAllByRole("button", { name: "Expand" })).toHaveLength(0);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(app.hasAttribute("data-cv-expanded")).toBe(false);
  fireEvent.keyDown(grip, { key: "Enter" });
  expect(app.hasAttribute("data-cv-expanded")).toBe(true);
  expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy();
  fireEvent.keyDown(grip, { key: "Enter" });
  expect(app.hasAttribute("data-cv-expanded")).toBe(false);
});

it("frames all widgets on arrival and preserves a chosen world point across window sizes", () => {
  const { stage, ref, camera, app } = setup();
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  const guest = app.querySelector("webview");
  const resize = (width: number, height: number) => {
    stage.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
  };
  resize(1920, 1080);
  act(() => ref.current!.restore(null));
  expect(ref.current!.center()).toEqual({ x: 360, y: 330 });
  expect(camera.current.zoom).toBe(1);
  expect(plane.style.transform).toBe("translate(600px, 201px) scale(1)");

  resize(700, 600);
  act(() => ref.current!.restore(null));
  expect(camera.current.zoom).toBeCloseTo(652 / 880);
  const center = { x: -41, y: 185 };
  act(() => ref.current!.restore({ center, zoom: 1.5 }));
  expect(ref.current!.center()).toEqual(center);
  expect(camera.current.zoom).toBe(1.5);
  expect(app.querySelector("webview")).toBe(guest);
});

it("keeps widget dialogs outside the clipped canvas and its pointer gestures", () => {
  const { stage } = setup(<Overlay panelProps={dialogPanel("File details")}>Details</Overlay>);
  const dialog = screen.getByRole("dialog", { name: "File details" });
  expect(stage.contains(dialog)).toBe(false);
  fireEvent.pointerDown(dialog, press);
  expect(stage.hasAttribute("data-cv-dragging")).toBe(false);
});

it("composes wheel inputs immediately, paints once per frame, and keeps the last position on exit", () => {
  vi.useFakeTimers();
  const { stage, ref, rendered, camera, zoomLabel, unmount } = setup(undefined, false);
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  const before = plane.style.transform;
  rendered.mockClear();
  fireEvent.wheel(stage, { deltaY: 12 });
  fireEvent.wheel(stage, { deltaX: 20 });
  fireEvent.wheel(stage, { ...press, ctrlKey: true, deltaY: -120 });
  const c = camera.current;
  expect(world(c, { x: 90, y: 180 })).toEqual({ x: expect.closeTo(60), y: expect.closeTo(504) });
  expect(ref.current!.center()).toEqual(world(c, { x: 450, y: 341 }));
  expect(plane.style.transform).toBe(before);
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(plane.style.transform).toBe(`translate(${c.x}px, ${c.y}px) scale(${c.zoom})`);
  expect(zoomLabel.current.textContent).toBe(`${Math.round(c.zoom * 100)}%`);
  expect(rendered).not.toHaveBeenCalled();
  act(() => ref.current!.reset());
  fireEvent.keyDown(stage, { key: "ArrowRight" });
  const saved = camera.current;
  expect(saved.zoom).toBeCloseTo(1);
  expect(saved.x).toBeCloseTo(450 - world(c, { x: 450, y: 341 }).x - 48);
  unmount();
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(camera.current).toEqual(saved);
  expect(zoomLabel.current.textContent).toBe(`${Math.round(c.zoom * 100)}%`);
});

it("tells open note menus when a pan or zoom moves the notes under them", () => {
  vi.useFakeTimers();
  const { stage } = setup(undefined, false);
  const moved = vi.fn();
  window.addEventListener(CANVAS_MOVED, moved);
  fireEvent.wheel(stage, { deltaY: 12 });
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(moved).toHaveBeenCalledTimes(1);
  fireEvent.wheel(stage, { ...press, ctrlKey: true, deltaY: -120 });
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(moved).toHaveBeenCalledTimes(2);
  window.removeEventListener(CANVAS_MOVED, moved);
});

it("tells open note menus when a card moves under them, and when it settles", () => {
  const { grip, stage } = setup();
  const moved = vi.fn();
  window.addEventListener(CANVAS_MOVED, moved);
  fireEvent.pointerDown(grip, press);
  moved.mockClear();
  fireEvent.pointerMove(stage, next);
  expect(moved).toHaveBeenCalled();
  moved.mockClear();
  fireEvent.pointerUp(stage, next);
  expect(moved).toHaveBeenCalled();
  window.removeEventListener(CANVAS_MOVED, moved);
});

it("brings a tabbed-to grip back within reach after panning away", () => {
  const { grip, onCamera } = setup();
  grip.getBoundingClientRect = () => new DOMRect(950, 800, 200, 21);
  act(() => grip.focus());
  const c = onCamera.mock.lastCall?.[0];
  expect(c).toBeDefined();
  expect(c.zoom).toBe(initial.zoom);
  expect(1150 + c.x - initial.x).toBeLessThan(940);
  expect(821 + c.y - initial.y).toBeLessThan(646);
});

it("recenters an already active widget even when the layout and focus stay unchanged", () => {
  vi.useFakeTimers();
  const { stage, ref, camera, zoomLabel } = setup();
  fireEvent.wheel(stage, { deltaY: 120 });
  act(() => ref.current!.reset());
  const nextCamera = { x: 100, y: 40, zoom: 1 };
  act(() => ref.current!.centerOn({ x: 100, y: 151, width: 500, height: 300 }));
  expect(ref.current!.center()).toEqual({ x: 350, y: 301 });
  expect(camera.current).toEqual(nextCamera);
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(stage.querySelector<HTMLElement>(".cv-plane")!.style.transform).toBe(
    "translate(100px, 40px) scale(1)",
  );
  expect(zoomLabel.current.textContent).toBe("100%");
});

it("fits a tall room above the dock when reopening it in a smaller window", () => {
  const { ref, camera } = setup();
  const bounds = { x: 503, y: 301, width: 434, height: 610 };
  act(() => ref.current!.zoomBy(3));
  act(() => ref.current!.centerOn(bounds));
  const { y, zoom } = camera.current;
  expect(y + bounds.y * zoom).toBeGreaterThan(56);
  expect(y + (bounds.y + bounds.height) * zoom).toBeLessThan(700 - 74);
  expect(zoom).toBeCloseTo(538 / 610);
});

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

it("expands on a stationary double-click, ignores one after a quick drag, and still restores after keyboard expand", () => {
  const { app, grip, stage, move } = setup();
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, next);
  fireEvent.pointerUp(stage, next);
  fireEvent.doubleClick(grip);
  expect(move).toHaveBeenCalledOnce();
  expect(app.hasAttribute("data-cv-expanded")).toBe(false);
  fireEvent.keyDown(grip, { key: "Enter" });
  expect(app.hasAttribute("data-cv-expanded")).toBe(true);
  fireEvent.doubleClick(grip);
  expect(app.hasAttribute("data-cv-expanded")).toBe(false);
  doubleClick(grip, stage);
  expect(app.hasAttribute("data-cv-expanded")).toBe(true);
});

it("pans from the paper showing inside a card without raising it", () => {
  const { app, stage, move, onCamera, onFocus } = setup();
  fireEvent.pointerDown(app, press);
  expect(stage.hasAttribute("data-cv-panning")).toBe(true);
  fireEvent.pointerUp(stage, next);
  expect(move).not.toHaveBeenCalled();
  expect(onFocus).not.toHaveBeenCalled();
  expect(onCamera).toHaveBeenLastCalledWith({ ...initial, x: 130, y: -96 });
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

// Chromium reports a notch of a mouse wheel as 120 wheelDelta units, and a
// trackpad swipe in pixels, as three times its deltaY.
function wheel(target: Element, init: WheelEventInit, wheelDeltaY: number) {
  const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "wheelDeltaY", { value: wheelDeltaY });
  fireEvent(target, event);
}

it("pans for a whole trackpad swipe, zooms for a pinch, and zooms for mouse wheel notches", () => {
  vi.useFakeTimers();
  const { stage, camera } = setup();
  // A near-vertical two-finger swipe, as macOS reports it.
  for (const deltaX of [0, 1, 0, 2, 0, -1]) {
    wheel(stage, { ...press, deltaX, deltaY: 8 }, -24);
    vi.advanceTimersByTime(16);
  }
  expect(camera.current.zoom).toBe(initial.zoom);
  expect(camera.current.y).toBe(initial.y - 48);
  expect(camera.current.x).toBe(initial.x - 2);

  vi.advanceTimersByTime(500);
  const before = camera.current;
  wheel(stage, { ...press, ctrlKey: true, deltaY: -10 }, 30);
  expect(camera.current.zoom).toBeGreaterThan(before.zoom);

  vi.advanceTimersByTime(500);
  const pinched = camera.current;
  wheel(stage, { ...press, deltaY: 4.000244140625 }, -120);
  vi.advanceTimersByTime(40);
  wheel(stage, { ...press, deltaY: 4.000244140625 }, -120);
  expect(camera.current.zoom).toBeLessThan(pinched.zoom);
  expect(camera.current.x).not.toBe(pinched.x);

  // A purely vertical swipe pans too.
  vi.advanceTimersByTime(500);
  const zoomed = camera.current;
  for (let i = 0; i < 3; i += 1) {
    wheel(stage, { ...press, deltaY: 6 }, -18);
    vi.advanceTimersByTime(16);
  }
  expect(camera.current).toEqual({ ...zoomed, y: zoomed.y - 18 });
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

it("opens widget settings from the header and restores its size without replacing the guest", () => {
  const { app, move } = setup();
  const guest = app.querySelector("webview");
  fireEvent.click(app.querySelector("button[aria-label='Widget settings']")!);
  fireEvent.click(screen.getByRole("menuitem", { name: "Reset size", hidden: true }));
  expect(move).toHaveBeenCalledWith("stock", { ...stock, width: 540, height: 560 });
  expect(app.querySelector("webview")).toBe(guest);
});

it("opens App access from an app widget's menu", () => {
  const onAppAccess = vi.fn();
  render(
    <CanvasStage
      placements={[
        { id: "app-card", source: { kind: "app", path: "orders" }, z: 1, bounds: stock },
      ]}
      camera={initial}
      activeId={null}
      expandedId={null}
      onCamera={vi.fn()}
      onFocus={vi.fn()}
      onMove={vi.fn()}
      onExpand={vi.fn()}
      onRemove={vi.fn()}
      onAppAccess={onAppAccess}
      onDropFiles={vi.fn()}
      renderTitle={() => "Orders"}
      renderBody={() => <div />}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "App access", hidden: true }));
  expect(onAppAccess).toHaveBeenCalledExactlyOnceWith("orders");
});

it("offers no Reset size for a widget whose source can't be opened", () => {
  const remove = vi.fn();
  render(
    <CanvasStage
      placements={[{ id: "gone", source: null, z: 1, bounds: stock }]}
      camera={initial}
      activeId={null}
      expandedId={null}
      onCamera={vi.fn()}
      onFocus={vi.fn()}
      onMove={vi.fn()}
      onExpand={vi.fn()}
      onRemove={remove}
      onDropFiles={vi.fn()}
      renderTitle={() => "Unavailable"}
      renderBody={() => null}
    />,
  );
  const card = document.querySelector("[data-cv-id='gone']")!;
  expect(card.getAttribute("data-cv-kind")).toBe("unavailable");
  fireEvent.click(card.querySelector("button[aria-label='Widget settings']")!);
  expect(screen.queryByRole("menuitem", { name: "Reset size", hidden: true })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from canvas", hidden: true }));
  expect(remove).toHaveBeenCalledWith("gone");
});

it("keeps the wheel pivot and the center under reset, and fits all widgets between controls", () => {
  const { input, ref, onCamera } = setup();
  const pivot = { x: 90, y: 180 };
  fireEvent.wheel(input, { ...press, ctrlKey: true, deltaY: -120 });
  const zoomed = onCamera.mock.lastCall![0];
  expect(zoomed.zoom).toBeGreaterThan(initial.zoom);
  expect(world(zoomed, pivot).x).toBeCloseTo(world(initial, pivot).x);
  expect(world(zoomed, pivot).y).toBeCloseTo(world(initial, pivot).y);
  const center = ref.current!.center();
  act(() => ref.current!.reset());
  expect(ref.current!.center().x).toBeCloseTo(center.x);
  expect(onCamera.mock.lastCall![0].zoom).toBeCloseTo(1);
  act(() => ref.current!.fit());
  const camera = onCamera.mock.lastCall![0];
  expect(ref.current!.center()).toEqual({ x: expect.closeTo(360), y: expect.closeTo(330) });
  for (const { bounds: b } of placements) {
    expect(camera.x + b.x * camera.zoom).toBeGreaterThanOrEqual(23.99);
    expect(camera.y + b.y * camera.zoom).toBeGreaterThan(56);
    expect(camera.x + (b.x + b.width) * camera.zoom).toBeLessThanOrEqual(876.01);
    expect(camera.y + (b.y + b.height) * camera.zoom).toBeLessThan(626);
  }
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

it("previews pan and drag imperatively without re-rendering CanvasStage or rewriting --cv-handle on pointermove", () => {
  const { stage, app, grip, move, onCamera, stageCommits } = setup();
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  const setProperty = vi.spyOn(plane.style, "setProperty");

  // Pan gesture: 10 pointerMove events should update transform with zero React renders and zero --cv-handle writes.
  fireEvent.pointerDown(stage, { ...press, clientX: 200, clientY: 200 });
  stageCommits.mockClear();
  setProperty.mockClear();
  for (let i = 1; i <= 10; i++) {
    fireEvent.pointerMove(stage, { ...press, clientX: 200 + i * 5, clientY: 200 - i * 3 });
  }
  expect(plane.style.transform).toBe(
    `translate(${initial.x + 50}px, ${initial.y - 30}px) scale(${initial.zoom})`,
  );
  expect(stageCommits).not.toHaveBeenCalled();
  expect(setProperty).not.toHaveBeenCalled();
  fireEvent.pointerUp(stage, { ...press, clientX: 250, clientY: 170 });
  expect(onCamera).toHaveBeenCalledWith({ ...initial, x: initial.x + 50, y: initial.y - 30 });

  // Card drag gesture: 10 pointerMove events should update card style directly with zero React renders.
  const saved = app.style.transform;
  fireEvent.pointerDown(grip, press);
  stageCommits.mockClear();
  for (let i = 1; i <= 10; i++) {
    fireEvent.pointerMove(stage, {
      ...press,
      clientX: press.clientX + i * 4,
      clientY: press.clientY + i * 2,
    });
  }
  expect(app.style.transform).toBe(
    `translate(${stock.x + 40 / initial.zoom}px, ${stock.y + 20 / initial.zoom}px)`,
  );
  expect(stageCommits).not.toHaveBeenCalled();
  fireEvent.pointerUp(stage, {
    ...press,
    clientX: press.clientX + 40,
    clientY: press.clientY + 20,
  });
  expect(move).toHaveBeenCalledWith("stock", {
    ...stock,
    x: stock.x + 40 / initial.zoom,
    y: stock.y + 20 / initial.zoom,
  });
  expect(app.style.transform).toBe(saved);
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
