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
import { createRef, Profiler, useContext, useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppViewEvent } from "../../ipc/bridgeContract";
import { CanvasStage, type CanvasStageHandle } from "./CanvasStage";
import type { StageProps } from "./CanvasStage.testSupport";
import { widgetSize } from "./canvasPlacement";
import { CanvasReadable, useOpenNear } from "./openNear";
import { fitCamera, viewport, world } from "./stageGeometry";
import type { Bounds, MoveInput, Placement } from "./types";
import { playSound } from "../sound";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";

vi.mock("../sound", () => ({ playSound: vi.fn() }));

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

const stageDefaults = {
  camera: initial,
  activeId: null,
  expandedId: null,
  onCamera: () => {},
  onFocus: () => {},
  onExpand: () => {},
  renderTitle: (p) => p.id,
  renderBody: () => null,
} satisfies Omit<StageProps, "placements">;

it("releases a file at the edge when its placement is replaced or leaves the private canvas", () => {
  const ctx = {
    channel: { id: "original" },
    workspaceId: "home",
    directOpen: true,
    versionEpoch: 1,
  } as NonNullable<StageProps["passageContext"]>;
  const file: Placement = {
    id: "bill",
    reference: "A".repeat(43),
    source: { kind: "file", path: "Bill.pdf" },
    z: 1,
    bounds: stock,
  };
  const show = (card: Placement, context?: StageProps["passageContext"]) => (
    <CanvasStage {...stageDefaults} placements={[card]} passageContext={context} />
  );
  const { rerender } = render(show(file));
  const handle = () => screen.queryByRole("button", { name: "Drag a copy of Bill.pdf" });
  const held = () => screen.queryByRole("group", { name: "File at hand" });
  expect(handle()).toBeNull();
  rerender(show(file, ctx));
  fireEvent.click(handle()!);
  expect(held()).toBeTruthy();
  rerender(show({ ...file, reference: "B".repeat(43) }, ctx));
  expect(held()).toBeNull();
  fireEvent.click(handle()!);
  rerender(show(file));
  expect(held()).toBeNull();
  expect(handle()).toBeNull();
  rerender(show(file, ctx));
  expect(held()).toBeNull();
});

it("keeps the edge preview on the chosen object and releases it if that path changes hands", () => {
  const ctx = {
    channel: { id: "original" },
    workspaceId: "home",
    directOpen: true,
    revision: 4,
  } as NonNullable<StageProps["passageContext"]>;
  const show = (expectedObjectId: string) => (
    <CanvasStage
      {...stageDefaults}
      passageContext={ctx}
      placements={[
        {
          id: "picture",
          reference: "A".repeat(43),
          source: { kind: "file", path: "Dawn.png", expectedObjectId },
          z: 1,
          bounds: stock,
        },
      ]}
    />
  );
  const { rerender } = render(show("my&photo"));
  fireEvent.click(screen.getByRole("button", { name: "Drag a copy of Dawn.png" }));
  const held = screen.getByRole("group", { name: "File at hand" });
  const url = new URL(held.querySelector("img")!.src);
  expect(url.searchParams.get("objectId")).toBe("my&photo");
  expect(url.searchParams.get("v")).toBe("4");
  rerender(show("replacement"));
  expect(held.isConnected).toBe(false);
});

function setup(wheelZoom = true, zoom = initial.zoom) {
  const ref = createRef<CanvasStageHandle>();
  const camera = { current: { ...initial, zoom } };
  const zoomLabel = { current: document.createElement("button") };
  const rendered = vi.fn();
  const stageCommits = vi.fn();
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
      </Profiler>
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
    stageCommits,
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
  expect(onPaste).toHaveBeenCalledWith("Pick up prints", [], false, undefined);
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

it("returns from an overview at reading size and leaves an already legible target still", () => {
  const { ref, onCamera } = setup();
  const bounds = { x: 0, y: 0, width: 300, height: 250 };
  act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 0.15 }));
  act(() => ref.current!.reveal(bounds, "read"));
  expect(onCamera.mock.lastCall?.[0]).toMatchObject({ zoom: 1 });
  onCamera.mockClear();
  act(() => ref.current!.reveal(bounds, "read"));
  expect(onCamera).not.toHaveBeenCalled();
});

it("frames the heading and answer of a large widget even from a close-up", () => {
  const { ref, stage, onCamera } = setup();
  stage.getBoundingClientRect = () => new DOMRect(0, 0, 800, 800);
  act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 2 }));
  const bounds = { x: 1500, y: 2000, width: 440, height: 840 };
  act(() => ref.current!.reveal(bounds, "read"));
  expect(onCamera.mock.lastCall?.[0]).toEqual(
    fitCamera(stage.getBoundingClientRect(), [{ bounds }], 1),
  );
});

it("pans only far enough to show a newly placed note", () => {
  const { stage, ref, onCamera } = setup();
  const { width } = viewport(stage.getBoundingClientRect());
  const bounds = { x: width / 2 - 250, y: 0, width: 300, height: 200 };
  act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 1 }));
  act(() => ref.current!.reveal(bounds, "nearest"));
  expect(ref.current!.center()).toEqual({ x: 50, y: 0 });
  onCamera.mockClear();
  act(() => ref.current!.reveal(bounds, "nearest"));
  expect(onCamera).not.toHaveBeenCalled();
});

it("shows the whole new note in a small window at maximum zoom", () => {
  const { stage, ref, onCamera } = setup();
  stage.getBoundingClientRect = () => new DOMRect(0, 0, 720, 620);
  const bounds = { x: 0, y: 0, width: 280, height: 200 };
  act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 3 }));
  act(() => ref.current!.reveal(bounds, "nearest"));
  expect(onCamera.mock.lastCall?.[0]).toEqual(
    fitCamera(stage.getBoundingClientRect(), [{ bounds }], 3),
  );
});

it("pastes only on the paper, leaving the Room and gestures alone", () => {
  const { stage, input, onPaste } = setup();
  const clipboardData = { files: [], getData: () => "Shopping list" };
  expect(fireEvent.paste(input, { clipboardData })).toBe(true);
  expect(onPaste).not.toHaveBeenCalled();
  expect(fireEvent.paste(stage, { clipboardData })).toBe(false);
  expect(onPaste).toHaveBeenCalledWith("Shopping list", [], false, undefined);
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
  const send = (type: "dragover" | "drop", to: Element) =>
    dragFiles(to, type, { types: ["Files"], files });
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

it("previews pan and drag imperatively without re-rendering CanvasStage or rewriting the handle size on pointermove", () => {
  const { stage, app, grip, move, onCamera, stageCommits } = setup();
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  const setProperty = vi.spyOn(plane.style, "setProperty");
  const setAttribute = vi.spyOn(plane, "setAttribute");

  // Pan gesture: 10 pointerMove events should update transform with zero React renders and zero handle-size writes.
  fireEvent.pointerDown(stage, { ...press, clientX: 200, clientY: 200 });
  stageCommits.mockClear();
  setProperty.mockClear();
  setAttribute.mockClear();
  for (let i = 1; i <= 10; i++) {
    fireEvent.pointerMove(stage, { ...press, clientX: 200 + i * 5, clientY: 200 - i * 3 });
  }
  expect(plane.style.transform).toBe(
    `translate(${initial.x + 50}px, ${initial.y - 30}px) scale(${initial.zoom})`,
  );
  expect(stageCommits).not.toHaveBeenCalled();
  expect(setProperty).not.toHaveBeenCalled();
  expect(setAttribute).not.toHaveBeenCalled();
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
  expect(move).toHaveBeenCalledWith(
    ...stockMoved({ x: stock.x + 40 / initial.zoom, y: stock.y + 20 / initial.zoom }),
  );
  expect(app.style.transform).toBe(saved);
});

// At half zoom, 8 screen px reach 16. The Room's left edge is at 300 and its top at 180.
const nearRoom = { ...press, clientX: press.clientX + 185, clientY: press.clientY + 40 };

it("lines a dragged widget up with its neighbor, saves what it shows and clears the guides", () => {
  const { stage, app, grip, move, stageCommits } = setup();
  const guide = (axis: string) => stage.querySelector<HTMLElement>(`[data-cv-guide=${axis}]`)!;
  fireEvent.pointerDown(grip, press);
  stageCommits.mockClear();
  fireEvent.pointerMove(stage, nearRoom);
  expect(app.style.transform).toBe("translate(300px, 260px)");
  expect(guide("x").hidden).toBe(false);
  expect(guide("x").style.transform).toBe("translate(230px, 30px) scaleY(190)");
  expect(guide("y").hidden).toBe(true);
  expect(stageCommits).not.toHaveBeenCalled();
  fireEvent.pointerUp(stage, nearRoom);
  expect(guide("x").hidden).toBe(true);
  expect(move).toHaveBeenCalledExactlyOnceWith(...stockMoved({ x: 300, y: 260 }));
});

it("ticks once when a guide engages and sounds every drop of a dragged widget", () => {
  const { stage, grip } = setup();
  const played = vi.mocked(playSound);
  played.mockClear();
  // A click that slips, then a free drag someone takes back.
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, { ...press, clientY: press.clientY + 1 });
  fireEvent.pointerUp(stage, { ...press, clientY: press.clientY + 1 });
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, { ...press, clientX: press.clientX + 60, ctrlKey: true });
  fireEvent.pointerCancel(stage, press);
  expect(played).not.toHaveBeenCalled();

  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, nearRoom);
  for (const slip of [1, 2, 1])
    fireEvent.pointerMove(stage, { ...nearRoom, clientX: nearRoom.clientX + slip });
  expect(played.mock.calls).toEqual([["snap"]]);
  fireEvent.pointerCancel(stage, nearRoom);
  // The next drag starts over.
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, nearRoom);
  expect(played.mock.calls).toEqual([["snap"], ["snap"]]);
  fireEvent.pointerUp(stage, nearRoom);
  expect(played.mock.calls).toEqual([["snap"], ["snap"], ["drop"]]);

  // One taken away and put back where it was still lands.
  played.mockClear();
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, { ...press, clientX: press.clientX + 60, ctrlKey: true });
  fireEvent.pointerMove(stage, { ...press, ctrlKey: true });
  fireEvent.pointerUp(stage, { ...press, ctrlKey: true });
  expect(played.mock.calls).toEqual([["drop"]]);
});

it("keeps one guide and ticks once across the full snap range at fractional zoom", () => {
  const { stage, grip, stageCommits } = setup(true, 0.9);
  const played = vi.mocked(playSound);
  played.mockClear();
  fireEvent.pointerDown(grip, press);
  stageCommits.mockClear();
  const guide = stage.querySelector<HTMLElement>("[data-cv-guide=x]")!;
  // Equal widths. Both edges line up at 380 * 0.9 = 342 screen pixels.
  for (let x = 333; x <= 351; x += 1) {
    fireEvent.pointerMove(stage, {
      ...press,
      clientX: press.clientX + x,
      clientY: press.clientY + 40,
    });
    expect(guide.hidden).toBe(Math.abs(x - 342) > 8);
    if (!guide.hidden) expect(guide.style.transform).toMatch(/^translate\(350px,/);
  }
  expect(stageCommits).not.toHaveBeenCalled();
  expect(played.mock.calls).toEqual([["snap"]]);
});

it("turns snapping off and on with the modifier while the pointer stays still", () => {
  const { stage, app, grip, move } = setup();
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, nearRoom);
  fireEvent.keyDown(grip, { key: "Control", ctrlKey: true });
  expect(app.style.transform).toBe("translate(290px, 260px)");
  expect(stage.querySelector("[data-cv-guide]:not([hidden])")).toBeNull();
  fireEvent.keyUp(grip, { key: "Control" });
  expect(app.style.transform).toBe("translate(300px, 260px)");
  fireEvent.keyDown(grip, { key: "Control", ctrlKey: true });
  fireEvent.pointerUp(stage, { ...nearRoom, ctrlKey: true });
  expect(move).toHaveBeenCalledExactlyOnceWith(...stockMoved({ x: 290, y: 260 }));
});

it("uses Command for exact placement on macOS", () => {
  vi.stubGlobal("dohcDesktop", { platform: "darwin" });
  const { stage, app, grip } = setup();
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, { ...nearRoom, ctrlKey: true });
  expect(app.style.transform).toBe("translate(300px, 260px)");
  fireEvent.keyDown(grip, { key: "Meta", metaKey: true });
  expect(app.style.transform).toBe("translate(290px, 260px)");
});

it("never moves a widget to a neighbor on a click or an arrow key", () => {
  // The Room is 380 to the right and level, so a level widget is already in reach of its top edge.
  const { stage, app, grip, move } = setup();
  const nudge = { ...press, clientX: press.clientX + 2, clientY: press.clientY + 3 };
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, nudge);
  expect(app.style.transform).toBe("translate(-76px, 186px)");
  fireEvent.pointerMove(stage, press);
  fireEvent.pointerUp(stage, press);
  expect(move).not.toHaveBeenCalled();
  fireEvent.keyDown(grip, { key: "ArrowDown" });
  expect(move).toHaveBeenCalledExactlyOnceWith(...stockMoved({ y: 188 }, "key"));
});

it("snaps a resized edge without moving the opposite one, and has nothing to drop", () => {
  const { stage, app, move } = setup();
  vi.mocked(playSound).mockClear();
  const to = { ...press, clientX: press.clientX - 65, clientY: press.clientY };
  fireEvent.pointerDown(app.querySelector("[data-cv-edge=e]")!, press);
  fireEvent.pointerMove(stage, to);
  // One gap before the Room is 280, so the widget is 360 wide.
  expect(app.style.width).toBe("360px");
  fireEvent.pointerUp(stage, to);
  expect(move).toHaveBeenCalledExactlyOnceWith(...stockMoved({ width: 360 }, "resize"));
  expect(vi.mocked(playSound).mock.calls).toEqual([["snap"]]);
});

it("lifts a widget only for a real move and settles it from the scale on screen", () => {
  const { stage, app, grip } = setup();
  const motions: { frames: Keyframe[]; cancel: ReturnType<typeof vi.fn> }[] = [];
  app.animate = vi.fn((frames) => {
    const cancel = vi.fn();
    motions.push({ frames: frames as Keyframe[], cancel });
    return { cancel, effect: { getComputedTiming: () => ({ progress: 0.5 }) } } as never;
  });
  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, { ...press, clientX: press.clientX + 3 });
  fireEvent.pointerUp(stage, press);
  fireEvent.pointerDown(app.querySelector("[data-cv-edge=se]")!, press);
  fireEvent.pointerMove(stage, next);
  fireEvent.pointerUp(stage, next);
  expect(motions).toHaveLength(0);

  fireEvent.pointerDown(grip, press);
  fireEvent.pointerMove(stage, next);
  fireEvent.pointerMove(stage, nearRoom);
  expect(motions.map((m) => m.frames)).toEqual([
    [{ transform: "scale(1)" }, { transform: "scale(1.015)" }],
  ]);
  fireEvent.keyDown(grip, { key: "Escape" });
  expect(motions[0]!.cancel).toHaveBeenCalledOnce();
  expect(motions[1]!.frames).toEqual([{ transform: "scale(1.0075)" }, { transform: "scale(1)" }]);

  document.documentElement.dataset.systemReducedMotion = "true";
  try {
    fireEvent.pointerDown(grip, press);
    fireEvent.pointerMove(stage, nearRoom);
    expect(app.style.transform).toBe("translate(300px, 260px)");
    expect(motions).toHaveLength(2);
  } finally {
    delete document.documentElement.dataset.systemReducedMotion;
  }
});

it("follows a neighbor that moves mid-drag, so the release lands where the widget shows", () => {
  const onMove = vi.fn();
  const ui = (x: number) => (
    <CanvasStage
      {...stageDefaults}
      placements={[placements[0]!, { ...placements[1]!, bounds: { ...stock, x } }]}
      activeId="stock"
      onMove={onMove}
    />
  );
  const { rerender } = render(ui(300));
  const stage = screen.getByRole("region", { name: "Canvas" });
  stage.getBoundingClientRect = () => new DOMRect(40, 20, 900, 700);
  const app = screen.getByRole("article", { name: "stock" });
  fireEvent.pointerDown(screen.getByRole("group", { name: "stock" }), press);
  fireEvent.pointerMove(stage, nearRoom);
  expect(app.style.transform).toBe("translate(300px, 260px)");
  rerender(ui(400));
  expect(app.style.transform).toBe("translate(290px, 260px)");
  expect(stage.querySelector("[data-cv-guide]:not([hidden])")).toBeNull();
  fireEvent.pointerUp(stage, nearRoom);
  expect(onMove).toHaveBeenCalledExactlyOnceWith(...stockMoved({ x: 290, y: 260 }));
});

it("saves nothing when a widget snaps back to where it started at a fractional zoom", () => {
  const onMove = vi.fn();
  const at = { x: 0, y: 0, width: 400, height: 300 };
  render(
    <CanvasStage
      {...stageDefaults}
      placements={[
        { ...placements[0]!, bounds: at },
        { ...placements[1]!, bounds: { ...at, x: 420, y: 40 } },
      ]}
      camera={{ x: 0, y: 0, zoom: 0.73 }}
      activeId="stock"
      onMove={onMove}
    />,
  );
  const stage = screen.getByRole("region", { name: "Canvas" });
  stage.getBoundingClientRect = () => new DOMRect(40, 20, 900, 700);
  const grip = screen.getByRole("group", { name: "stock" });
  for (const by of [5, 6, 7, -5, -6, -7]) {
    const to = { ...press, clientX: press.clientX + by };
    fireEvent.pointerDown(grip, press);
    fireEvent.pointerMove(stage, to);
    expect(stage.querySelector<HTMLElement>("[data-cv-guide=x]")!.hidden).toBe(false);
    fireEvent.pointerUp(stage, to);
  }
  expect(onMove).not.toHaveBeenCalled();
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

function dragFiles(
  to: Element,
  type: "dragover" | "drop",
  dataTransfer: { types: string[]; files: File[]; items?: { kind: string; type: string }[] },
) {
  fireEvent(
    to,
    new FakeDragEvent(type, { ...press, bubbles: true, cancelable: true, dataTransfer }),
  );
}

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

it("gives the drawing editor its presses and panels, and keeps the wheel over the drawing", () => {
  vi.useFakeTimers();
  const { stage, camera } = setup(false);
  const { draw, paper, panel } = editorOver(stage);
  const heard = vi.fn();
  paper.addEventListener("wheel", heard);

  fireEvent.pointerDown(paper, { ...press, clientX: 200, clientY: 200 });
  fireEvent.pointerMove(stage, { ...press, clientX: 260, clientY: 260 });
  fireEvent.pointerUp(stage, { ...press, clientX: 260, clientY: 260 });
  fireEvent.wheel(panel, { deltaY: 40 });
  act(() => vi.advanceTimersByTime(400));
  expect(camera.current).toEqual(initial);

  fireEvent.wheel(paper, { deltaX: 40 });
  act(() => vi.advanceTimersByTime(400));
  expect(camera.current.x).toBeLessThan(initial.x);
  expect(heard).not.toHaveBeenCalled();
  draw.remove();
});

it("leaves pictures dropped on the drawing to the editor and takes every other file", () => {
  const { stage, onDropFiles } = setup();
  const { draw, paper } = editorOver(stage);
  const drop = (file: File) => {
    const items = [{ kind: "file", type: file.type }];
    dragFiles(paper, "drop", { types: ["Files"], files: [file], items });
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

it("adds the marks a dropped picture carries instead of opening it over the drawing", () => {
  const { stage } = setup();
  const { draw, paper } = editorOver(stage);
  const heard: boolean[] = [];
  paper.addEventListener("drop", (event) => heard.push(event.shiftKey));
  const picture = new File(["bytes"], "stall.png", { type: "image/png" });
  const dataTransfer = {
    types: ["Files"],
    files: [picture],
    items: [{ kind: "file", type: picture.type }],
  };
  dragFiles(paper, "drop", dataTransfer);
  expect(heard).toEqual([true]);
  draw.remove();
});

it("moves the ink layer with the plane on drag, wheel and restore", () => {
  vi.useFakeTimers();
  const { stage, ref } = setup(false);
  // Stand in for the ink layer CanvasInk renders as the stage's last child.
  const surface = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  surface.classList.add("cv-ink-surface");
  const world = document.createElementNS("http://www.w3.org/2000/svg", "g");
  world.classList.add("cv-ink-world");
  surface.append(world);
  stage.append(surface);
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;

  fireEvent.pointerDown(stage, { ...press, clientX: 200, clientY: 200 });
  fireEvent.pointerMove(stage, { ...press, clientX: 230, clientY: 180 });
  expect(world.style.transform).toBe(plane.style.transform);
  expect(plane.style.transform).toBe(
    `translate(${initial.x + 30}px, ${initial.y - 20}px) scale(${initial.zoom})`,
  );
  fireEvent.pointerUp(stage, { ...press, clientX: 230, clientY: 180 });

  fireEvent.wheel(stage, { deltaX: 40 });
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(world.style.transform).toBe(plane.style.transform);
  act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 2 }));
  expect(world.style.transform).toBe(plane.style.transform);
  expect(plane.style.transform).toContain("scale(2)");
  surface.remove();
});

it("resizes handles in quarter steps between 1x and 2.5x as the zoom changes", () => {
  const { stage, ref } = setup();
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  const handle = () => plane.getAttribute("data-cv-handle");
  const zoomTo = (zoom: number) =>
    act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom }));
  zoomTo(0.6);
  expect(handle()).toBe("1.75");
  const setAttribute = vi.spyOn(plane, "setAttribute");
  const setProperty = vi.spyOn(plane.style, "setProperty");
  zoomTo(0.61);
  expect(handle()).toBe("1.75");
  expect(setAttribute).not.toHaveBeenCalledWith("data-cv-handle", expect.anything());
  for (const [zoom, size] of [
    [0.45, "2.25"],
    [0.1, "2.5"],
    [0.8, "1.25"],
    [4, "1"],
  ] as const) {
    zoomTo(zoom);
    expect(handle()).toBe(size);
  }
  // Zoom never writes an inherited custom property that would restyle card contents.
  expect(plane.style.getPropertyValue("--cv-handle")).toBe("");
  expect(setProperty).not.toHaveBeenCalledWith("--cv-handle", expect.anything());
});

it("applies each handle step only to edges and selected cards", async () => {
  const css = (await import("./stage.css?raw")).default;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const rules = Array.from(sheet.cssRules).filter(
    (rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && rule.style.getPropertyValue("--cv-handle") !== "",
  );
  const handles = (element: Element) =>
    rules
      .filter((rule) => element.matches(rule.selectorText))
      .map((rule) => rule.style.getPropertyValue("--cv-handle"));
  const { stage, app } = setup();
  const plane = stage.querySelector(".cv-plane")!;
  const active = screen.getByRole("article", { name: "room" });
  const edges = stage.querySelectorAll("[data-cv-edge]");
  expect(edges).toHaveLength(16);
  app.setAttribute("data-cv-selected", "");
  for (const step of ["1.25", "1.5", "1.75", "2", "2.25", "2.5"]) {
    plane.setAttribute("data-cv-handle", step);
    expect(handles(plane)).toEqual([]);
    expect(handles(active)).toEqual([]);
    expect(handles(app)).toEqual([step]);
    for (const edge of edges) expect(handles(edge)).toEqual([step]);
  }
});

it("offers no way to rearrange a stage without move, remove and drop handlers", () => {
  const onExpand = vi.fn();
  render(<CanvasStage {...stageDefaults} placements={placements} onExpand={onExpand} />);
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
  dragFiles(stage, "dragover", { types: ["Files"], files: [] });
  expect(stage.querySelector(".cv-drop")).toBeNull();
  // Nothing here can change, so the widget has no menu.
  expect(within(app).queryByRole("button", { name: "Widget settings" })).toBeNull();
});

it("offers Reset size only on a resized widget and keeps the grip's full instructions for assistive tech", () => {
  const { width, height } = widgetSize({ kind: "app" });
  const onMove = vi.fn();
  const stage = (bounds: Placement["bounds"]) => (
    <CanvasStage
      {...stageDefaults}
      placements={[{ ...placements[0]!, bounds }]}
      onMove={onMove}
      onRemove={vi.fn()}
    />
  );
  const { rerender } = render(stage({ x: 10, y: 20, width, height }));
  const settings = screen.getByRole("button", { name: "Widget settings" });
  fireEvent.click(settings);
  expect(screen.getAllByRole("menuitem", { hidden: true }).map((row) => row.textContent)).toEqual([
    "Remove from canvas",
  ]);
  fireEvent.click(settings);
  rerender(stage({ x: 10, y: 20, width: width + 80, height }));
  fireEvent.click(settings);
  fireEvent.click(screen.getByRole("menuitem", { name: "Reset size", hidden: true }));
  expect(onMove).toHaveBeenCalledWith(
    ...stockMoved({ x: 10, y: 20, width, height }, "resize", {
      x: 10,
      y: 20,
      width: width + 80,
      height,
    }),
  );
  const grip = screen.getByRole("group", { name: "stock" });
  expect(grip.title).toBe("Double-click to expand");
  expect(grip.getAttribute("aria-description")).toContain("Alt plus arrow keys to resize");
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

it("reuses cached stage dimensions across wheel events and refreshes after window resize", () => {
  const { stage } = setup();
  const rectSpy = vi.fn(() => new DOMRect(40, 20, 900, 700));
  stage.getBoundingClientRect = rectSpy;
  for (let i = 0; i < 20; i += 1) {
    fireEvent.wheel(stage, { ctrlKey: true, deltaY: -10, clientX: 200 + i, clientY: 200 });
  }
  expect(rectSpy).toHaveBeenCalledTimes(1);

  window.dispatchEvent(new Event("resize"));
  fireEvent.wheel(stage, { ctrlKey: true, deltaY: -10, clientX: 220, clientY: 200 });
  expect(rectSpy).toHaveBeenCalledTimes(2);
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
  const fire = (
    type: "pointerDown" | "pointerMove" | "pointerUp",
    x: number,
    y = 300,
    more: object = {},
  ) => {
    const event = createEvent[type](s.stage, { ...press, ...more, clientX: x, clientY: y });
    Object.defineProperty(event, "timeStamp", { value: performance.now() + 1 });
    fireEvent(s.stage, event);
  };
  // Drag right at 1 px/ms, then let go after `pause` ms.
  const flick = (pause = 0) => {
    fire("pointerDown", 200);
    for (let i = 1; i <= 6; i++) {
      vi.advanceTimersByTime(10);
      fire("pointerMove", 200 + i * 10);
    }
    vi.advanceTimersByTime(pause);
    fire("pointerUp", 260);
  };
  const saved = () => s.onCamera.mock.lastCall![0];
  return { ...s, plane, camera, frame, fire, flick, saved };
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

const many = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ ...placements[0]!, id: `${i}`, z: 0 }));

it("counts as too far out to read only on a canvas of more than 100 widgets", () => {
  const Note = () => (useContext(CanvasReadable) ? "opens" : "waits");
  const at = (count: number) => (
    <CanvasStage
      {...stageDefaults}
      placements={many(count)}
      camera={{ x: 0, y: 0, zoom: 0.1 }}
      renderBody={(p) => p.id === "0" && <Note />}
    />
  );
  const view = render(at(100));
  expect(screen.getByText("opens")).toBeTruthy();
  view.rerender(at(101));
  expect(screen.getByText("waits")).toBeTruthy();
  view.rerender(at(100));
  expect(screen.getByText("opens")).toBeTruthy();
});

it("opens the very tall note a peek ends on, and nothing on the way out or back", () => {
  vi.useFakeTimers();
  let looks = 0;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {
        looks += 1;
      }
      disconnect() {}
    },
  );
  const readable: boolean[] = [];
  function Note() {
    const card = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const near = useContext(CanvasReadable);
    if (readable.at(-1) !== near) readable.push(near);
    useOpenNear(card, true, near, () => setOpen(true));
    return open ? <p>Its text</p> : <div ref={card} data-cv-waiting="" />;
  }
  const tall = { ...placements[0]!, bounds: { ...stock, height: 20_000 } };
  const onFocus = vi.fn();
  const camera = { x: 0, y: 0, zoom: 1 };
  render(
    <CanvasStage
      {...stageDefaults}
      placements={[tall, ...many(100)]}
      camera={camera}
      onFocus={onFocus}
      renderBody={(p) => p.id === "stock" && <Note />}
    />,
  );
  const stage = screen.getByRole("region", { name: "Canvas" });
  stage.getBoundingClientRect = () => new DOMRect(0, 0, 900, 700);
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  // Whether notes could open at the zooms in between that are close enough to read.
  let between: (boolean | undefined)[] = [];
  const frames = () => {
    between = [];
    for (let i = 0; i < 60; i++) {
      act(() => void vi.advanceTimersToNextFrame());
      const zoom = Number(/scale\((.*)\)/.exec(plane.style.transform)![1]);
      if (zoom > 0.25 && zoom < 1) between.push(readable.at(-1));
    }
  };
  const peek = () => {
    fireEvent.keyDown(stage, { key: "z", code: "KeyZ" });
    act(() => void vi.advanceTimersByTime(180));
    frames();
  };
  const release = () => fireEvent.keyUp(stage, { key: "z", code: "KeyZ" });
  stage.focus();
  looks = 0;

  // Let go over nothing: only the view it comes back to is looked at.
  peek();
  expect(new Set(between)).toEqual(new Set([false]));
  release();
  frames();
  expect(new Set(between)).toEqual(new Set([false]));
  expect(readable).toEqual([true, false, true]);
  expect(looks).toBe(1);
  expect(screen.queryByText("Its text")).toBeNull();

  peek();
  fireEvent.pointerMove(stage, { clientX: 100, clientY: 100 });
  fireEvent.pointerMove(stage, { clientX: 450, clientY: 350 });
  expect(stage.querySelector(".cv-peek-label")?.textContent).toBe("stock");
  release();
  expect(stage.querySelector(".cv-peek-label")?.textContent).toBe("");
  expect(screen.getByText("Its text")).toBeTruthy();
  frames();
  expect(readable.at(-1)).toBe(false);
  expect(onFocus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(stage);
});

it("counts repeated zooms from the goal, not from the middle of the glide", () => {
  const { ref, frame, camera, saved, stage } = moving();
  act(() => ref.current!.zoomBy(1.2));
  frame(2);
  fireEvent.keyDown(stage, { key: "+" });
  frame(2);
  act(() => ref.current!.zoomBy(1.2));
  expect(saved().zoom).toBeCloseTo(initial.zoom * 1.2 ** 3);
  act(() => ref.current!.fit());
  const fitted = fitCamera(stage.getBoundingClientRect(), placements);
  expect(saved()).toEqual(fitted);
  frame(13);
  expect(camera()).toEqual(fitted);
});

it("keeps gliding when a render passes the saved camera back, and jumps to any other", () => {
  function Host({ camera }: { camera: typeof initial }) {
    return (
      <CanvasStage
        {...stageDefaults}
        ref={ref}
        placements={placements}
        camera={camera}
        onCamera={onCamera}
      />
    );
  }
  vi.useFakeTimers();
  const ref = createRef<CanvasStageHandle>();
  const onCamera = vi.fn();
  const { rerender } = render(<Host camera={initial} />);
  const stage = screen.getByRole("region", { name: "Canvas" });
  stage.getBoundingClientRect = () => new DOMRect(40, 20, 900, 700);
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  const frame = () => act(() => void vi.advanceTimersToNextFrame());
  act(() => ref.current!.zoomBy(2));
  frame();
  const partway = plane.style.transform;
  rerender(<Host camera={onCamera.mock.lastCall![0]} />);
  expect(plane.style.transform).toBe(partway);
  frame();
  expect(plane.style.transform).not.toBe(partway);
  expect(plane.style.transform).not.toContain("scale(1)");
  rerender(<Host camera={{ x: 5, y: 6, zoom: 2 }} />);
  expect(plane.style.transform).toBe("translate(5px, 6px) scale(2)");
  for (let i = 0; i < 12; i++) frame();
  expect(plane.style.transform).toBe("translate(5px, 6px) scale(2)");
});

it("lets a wheel, a drag and an arrow key take over from what is on screen", () => {
  const { ref, frame, camera, saved, stage, fire } = moving();
  const partway = () => {
    act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 1 }));
    act(() => ref.current!.zoomBy(2));
    frame(2);
    const at = camera();
    expect(at.zoom).toBeGreaterThan(1);
    expect(at.zoom).toBeLessThan(2);
    return at;
  };
  let at = partway();
  fireEvent.wheel(stage, { deltaX: 5, deltaY: -20 });
  frame();
  expect(camera()).toEqual({ ...at, x: at.x - 5, y: at.y + 20 });
  expect(saved()).toEqual(camera());
  at = partway();
  fireEvent.keyDown(stage, { key: "ArrowRight" });
  frame();
  expect(camera()).toEqual({ ...at, x: at.x - 48 });
  at = partway();
  fire("pointerDown", 200);
  expect(saved()).toEqual(at);
  fire("pointerMove", 230);
  frame();
  expect(camera()).toEqual({ ...at, x: at.x + 30 });
  // Ink that loads now would fit the canvas.
  act(() => ref.current!.restore(null));
  expect(camera()).toEqual({ ...at, x: at.x + 30 });
  fire("pointerUp", 230);
});

it("finishes a glide while a widget scrolls or takes typing", () => {
  const { ref, frame, camera, saved, input } = moving();
  act(() => ref.current!.reveal({ x: 6000, y: 0, width: 200, height: 100 }, "nearest"));
  const goal = saved();
  frame(2);
  expect(fireEvent.wheel(input, { deltaY: 30 })).toBe(true);
  fireEvent.keyDown(input, { key: "a" });
  frame(12);
  expect(camera()).toEqual(goal);
  expect(saved()).toEqual(goal);
});

it("restores at once, unless asked to glide back", () => {
  const { ref, frame, camera, saved } = moving();
  const position = { center: { x: 40, y: 10 }, zoom: 2 };
  act(() => ref.current!.restore(position));
  expect(camera().zoom).toBe(2);
  expect(camera()).toEqual(saved());
  act(() => ref.current!.restore({ ...position, zoom: 1 }, "glide"));
  expect(camera().zoom).toBe(2);
  frame();
  expect(camera().zoom).toBeLessThan(2);
  frame(12);
  expect(camera().zoom).toBe(1);
  expect(ref.current!.center()).toEqual(position.center);
});

it("coasts after a pan let go while moving, saving where it will stop", () => {
  const { flick, frame, camera, saved } = moving();
  flick();
  const goal = saved();
  expect(goal.x).toBeGreaterThan(initial.x + 60);
  expect(goal).toMatchObject({ y: initial.y, zoom: initial.zoom });
  frame();
  expect(camera().x).toBeGreaterThan(initial.x + 60);
  expect(camera().x).toBeLessThan(goal.x);
  frame(90);
  expect(camera()).toEqual(goal);
});

it("stays where a pan was held still before release", () => {
  const { flick, frame, camera, saved } = moving();
  flick(80);
  frame(20);
  expect(camera()).toEqual({ ...initial, x: initial.x + 60 });
  expect(saved()).toEqual(camera());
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

it("makes no note from a double-click whose first press caught a flick", () => {
  const { flick, frame, fire, stage, onNewNote } = moving();
  const doubleClick = () => {
    for (let i = 0; i < 2; i++) {
      fire("pointerDown", 400);
      fire("pointerUp", 400);
    }
    fireEvent.doubleClick(stage, { ...press, clientX: 400, clientY: 300 });
  };
  flick();
  frame(3);
  doubleClick();
  expect(onNewNote).not.toHaveBeenCalled();
  doubleClick();
  expect(onNewNote).toHaveBeenCalledOnce();
});

it("makes a note from a double-click that slips a little", () => {
  const { frame, fire, saved, stage, onNewNote } = moving();
  for (let i = 0; i < 2; i++) {
    fire("pointerDown", 400);
    for (const x of [401, 404]) {
      vi.advanceTimersByTime(16);
      fire("pointerMove", x);
    }
    vi.advanceTimersByTime(8);
    fire("pointerUp", 404);
    frame(3);
  }
  fireEvent.doubleClick(stage, { ...press, clientX: 404, clientY: 300 });
  expect(saved().x).toBe(initial.x + 8);
  expect(onNewNote).toHaveBeenCalledOnce();
});

it("stops only a flick for a scroll or a key inside a guest", () => {
  let emit!: (event: AppViewEvent) => void;
  vi.stubGlobal("dohcDesktop", {
    onAppViewEvent: (fn: typeof emit) => {
      emit = fn;
    },
  });
  const { ref, flick, frame, camera, saved, onCamera } = moving();
  const event = {
    kind: "canvas-input",
    phase: "stop",
    placementId: "stock",
    viewId: "guest",
    x: 130,
    y: 200,
    delta: 0,
  } as const;
  act(() => emit(event));
  expect(onCamera).not.toHaveBeenCalled();
  act(() => ref.current!.zoomBy(2));
  const goal = saved();
  frame(2);
  act(() => emit(event));
  frame(12);
  expect(camera()).toEqual(goal);
  flick();
  frame(3);
  const at = camera();
  // A late scroll from a page on the canvas just left.
  act(() => emit({ ...event, viewId: "elsewhere" }));
  expect(saved()).not.toEqual(at);
  act(() => emit(event));
  frame(12);
  expect(camera()).toEqual(at);
  expect(saved()).toEqual(at);
});

it("lands on the goal when the canvas hides or a widget expands mid-glide", () => {
  vi.useFakeTimers();
  const ref = createRef<CanvasStageHandle>();
  const label = { current: document.createElement("button") };
  const onCamera = vi.fn();
  const ui = (more: object) => (
    <CanvasStage
      {...stageDefaults}
      ref={ref}
      placements={placements}
      zoomLabel={label}
      onCamera={onCamera}
      {...more}
    />
  );
  const { rerender } = render(ui({}));
  const stage = screen.getByRole("region", { name: "Canvas" });
  stage.getBoundingClientRect = () => new DOMRect(40, 20, 900, 700);
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  const frames = () => act(() => void vi.advanceTimersByTime(300));
  act(() => ref.current!.zoomBy(2));
  act(() => void vi.advanceTimersToNextFrame());
  rerender(ui({ visible: false, zoomLabel: undefined }));
  expect(plane.style.transform).toContain("scale(1)");
  // The canvas now on screen owns the shared zoom label.
  label.current.textContent = "42%";
  frames();
  expect(label.current.textContent).toBe("42%");
  rerender(ui({}));
  act(() => ref.current!.zoomBy(2));
  act(() => void vi.advanceTimersToNextFrame());
  rerender(ui({ expandedId: "stock" }));
  expect(plane.style.transform).toBe("none");
  frames();
  expect(plane.style.transform).toBe("none");
  rerender(ui({}));
  expect(plane.style.transform).toContain("scale(2)");
  expect(onCamera).toHaveBeenCalledTimes(2);
});

it("goes straight to the goal and never coasts with reduced motion", () => {
  document.documentElement.dataset.systemReducedMotion = "true";
  try {
    const { ref, flick, frame, camera, saved } = moving();
    act(() => ref.current!.zoomBy(2));
    frame();
    expect(camera().zoom).toBe(1);
    const { x } = camera();
    flick();
    frame();
    expect(camera().x).toBe(x + 60);
    expect(saved()).toEqual(camera());
  } finally {
    delete document.documentElement.dataset.systemReducedMotion;
  }
});

it("returns keyboard focus after a change visit without panning to an offscreen header", () => {
  const { ref, grip, frame, camera, saved } = moving();
  grip.getBoundingClientRect = () => new DOMRect(100, -300, 200, 30);
  act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 1 }, "glide"));
  const destination = saved();
  act(() => ref.current!.focusStage());
  expect(saved()).toEqual(destination);
  frame(12);
  expect(camera()).toEqual(destination);
  expect(document.activeElement).toBe(screen.getByRole("region", { name: "Canvas" }));
});

it("pans a focused grip into view from the glide's goal, without a jump", () => {
  const { ref, grip, frame, camera, plane, saved } = moving();
  act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 1 }));
  // A grip 100 world units from the left edge of the stage, wherever the camera is.
  grip.getBoundingClientRect = () => {
    const [x] = plane.style.transform.match(/-?[\d.]+/g)!.map(Number);
    return new DOMRect(40 + x! - 600, 300, 200, 30);
  };
  act(() => ref.current!.centerOn({ x: 200, y: 0, width: 100, height: 100 }));
  frame(2);
  const before = camera().x;
  const goal = saved().x;
  act(() => grip.focus());
  expect(saved().x).toBeCloseTo(goal + (16 - (goal - 600)));
  frame();
  expect(Math.abs(camera().x - before)).toBeLessThan(Math.abs(saved().x - before));
  frame(12);
  expect(camera()).toEqual(saved());
});

it("offers a move only on the widgets that can move, and shakes the title bar of one that cannot", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1000, 800),
  );
  const shaken = recordShakes();
  const move = vi.fn();
  render(
    <CanvasStage
      {...stageDefaults}
      placements={placements}
      onMove={move}
      canMove={(id) => id === "stock"}
    />,
  );
  const card = (id: string) => screen.getByRole("article", { name: id });
  const grip = (id: string) => within(card(id)).getByRole("group", { name: id });
  expect(card("stock").querySelectorAll("[data-cv-edge]")).not.toHaveLength(0);
  expect(card("room").querySelectorAll("[data-cv-edge]")).toHaveLength(0);
  expect(grip("room").title).not.toContain("move");
  const head = card("room").querySelector(".cv-head");
  const drag = (id: string) => {
    fireEvent.pointerDown(grip(id), { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.pointerMove(grip(id), { buttons: 1, clientX: 90, clientY: 0, pointerId: 1 });
  };
  fireEvent.keyDown(grip("room"), { key: "ArrowRight" });
  expect(shaken).toEqual([head]);
  // Nothing here can be removed.
  const kept = recordShakes();
  fireEvent.keyDown(grip("room"), { key: "Delete" });
  expect(kept).toEqual([head]);
  const dragged = recordShakes();
  drag("room");
  fireEvent.pointerUp(grip("room"), { button: 0, clientX: 90, clientY: 0, pointerId: 1 });
  expect(dragged).toEqual([head]);
  expect(move).not.toHaveBeenCalled();
  const allowed = recordShakes();
  drag("stock");
  fireEvent.keyDown(grip("stock"), { key: "Escape" });
  fireEvent.pointerUp(grip("stock"), { button: 0, clientX: 90, clientY: 0, pointerId: 1 });
  expect(move).not.toHaveBeenCalled();
  fireEvent.keyDown(grip("stock"), { key: "ArrowRight" });
  expect(allowed).toEqual([]);
  vi.restoreAllMocks();
  expect(move).toHaveBeenCalledExactlyOnceWith(...stockMoved({ x: stock.x + 8 }, "key"));
});
