import { ArrowLeftRight, ChevronsLeftRight, Minus, Plus, X } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { bridge } from "../bridge";
import { assetUrl } from "../editor/imageSrc";
import { dialogPanel, Overlay, PortalOverlays } from "../Overlay";
import { basenameOf } from "../path";
import { GhostButton, IconButton, SecondaryButton } from "../ui/controls";
import { useFocusSurface } from "../ui/focusReturn";
import { isComposingKey } from "../ui/keys";
import { MiddleCutName } from "../ui/MiddleCutName";
import { SegmentedControl } from "../ui/SegmentedControl";
import { useShownWorkspaceId } from "../workspace/workspaceSession";
import { imagePair } from "./canvasImageCompareModel";
import { CopyComparison } from "./CopyComparison";
import {
  clamp,
  fit,
  imageBounds,
  matchingPoint,
  maxZoom,
  panBy,
  zoomAt,
  type Size,
} from "./imageCompareGeometry";
import type { Bounds, Camera, CanvasContext, Placement, Point } from "./types";
import "./canvasImageCompare.css";

type Pair = NonNullable<ReturnType<typeof imagePair>>;
type Letter = "A" | "B";
const views = [
  { value: "split", label: "Split" },
  { value: "beside", label: "Side by side" },
  { value: "difference", label: "Difference" },
] as const;
type View = (typeof views)[number]["value"];

export function CanvasImageCompare({
  ctx,
  selected,
  close,
}: {
  ctx: CanvasContext;
  selected: readonly Placement[];
  close: () => void;
}) {
  const pair = imagePair(selected);
  const shown = useShownWorkspaceId();
  if (!pair || shown !== ctx.workspaceId) return null;
  return (
    <PortalOverlays.Provider value>
      <Compare
        key={JSON.stringify([shown, ctx.folder, ctx.versionEpoch, ctx.openVersion?.id, pair])}
        ctx={ctx}
        selected={selected}
        pair={pair}
        close={close}
      />
    </PortalOverlays.Provider>
  );
}

type Request = { src: string; size?: Size; failed?: boolean };

function usePicture(workspaceId: string, file: Pair[number], letter: Letter) {
  const { path, expectedObjectId } = file;
  const url = assetUrl(workspaceId, path, expectedObjectId);
  const request = (): Request => ({
    src: url + (expectedObjectId === undefined ? "?" : "&") + "read=" + crypto.randomUUID(),
  });
  const [current, setCurrent] = useState(request);
  const retry = () => setCurrent(request());
  // A named save can change either picture without advancing the canvas revision.
  useLayoutEffect(
    () =>
      bridge().onWorkspaceActivity((event) => {
        if (event.workspaceId && event.workspaceId !== workspaceId) return;
        if (!event.paths || event.paths.includes(path)) retry();
      }),
    [workspaceId, url],
  );

  function finish(size?: Size) {
    // The browser can finish decoding a previous request after a retry.
    setCurrent((latest) =>
      latest.src === current.src ? { src: latest.src, size, failed: !size } : latest,
    );
  }
  return { ...current, letter, file, path, name: basenameOf(path), retry, finish };
}

type Drag = {
  id: number;
  start: Point;
  frame: Bounds;
  view: Camera;
  dividerOffset?: number;
  panned?: boolean;
};

function Compare({
  ctx,
  selected,
  pair,
  close,
}: {
  ctx: CanvasContext;
  selected: readonly Placement[];
  pair: Pair;
  close: () => void;
}) {
  const { workspaceId } = ctx;
  const a = usePicture(workspaceId, pair[0], "A");
  const b = usePicture(workspaceId, pair[1], "B");
  const [flipped, setFlipped] = useState(false);
  const [mode, setMode] = useState<View>("split");
  const [solo, setSolo] = useState<Letter | null>(null);
  const [cut, setCut] = useState(50);
  const [view, setView] = useState(fit);
  const [size, setSize] = useState<Size>({ width: 1, height: 1 });
  const panel = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const help = useId();
  const pictures = flipped ? [b, a] : [a, b];
  const ready = !!a.size && !!b.size;
  const canCopy =
    ctx.directOpen &&
    !ctx.openVersion &&
    ctx.channel.fileLinks?.kind === "any" &&
    !ctx.channel.roomShared;
  const beside = !solo && mode === "beside";
  const split = !solo && mode === "split";
  const handleX = (size.width * cut) / 100;
  const pane = { width: beside ? size.width / 2 : size.width, height: size.height };
  const frames = pictures.map((p) => imageBounds(p.size ?? pane, pane, view));

  // A changed file can remove the focused divider or temporarily disable a control.
  useFocusSurface(panel, () => stage.current);

  useLayoutEffect(() => {
    const element = stage.current!;
    function measure() {
      const { width, height } = element.getBoundingClientRect();
      if (width && height) setSize({ width, height });
    }
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  function point(event: { clientX: number; clientY: number }) {
    const rect = stage.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function locate(at: Point) {
    const right = solo ? solo === pictures[1].letter : at.x >= (split ? handleX : pane.width);
    const index = right ? 1 : 0;
    const local = { x: at.x - (beside && right ? pane.width : 0), y: at.y };
    return { index, local, frame: frames[index] };
  }

  // A non-passive listener keeps wheel and trackpad zoom inside the comparison.
  const wheel = useEffectEvent((event: WheelEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!ready || drag.current || !event.deltaY) return;
    const { local, index } = locate(point(event));
    const delta =
      event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pane.height : 1);
    const factor = Math.exp(-clamp(delta * (event.ctrlKey ? 0.01 : 0.003), -0.7, 0.7));
    setView((before) =>
      zoomAt(before, factor, pane, imageBounds(pictures[index].size!, pane, before), local),
    );
  });
  useEffect(() => {
    const element = stage.current!;
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  function hideMarker() {
    if (marker.current) marker.current.hidden = true;
  }
  useLayoutEffect(hideMarker, [view, size, flipped, ready]);

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (!ready || event.button !== 0 || !event.isPrimary || drag.current) return;
    event.preventDefault();
    hideMarker();
    const start = point(event);
    const { frame, local } = locate(start);
    const handle = slider.current?.contains(event.target as Node);
    const sweep = split && (handle || view.zoom === 1);
    (sweep ? slider.current : stage.current)?.focus({ preventScroll: true });
    if (!sweep && view.zoom === 1) {
      setView(zoomAt(view, 2, pane, frame, local));
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, start, view, frame };
    if (sweep) {
      const offset = handle ? start.x - handleX : 0;
      drag.current.dividerOffset = offset;
      if (!handle) setCut(clamp((start.x / size.width) * 100, 0, 100));
    }
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!ready || !event.isPrimary || (!active && !marker.current)) return;
    const at = point(event);
    if (active) {
      if (active.id !== event.pointerId) return;
      if (active.dividerOffset !== undefined) {
        setCut(clamp(((at.x - active.dividerOffset) / size.width) * 100, 0, 100));
      } else {
        const delta = { x: at.x - active.start.x, y: at.y - active.start.y };
        if (!active.panned && Math.hypot(delta.x, delta.y) < 3) return;
        active.panned = true;
        setView(panBy(active.view, pane, active.frame, delta));
      }
    } else if (marker.current) {
      const { index, local, frame } = locate(at);
      const match = matchingPoint(local, frame, frames[1 - index]);
      if (!match || match.x < 0 || match.x > pane.width || match.y < 0 || match.y > pane.height) {
        hideMarker();
        return;
      }
      marker.current.style.transform = `translate(${match.x + (1 - index) * pane.width}px, ${match.y}px)`;
      marker.current.hidden = false;
    }
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.id !== event.pointerId) return;
    // A single tap can move the divider even when dragging the picture pans it.
    if (split && !active.panned && active.dividerOffset === undefined) {
      setCut(clamp((active.start.x / size.width) * 100, 0, 100));
    }
    drag.current = null;
  }

  function zoom(factor: number) {
    const next = clamp(view.zoom * factor, 1, maxZoom);
    setView(next === 1 ? fit : { ...view, zoom: next });
  }
  function isolate(letter: Letter) {
    if (slider.current && slider.current === document.activeElement) {
      stage.current?.focus({ preventScroll: true });
    }
    setSolo(solo === letter ? null : letter);
  }
  function key(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.defaultPrevented ||
      isComposingKey(event) ||
      !ready ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const k = event.key.toLowerCase();
    if (k === "a" || k === "b") {
      if (!event.repeat) isolate(k === "a" ? "A" : "B");
    } else if (k === "+" || k === "=") zoom(2);
    else if (k === "-") zoom(0.5);
    else if (k === "0") setView(fit);
    else if (split && !event.shiftKey) {
      if (k === "home") setCut(0);
      else if (k === "end") setCut(100);
      else if (k === "pagedown") setCut(Math.max(0, cut - 10));
      else if (k === "pageup") setCut(Math.min(100, cut + 10));
      else if (k === "arrowleft" || k === "arrowdown") setCut(Math.max(0, cut - 1));
      else if (k === "arrowright" || k === "arrowup") setCut(Math.min(100, cut + 1));
      else return;
    } else if (view.zoom > 1 && k.startsWith("arrow")) {
      const frame = frames[solo === pictures[1].letter ? 1 : 0];
      setView(
        panBy(view, pane, frame, {
          x: k === "arrowleft" ? 48 : k === "arrowright" ? -48 : 0,
          y: k === "arrowup" ? 48 : k === "arrowdown" ? -48 : 0,
        }),
      );
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function label(p: typeof a) {
    const name = a.name === b.name ? p.path : p.name;
    return (
      <button
        type="button"
        className="ic-name"
        disabled={!ready}
        aria-pressed={solo === p.letter}
        aria-label={`Show ${p.letter} alone, ${p.path}${p.size ? `, ${p.size.width} × ${p.size.height}` : ""}`}
        aria-keyshortcuts={p.letter}
        title={`${p.path} · ${solo === p.letter ? "Return to comparison" : "Show alone"} (${p.letter})`}
        onClick={() => isolate(p.letter)}
      >
        <kbd>{p.letter}</kbd>
        <span className="min-w-0">
          <MiddleCutName name={name} />
          {p.size && (
            <small>
              {p.size.width} × {p.size.height}
            </small>
          )}
        </span>
      </button>
    );
  }
  const percent = Math.round(cut);
  const nudge = clamp(handleX, 22, size.width - 22) - handleX;
  const failed = pictures.filter((p) => p.failed);
  return (
    <Overlay
      onClose={close}
      panelRef={panel}
      panelProps={{
        ...dialogPanel("Compare images"),
        "aria-describedby": help,
        className: "dohc-elevated ic-compare rounded-xl border border-line bg-bg text-ink",
        onKeyDown: key,
      }}
    >
      <header>
        {label(pictures[0])}
        <IconButton
          className="size-8"
          aria-label="Swap sides"
          title="Swap sides"
          disabled={!ready}
          onClick={() => {
            setSolo(null);
            setFlipped(!flipped);
          }}
        >
          <ArrowLeftRight size={16} aria-hidden />
        </IconButton>
        {label(pictures[1])}
        <IconButton className="size-8" aria-label="Close" title="Close (Esc)" onClick={close}>
          <X size={17} aria-hidden />
        </IconButton>
      </header>
      <span className="sr-only" aria-live="polite">
        {solo
          ? `Showing only ${solo}`
          : mode === "difference"
            ? "Showing differences"
            : `${pictures[0].letter} on the left, ${pictures[1].letter} on the right`}
      </span>
      <div
        className="ic-stage focus-visible:-outline-offset-2"
        ref={stage}
        role="region"
        tabIndex={0}
        aria-label="Image previews"
        aria-describedby={help}
        data-view={solo ? "solo" : mode}
        data-zoomed={view.zoom > 1 || undefined}
        onPointerDown={begin}
        onPointerMove={move}
        onPointerUp={end}
        onPointerLeave={hideMarker}
        onLostPointerCapture={(event) => {
          if (drag.current?.id === event.pointerId) drag.current = null;
        }}
      >
        {pictures.map((p, index) => {
          const { width, height, x, y } = frames[index];
          const clipPath = split && index === 0 ? `inset(0 ${100 - cut}% 0 0)` : undefined;
          return (
            <div
              key={p.letter}
              className="ic-layer"
              style={{
                clipPath,
                visibility: ready && (!solo || solo === p.letter) ? "visible" : "hidden",
              }}
            >
              <img
                key={p.src}
                alt={p.path}
                draggable={false}
                decoding="async"
                src={p.src}
                style={{ width, height, transform: `translate(${x}px, ${y}px)` }}
                onLoad={({ currentTarget: img }) =>
                  p.finish(
                    img.naturalWidth && img.naturalHeight
                      ? { width: img.naturalWidth, height: img.naturalHeight }
                      : undefined,
                  )
                }
                onError={() => p.finish()}
              />
            </div>
          );
        })}
        {!ready ? (
          <div className="ic-message">
            {failed.length ? (
              <>
                <p role="alert">Couldn’t load {failed.map((p) => p.path).join(" and ")}.</p>
                <SecondaryButton
                  onClick={() => {
                    stage.current?.focus();
                    failed.forEach((p) => p.retry());
                  }}
                >
                  Try again
                </SecondaryButton>
              </>
            ) : (
              <p role="status">Opening images…</p>
            )}
          </div>
        ) : split ? (
          <div
            ref={slider}
            className="ic-divider"
            role="slider"
            tabIndex={0}
            aria-label="Image split"
            aria-describedby={help}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${percent}% ${pictures[0].letter}, ${100 - percent}% ${pictures[1].letter}`}
            style={{ left: cut + "%" }}
          >
            <span style={{ left: nudge }}>
              <ChevronsLeftRight size={20} aria-hidden />
            </span>
          </div>
        ) : beside ? (
          <div ref={marker} className="ic-match" aria-hidden hidden />
        ) : null}
      </div>
      <footer>
        <SegmentedControl
          label="Comparison view"
          options={views}
          value={mode}
          disabled={!ready}
          onChange={(value) => {
            setSolo(null);
            setMode(value);
          }}
        />
        <p id={help}>
          {solo
            ? `Press ${solo} again to return`
            : split
              ? view.zoom > 1
                ? "Drag the line to compare · Drag either image to pan"
                : "Drag to compare · Scroll to zoom · A or B to see one"
              : beside
                ? view.zoom > 1
                  ? "Drag to pan both · Press 0 to fit"
                  : "Point to match details · Scroll to zoom"
                : "Matching colors appear black at this zoom"}
          <span className="sr-only">
            Use A or B to toggle a single image. Plus and minus zoom both. Zero fits both. Arrows
            move the split. Shift and arrows pan when zoomed.
          </span>
        </p>
        <div role="group" aria-label="Image zoom" className="flex items-center">
          <IconButton
            className="size-8"
            aria-label="Zoom out"
            title="Zoom out (−)"
            aria-disabled={!ready || view.zoom === 1}
            onClick={() => ready && zoom(0.5)}
          >
            <Minus size={15} aria-hidden />
          </IconButton>
          <GhostButton
            className="justify-center tabular-nums"
            size="toolbar"
            aria-label="Fit both images"
            title="Fit both images (0)"
            aria-disabled={!ready || view.zoom === 1}
            onClick={() => ready && setView(fit)}
          >
            <span aria-live="polite">
              {view.zoom === 1 ? "Fit" : `${Number(view.zoom.toFixed(2))}×`}
            </span>
          </GhostButton>
          <IconButton
            className="size-8"
            aria-label="Zoom in"
            title="Zoom in (+)"
            aria-disabled={!ready || view.zoom === maxZoom}
            onClick={() => ready && zoom(2)}
          >
            <Plus size={15} aria-hidden />
          </IconButton>
        </div>
        {canCopy && (
          <CopyComparison
            key={JSON.stringify([ctx.channel.id, a.src, b.src, selected.map((p) => p.reference)])}
            ctx={ctx}
            selected={selected}
            stage={stage}
            pictures={pictures}
            view={{ mode, size, frames, cut }}
            solo={!!solo}
          />
        )}
      </footer>
    </Overlay>
  );
}
