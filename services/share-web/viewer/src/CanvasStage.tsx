import type { Card } from "@dohc/workspace-contracts/canvas";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { fitCamera, reveal, zoomAt, type Camera } from "./canvasGeometry";
import { Icon } from "./icons";

// Where each canvas was left in this tab, so switching between canvases returns to the same place.
const cameras = new Map<string, Camera>();
const ZOOM_STEP = 1.25;
// One wheel gesture either pans or zooms. A pause this long ends it.
const GESTURE_GAP_MS = 150;
const TYPING = "input, textarea, select, [contenteditable]";

/**
 * The desktop's canvas, for looking around: drag the paper or swipe to pan, pinch or turn a wheel to zoom.
 * A widget under the pointer keeps its own scrolling. On a narrow screen the same widgets are one list,
 * in the same elements, so nothing open is lost when a window or a phone changes shape.
 */
export function CanvasStage({
  canvasId,
  cards,
  narrow,
  open,
  children,
}: {
  canvasId: string;
  cards: readonly Card[];
  narrow: boolean;
  /** One widget fills the view. */
  open: boolean;
  children: ReactNode;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const [camera, setCamera] = useState<Camera | null>(() => cameras.get(canvasId) ?? null);
  const still = narrow || open;
  const size = () => {
    const node = stage.current!;
    return { width: node.clientWidth, height: node.clientHeight };
  };
  const fit = (shown = cards) => setCamera(fitCamera(size(), shown));
  useLayoutEffect(() => {
    if (!narrow && !camera) fit();
  }, [narrow, camera]);
  useEffect(() => {
    if (camera) cameras.set(canvasId, camera);
  }, [canvasId, camera]);
  const zoom = (factor: number, pivot?: { x: number; y: number }) =>
    setCamera((current) => {
      const { width, height } = size();
      return current && zoomAt(current, pivot ?? { x: width / 2, y: height / 2 }, factor);
    });
  const pan = (x: number, y: number) =>
    setCamera((current) => current && { ...current, x: current.x + x, y: current.y + y });
  const point = (event: { clientX: number; clientY: number }) => {
    const box = stage.current!.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  // React's wheel listener is passive, and a pinch must not zoom the whole page.
  useEffect(() => {
    const node = stage.current;
    if (!node || still) return;
    let zooming = false,
      last = -Infinity;
    const wheel = (event: WheelEvent) => {
      const pinch = event.ctrlKey || event.metaKey;
      if (!pinch && event.target instanceof Element && event.target.closest(".cv-body")) return;
      event.preventDefault();
      if (event.timeStamp - last > GESTURE_GAP_MS) {
        const { wheelDeltaY = 0 } = event as WheelEvent & { wheelDeltaY?: number };
        // A notched mouse wheel zooms, as on the desktop. A trackpad swipe pans.
        zooming =
          !event.shiftKey &&
          event.deltaX === 0 &&
          (event.deltaMode !== 0 || (wheelDeltaY !== 0 && wheelDeltaY % 120 === 0));
      }
      last = event.timeStamp;
      const line = event.deltaMode === 0 ? 1 : 16;
      if (pinch || zooming) {
        const delta = Math.max(-250, Math.min(250, event.deltaY * line));
        zoom(Math.exp(-delta * (pinch && !zooming ? 0.01 : 0.0018)), point(event));
      } else if (event.shiftKey && event.deltaX === 0) pan(-event.deltaY * line, 0);
      else pan(-event.deltaX * line, -event.deltaY * line);
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, [still]);

  useEffect(() => {
    if (still) return;
    const key = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        target?.closest(`${TYPING}, dialog`)
      )
        return;
      if (event.shiftKey && event.code === "Digit1") fit();
      else if (event.shiftKey && event.code === "Digit2") {
        const id = target?.closest<HTMLElement>(".cv-card")?.dataset.id;
        const card = cards.find((item) => item.id === id);
        if (!card) return;
        fit([card]);
      } else if (event.key === "+" || event.key === "=") zoom(ZOOM_STEP);
      else if (event.key === "-") zoom(1 / ZOOM_STEP);
      else if (target?.closest(".cv-body")) return;
      else if (event.key === "ArrowLeft") pan(80, 0);
      else if (event.key === "ArrowRight") pan(-80, 0);
      else if (event.key === "ArrowUp") pan(0, 80);
      else if (event.key === "ArrowDown") pan(0, -80);
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [still, cards]);

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const down = (event: PointerEvent<HTMLDivElement>) => {
    const held =
      event.target instanceof Element && event.target.closest(".cv-body, .cv-zoom, button, a");
    if (still || (event.button !== 1 && (event.button !== 0 || held))) return;
    if (event.button === 1) event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pointers.current.set(event.pointerId, point(event));
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const before = pointers.current.get(event.pointerId);
    if (!before) return;
    const now = point(event);
    const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1];
    pointers.current.set(event.pointerId, now);
    if (!other) return pan(now.x - before.x, now.y - before.y);
    const apart = (a: typeof now) => Math.max(1, Math.hypot(a.x - other.x, a.y - other.y));
    pan((now.x - before.x) / 2, (now.y - before.y) / 2);
    zoom(apart(now) / apart(before), { x: (now.x + other.x) / 2, y: (now.y + other.y) / 2 });
  };
  const up = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
  };
  // Tabbing to a widget outside the view brings it in. A click is already in view, and a text field
  // counts as :focus-visible even then.
  const clicked = useRef(false);
  useEffect(() => {
    const key = () => {
      clicked.current = false;
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  const focus = (event: FocusEvent<HTMLDivElement>) => {
    if (still || !camera || clicked.current || !event.target.matches(":focus-visible")) return;
    const id = event.target.closest<HTMLElement>(".cv-card")?.dataset.id;
    const card = cards.find((item) => item.id === id);
    if (!card) return;
    // The browser may have scrolled to the control already, which onScroll is about to undo.
    const box = event.target.getBoundingClientRect(),
      { scrollLeft, scrollTop } = event.currentTarget,
      { x, y } = point({ clientX: box.left, clientY: box.top });
    const control = {
      x: (x + scrollLeft - camera.x) / camera.zoom,
      y: (y + scrollTop - camera.y) / camera.zoom,
      width: box.width / camera.zoom,
      height: box.height / camera.zoom,
    };
    setCamera((current) => current && reveal(current, size(), card.bounds, control));
  };

  const dots = !still && camera ? Math.max(10, 19 * camera.zoom) : 19;
  return (
    <div
      ref={stage}
      className="cv-stage"
      data-narrow={narrow || undefined}
      data-open={open || undefined}
      style={
        still || !camera
          ? undefined
          : {
              backgroundPosition: `${camera.x}px ${camera.y}px`,
              backgroundSize: `${dots}px ${dots}px`,
            }
      }
      onPointerDownCapture={() => {
        clicked.current = true;
      }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onLostPointerCapture={up}
      onFocus={focus}
      onScroll={(event) => {
        // The camera moves the canvas. A browser that scrolls to a focused control would move it twice.
        if (narrow || event.target !== event.currentTarget) return;
        event.currentTarget.scrollTo(0, 0);
      }}
    >
      <div
        className="cv-world"
        style={
          still
            ? undefined
            : camera
              ? { transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }
              : { visibility: "hidden" }
        }
      >
        {children}
      </div>
      {!still && camera && (
        <div className="cv-zoom cv-glass" role="group" aria-label="Zoom">
          <button type="button" aria-label="Zoom out" onClick={() => zoom(1 / ZOOM_STEP)}>
            <Icon name="minus" size={14} />
          </button>
          <button type="button" title="Fit every widget (Shift+1)" onClick={() => fit()}>
            Fit <span>{Math.round(camera.zoom * 100)}%</span>
          </button>
          <button type="button" aria-label="Zoom in" onClick={() => zoom(ZOOM_STEP)}>
            <Icon name="plus" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
