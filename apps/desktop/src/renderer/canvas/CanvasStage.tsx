import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import {
  Bot,
  Circle,
  CircleCheck,
  Columns3,
  CopyPlus,
  FilePlus2,
  Globe,
  MessageCirclePlus,
  RotateCcw,
  ShieldCheck,
  Table2,
  X,
} from "lucide-react";
import {
  lazy,
  memo,
  Suspense,
  type Ref,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { LazyCanvasMakeBoard } from "./lazyModals";
import { canPack, isPlacedFile, type PlacedFile } from "./storyFiles";
import type { AppViewEvent, BrowserViewEvent } from "../../ipc/bridgeContract";
import { hasBlockingModal } from "../modalFocus";
import { animate, refuse, refuseDrag } from "../reducedMotion";
import { ErrorBoundary } from "../ErrorBoundary";
import { PortalOverlays } from "../Overlay";
import { CanvasVisible } from "../ui/CanvasTopLayer";
import { isComposingKey } from "../ui/keys";
import { ToastClearanceEnabled } from "../workbench/toastClearance";
import {
  addSample,
  cameraAt,
  flick,
  glide,
  motionStart,
  thrown,
  type CameraMotion,
  type PanSample,
} from "./cameraMotion";
import {
  adjust,
  edges,
  enclosingBounds,
  fitCamera,
  footerRoom,
  landIn,
  snapTo,
  viewport,
  world,
  zoomAt,
  type Edge,
  type Guide,
} from "./stageGeometry";
import { ChangeGlow, SeenWidgetProvider } from "./ChangeGlow";
import type { SeenCanvas } from "./seen";
import { useCardMotion } from "./cardMotion";
import { CanvasReadableProvider, openNow } from "./openNear";
import { usePeek } from "./peek";
import { flyToTab } from "./tabFlight";
import type { Bounds, Camera, CanvasContext, Move, MoveInput, Placement, Point } from "./types";
import { isMain } from "../../canvasLayout";
import { overlaps, widgetSize } from "./canvasPlacement";
import { AgentLight } from "./AgentLight";
import { roomLink, SelectionCanvas } from "./SelectionCanvas";
import { canTakeNotes } from "./canvasTakesModel";
import { keyboardPassage, startPassage, stillHere, type PassageDrag } from "./canvasPassage";
import type { PassageCopy } from "./CopyPassage";
import { canCompareImages } from "./canvasImageCompareModel";
import { inCanvasOrder } from "./canvasPlayModel";
import { isTypingAhead } from "./typeAhead";
import { WidgetFrame } from "./WidgetSettings";
import { DragFileCopy, fileDragTarget, heldPlacement, type HeldFile } from "./DragFileCopy";
import type { MenuEntry, MenuItem } from "../ui/Menu";
import { NameLine } from "../ui/NameLine";
import { CanvasInk, InkFailed, type InkProps } from "./CanvasInkLayer";
import type { CameraLink } from "./types";
import { CANVAS_MOVED } from "../editor/floatingMenuPosition";
import { playSound } from "../sound";
import { QuestionEdges, QuestionPin } from "./needsYou/QuestionGuide";
import "./stage.css";

const CopyPassage = lazy(() => import("./CopyPassage").then((m) => ({ default: m.CopyPassage })));

export type CanvasPosition = { center: Point; zoom: number };

export interface CanvasStageHandle {
  focusStage(): void;
  restore(position: CanvasPosition | null, how?: "glide"): void;
  centerOn(bounds: Bounds): void;
  // Leave visible widgets in place. For a clipped widget, centre the frame or
  // pan just far enough to show the widget when placing it near other work.
  reveal(bounds: Bounds, frame?: Bounds | "nearest" | "read"): void;
  frameWith(bounds: Bounds, others: readonly Pick<Placement, "bounds">[]): void;
  zoomBy(factor: number): void;
  reset(): void;
  fit(): void;
  center(): Point;
  // Whether a pointer is moving the view or a widget right now.
  moving(): boolean;
  // Shakes the title bars of widgets that could not do what was asked. False when none of them is in view.
  refuse(ids: readonly string[]): boolean;
}

interface Props {
  ref?: Ref<CanvasStageHandle>;
  // Fills the stage under its widgets. It stays put as they pan and zoom.
  background?: ReactNode;
  ink?: InkProps;
  onExitFocus?(): void;
  wheelZoom?: boolean;
  onShowRecords?(id: string): void;
  onAppAccess?(appRoot: string, versionId?: string): void;
  onPublish?(appRoot: string): void;
  onRoomSettings?(): void;
  placements: readonly Placement[];
  camera: Camera;
  zoomLabel?: RefObject<HTMLButtonElement | null>;
  // False on a hidden warm canvas: its editors stay, their popovers don't.
  visible?: boolean;
  // True until every widget here has loaded. Late ones appear without a motion.
  loading?: boolean;
  // What each widget last showed. Left out: widgets never light up for a change.
  seen?: SeenCanvas;
  activeId: string | null;
  expandedId: string | null;
  onCamera(camera: Camera, position: CanvasPosition | null): void;
  onFocus(id: string): void;
  // Without these, the stage only shows the arrangement: nothing moves,
  // resizes, leaves or lands on it.
  // Moves that take time to save settle their promise either way, and the
  // widgets stay where they were dropped until then.
  onMove?(moves: readonly Move[], input: MoveInput): void | Promise<unknown>;
  // Which widgets onMove takes. Without it, onMove takes every one.
  canMove?(id: string): boolean;
  // Answers true once the canvas has it too.
  onReuse?(id: string, canvas: string): Promise<true | void>;
  alsoOn?(id: string): MenuItem[];
  onPeekJump?(): void;
  onTidy?(ids: readonly string[]): void;
  onNewCanvas?(ids: readonly string[]): void;
  onTryNote?(note: Placement): void;
  onCompare?(items: readonly Placement[]): void;
  boardSlot?: HTMLSpanElement | null;
  onUseFiles?(action: "board" | "copy", files: readonly PlacedFile[]): void;
  compareDetails?: ReadonlyMap<string, string>;
  onAskInRoom?(references: readonly string[]): void;
  onExpand(id: string): void;
  // A key gives no warning, so it leaves behind what the canvas mustn't close without one.
  onRemove?(ids: readonly string[], input?: "key"): void;
  onDropFiles?(files: File[], at: Point): void;
  onNewNote?(at: Point): void;
  passageContext?: CanvasContext;
  onFirstLetter?(letter: string): void;
  onPaste?(text: string, files: File[], spreadsheet: boolean, at?: Point): void;
  dropLabel?: string;
  // False where no canvas tabs show below the stage.
  tabs?: boolean;
  renderBody(placement: Placement): ReactNode;
  renderTitle(placement: Placement): ReactNode;
}

interface Gesture {
  start: Point;
  camera: Camera;
  samples: PanSample[];
  pointerId?: number;
  handle?: HTMLElement;
  viewId?: string;
  panOrigin?: string;
  // The widget as it was on screen when grabbed, and where it was saved.
  placement?: Placement;
  saved?: Bounds;
  edge?: Edge;
  // The other selected widgets a drag takes along, as they were on screen and where they were saved.
  group?: Map<string, { shown: Bounds; saved: Bounds }>;
  // The whole selection at the start of the drag, until a widget leaves it.
  outline?: Bounds;
  // Draws a box that adds to this selection.
  box?: ReadonlySet<string>;
  // What a press that never moves does to the selection.
  click?: "clear" | "toggle";
  tab?: HTMLElement;
  // The pointer's last place, and whether the key that turns snapping off is held.
  at: Point;
  free: boolean;
}

// Moving farther than this is a drag, not a click.
const CLICK_PX = 4;
const SNAP_PX = 8;
// Dividing by a fractional zoom can put an edge just outside the inclusive radius.
const SNAP_EPSILON = 1e-9;
// How much a dragged widget grows, up to a few screen pixels for a large one.
const LIFT = 0.015;
const LIFT_PX = 8;

function client(event: { clientX: number; clientY: number }): Point {
  return { x: event.clientX, y: event.clientY };
}

function canCompare(items: readonly Placement[]) {
  return items.length === 2 && (canTakeNotes(items) || canCompareImages(items));
}

// Focus on the paper, a widget's frame or a button around them leaves these keys to the canvas.
// Text, a widget's content, the drawing and a page each keep their own.
export function canvasHears(focus: EventTarget | null) {
  if (focus === document.body) return true;
  if (!(focus instanceof Element)) return false;
  return (
    focus.matches(".cv-stage, .cv-card, .cv-grip") ||
    (focus.matches("button:not([data-cv-undo])") &&
      !focus.closest('[role="menu"], .cv-pop, .cv-quick') &&
      !!focus.closest(".cv-top, .cv-footer, .cv-head"))
  );
}

// Command turns snapping off on macOS, where Control and a click open a menu.
function snapsFreely(event: { ctrlKey: boolean; metaKey: boolean }) {
  return window.dohcDesktop?.platform === "darwin" ? event.metaKey : event.ctrlKey;
}

function preview(g: Gesture, point: Point, neighbors: readonly Bounds[]) {
  const dx = point.x - g.start.x;
  const dy = point.y - g.start.y;
  const { camera: c, placement: p } = g;
  if (!p) return { camera: { ...c, x: c.x + dx, y: c.y + dy } };
  // Snap the outside of the selection once, independent of which grip was pressed.
  if (g.group?.size && !g.outline)
    g.outline = enclosingBounds([
      p.bounds,
      ...Array.from(g.group.values(), (other) => other.shown),
    ]);
  const box = g.outline ?? p.bounds;
  const { bounds, guides } = snapTo(
    box,
    g.edge,
    dx / c.zoom,
    dy / c.zoom,
    neighbors,
    SNAP_PX / c.zoom + SNAP_EPSILON,
  );
  if (g.edge) return { id: p.id, bounds, guides };
  for (const guide of guides) {
    const { axis, at } = guide;
    const size = axis === "x" ? "width" : "height";
    // Use the target itself, without round-tripping through the pointer delta.
    if (Math.abs(bounds[axis] - at) < SNAP_EPSILON) {
      bounds[axis] = at;
      continue;
    }
    const start = at - bounds[size];
    if (Math.abs(bounds[axis] - start) >= SNAP_EPSILON) continue;
    bounds[axis] = start;
    // When both edges match, tiny differences in the two distances can flip
    // the guide across the widget. Keep it on the leading edge.
    const across = axis === "x" ? "y" : "x";
    const breadth = axis === "x" ? "height" : "width";
    if (
      neighbors.some(
        (n) =>
          n[size] === bounds[size] &&
          Math.abs(n[axis] - start) < SNAP_EPSILON &&
          n[across] >= guide.from &&
          n[across] + n[breadth] <= guide.to,
      )
    )
      guide.at = start;
  }
  const grabbed = g.outline
    ? { ...p.bounds, x: bounds.x + (p.bounds.x - box.x), y: bounds.y + (p.bounds.y - box.y) }
    : bounds;
  return { id: p.id, bounds: grabbed, guides };
}

// Wheel events less than this far apart are one gesture: one swipe, with its
// momentum, or one run of wheel notches.
const WHEEL_GESTURE_GAP_MS = 150;

// A mouse wheel moves a whole notch, 120 wheelDelta units, at a time. A
// trackpad, or a wheel that spins freely, moves by pixels, so a swipe's
// wheelDelta is rarely a whole notch and often has some sideways movement.
// Without wheelDelta, a line or page delta and a purely vertical one count as
// a notch.
function notched(event: WheelEvent): boolean {
  if (event.deltaX) return false;
  if (event.deltaMode !== 0) return true;
  const ticks = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
  return ticks === undefined || (ticks !== 0 && ticks % 120 === 0);
}

const NONE: ReadonlySet<string> = new Set();

// Snapping back to the start at a fractional zoom can miss it by a rounding error.
function same(a: Bounds, b: Bounds) {
  return (["x", "y", "width", "height"] as const).every((k) => Math.abs(a[k] - b[k]) < 0.01);
}

const directions: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

// The drawing itself, not the toolbar and panels around it, which scroll.
const onDrawing = (target: EventTarget | null) =>
  target instanceof Element && target.matches(".cv-draw :is(canvas, textarea)");

// The ink surface is a direct child of the stage, so this skips the cards.
function inkWorld(stage: HTMLElement) {
  for (const child of stage.children)
    if (child.classList.contains("cv-ink-surface"))
      return child.querySelector<HTMLElement>(":scope > .cv-ink-world");
  return null;
}

// Widgets shown away from where they are saved: the one being dragged and any
// that are sliding into place. `of` is the arrangement a slide is heading for.
type Drafts = {
  cards: ReadonlyMap<string, Bounds>;
  sliding: boolean;
  of: readonly Placement[];
};

const InkOverlay = memo(function InkOverlay(props: {
  ink: InkProps;
  boundsRef: RefObject<Bounds | undefined>;
  camera: CameraLink;
  placements: readonly Placement[];
  subscribeDraft: (listener: () => void) => () => void;
  getDrafts: () => Drafts | null;
}) {
  const latest = useSyncExternalStore(props.subscribeDraft, props.getDrafts);
  // A new arrangement renders once where it ends up, so the drawing can be
  // measured there. The slide's next frame comes before the paint.
  const drafts = latest?.sliding && latest.of !== props.placements ? null : latest;
  const placements = useMemo(
    () =>
      drafts
        ? props.placements.map((p) => {
            const bounds = drafts.cards.get(p.id);
            return bounds ? { ...p, bounds } : p;
          })
        : props.placements,
    [props.placements, drafts],
  );
  return (
    <CanvasInk
      key={props.ink.ctx.versionEpoch}
      {...props.ink}
      boundsRef={props.boundsRef}
      camera={props.camera}
      placements={placements}
      sliding={!!drafts?.sliding}
    />
  );
});

function CanvasStageInner(props: Props) {
  const { activeId, expandedId, camera, zoomLabel, renderBody, renderTitle, seen } = props;
  // Where widgets were dropped, until their moves are saved.
  const [held, setHeld] = useState<ReadonlyMap<string, Bounds>>(() => new Map());
  const placements = useMemo(
    () =>
      held.size
        ? props.placements.map((p) => {
            const bounds = held.get(p.id);
            return bounds ? { ...p, bounds } : p;
          })
        : props.placements,
    [props.placements, held],
  );
  const byId = useMemo(() => new Map(placements.map((p) => [p.id, p])), [placements]);
  const stage = useRef<HTMLDivElement>(null);
  const plane = useRef<HTMLDivElement>(null);
  const frame = useRef<number | null>(null);
  const movingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const movingDesk = useRef<Element | null>(null);
  const cachedRect = useRef<DOMRect | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const paperClick = useRef<{ point: Point; camera: Camera } | null>(null);
  // Whether the wheel gesture under way zooms, and when its last event came.
  const wheelGesture = useRef<{ at: number; zoom: boolean } | null>(null);
  // The farthest a gesture strayed, so a quick drag isn't read as a double-click.
  const travel = useRef(0);
  const [gestureKind, setGestureKind] = useState<
    | { kind: "pan"; origin?: string }
    | { kind: "box" }
    | { kind: "card"; ids: ReadonlySet<string> }
    | null
  >(null);
  const [picked, setPicked] = useState(NONE);
  const newCanvasAction = useRef<HTMLButtonElement>(null);
  const askAction = useRef<HTMLButtonElement>(null);
  const boxElement = useRef<HTMLDivElement>(null);
  const draftCamera = useRef<Camera | null>(null);
  const draftCards = useRef<ReadonlyMap<string, Bounds> | null>(null);
  const drafts = useRef<Drafts | null>(null);
  const draftCardListeners = useRef(new Set<() => void>());
  const subscribeCardDraft = useCallback((listener: () => void) => {
    draftCardListeners.current.add(listener);
    return () => {
      draftCardListeners.current.delete(listener);
    };
  }, []);
  const getDrafts = useCallback(() => drafts.current, []);
  function notifyCardDraft() {
    const sliding = cardMotion.sliding();
    const cards = new Map<string, Bounds>();
    for (const [id, { at, to }] of sliding) cards.set(id, { ...to, x: at.x, y: at.y });
    for (const [id, bounds] of draftCards.current ?? []) cards.set(id, bounds);
    drafts.current = cards.size
      ? { cards, sliding: sliding.size > 0, of: shownPlacements.current }
      : null;
    for (const listener of draftCardListeners.current) listener();
  }
  const guideElements = useRef<Record<Guide["axis"], HTMLElement | null>>({ x: null, y: null });
  const snappedAt = useRef<{ x?: number | undefined; y?: number | undefined }>({});
  const lifted = useRef<{ element: HTMLElement; by: number; motion: Animation } | null>(null);
  const lastHandle = useRef<string | null>(null);
  const cardElements = useRef(new Map<string, HTMLElement>());
  const [hand, setHand] = useState(false);
  const [drop, setDrop] = useState<(Point & { passage?: boolean }) | null>(null);
  const passage = useRef<PassageDrag | null>(null);
  const [copy, setCopy] = useState<PassageCopy>();
  const ctx = props.passageContext;
  const [fileAtHand, setFileAtHand] = useState<HeldFile>();
  const heldCard = fileAtHand && heldPlacement(fileAtHand, ctx, byId.get(fileAtHand.input.cardId));
  if (fileAtHand && !heldCard) setFileAtHand(undefined);
  function releaseFile() {
    if (document.activeElement?.closest(".cv-held-file"))
      stage.current?.focus({ preventScroll: true });
    setFileAtHand(undefined);
  }
  if (copy && (!ctx || ctx.versionEpoch !== copy.epoch || !stillHere(copy.note, placements)))
    setCopy(undefined);
  useLayoutEffect(() => {
    passage.current = null;
    setDrop((previous) => (previous?.passage ? null : previous));
  }, [ctx?.channel.id, ctx?.versionEpoch]);
  // Where the camera is going, and where it is on screen. They differ only during a motion.
  const live = useRef(camera);
  const shown = useRef(camera);
  // Every camera this stage sent or took. Renders pass them back, not always
  // the latest: the drawing editor moves the camera while a render commits.
  const [known] = useState(() => new WeakSet<Camera>([camera]));
  // `saved` marks the way back from a peek, which ends at the saved view however it is interrupted.
  const motion = useRef<{ course: CameraMotion; start?: number; saved?: boolean } | null>(null);
  // Whether each of the last two presses stopped a flick, so catching one never makes a note.
  const caught = useRef<[boolean, boolean]>([false, false]);
  // The drawing editor moves with the stage, and moves the stage when someone
  // pans or zooms with its own hand tool and keys.
  const cameraListeners = useRef(new Set<() => void>());
  const followCamera = useRef<(c: Camera) => void>(() => {});
  const cameraLink = useMemo<CameraLink>(
    () => ({
      get: () => draftCamera.current ?? shown.current,
      subscribe(listener) {
        cameraListeners.current.add(listener);
        return () => void cameraListeners.current.delete(listener);
      },
      follow: (c) => followCamera.current(c),
    }),
    [],
  );
  const paint = useCallback(
    (c: Camera) => {
      const spacing = 19 * c.zoom * (c.zoom < 0.25 ? 4 : c.zoom < 0.55 ? 2 : 1);
      const paper = stage.current!.style;
      const size = `${spacing}px ${spacing}px`;
      if (paper.backgroundSize !== size) paper.backgroundSize = size;
      paper.backgroundPosition = `${c.x - spacing / 2}px ${c.y - spacing / 2}px`;
      const transform = expandedId ? "none" : `translate(${c.x}px, ${c.y}px) scale(${c.zoom})`;
      plane.current!.style.transform = transform;
      // Move only the ink layer. An inherited custom property on the stage
      // would restyle every card and mark on each frame.
      const ink = inkWorld(stage.current!);
      if (ink) ink.style.transform = transform;
      // Quarter steps keep a zoom from restyling every handle on each frame.
      // An attribute, not an inherited custom property, so only the edges
      // restyle and card contents never do.
      const handle = (Math.round(Math.min(2.5, Math.max(1, 1 / c.zoom)) * 4) / 4).toString();
      if (lastHandle.current !== handle) {
        lastHandle.current = handle;
        plane.current!.setAttribute("data-cv-handle", handle);
      }
      const label = zoomLabel?.current;
      const percent = `${Math.round(c.zoom * 100)}%`;
      if (label && label.textContent !== percent) label.textContent = percent;
      for (const listener of cameraListeners.current) listener();
      window.dispatchEvent(new Event(CANVAS_MOVED));
    },
    [expandedId, zoomLabel],
  );
  const clearMoving = useCallback(() => {
    if (movingTimer.current !== null) {
      clearTimeout(movingTimer.current);
      movingTimer.current = null;
    }
    movingDesk.current?.removeAttribute("data-cv-moving");
    movingDesk.current = null;
  }, []);
  const markMoving = useCallback(() => {
    const desk = stage.current?.closest(".cv-desk");
    if (!desk) return;
    movingDesk.current = desk;
    if (!desk.hasAttribute("data-cv-moving")) desk.setAttribute("data-cv-moving", "");
    if (movingTimer.current !== null) clearTimeout(movingTimer.current);
    movingTimer.current = setTimeout(clearMoving, 120);
  }, [clearMoving]);
  const cancelFrame = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);
  const peekLabel = useRef<HTMLDivElement>(null);
  const peek = usePeek({
    out() {
      const bounds = allBounds();
      if (!onPaper(stage.current) || !bounds.length) return false;
      stage.current!.setAttribute("data-cv-peek", "");
      // Never closer than now, so a peek always steps back.
      const zoom = Math.min(1, live.current.zoom);
      peeked.current = fitCamera(rect(), bounds, zoom, props.tabs);
      show(peeked.current);
      return true;
    },
    back: () => show(live.current, true),
    go(id) {
      const p = placements.find((item) => item.id === id);
      if (p && active()) {
        props.onPeekJump?.();
        glideTo(fitCamera(rect(), [p], Math.max(1, live.current.zoom), props.tabs));
        const card = cardElements.current.get(id);
        // A tall note can land too far out to open by itself.
        if (card) openNow(card);
        const head = card?.querySelector(".cv-head");
        if (head)
          animate(
            head,
            [{ boxShadow: "0 0 0 2px var(--cv-accent)" }, { boxShadow: "0 0 0 6px transparent" }],
            "move",
            { duration: 440 },
          );
      } else show(live.current, true);
    },
    under(at) {
      const { x, y } = world(shown.current, local(at));
      let top: Placement | undefined;
      // In the order they are painted, so the last of equals is on top.
      for (const { p } of contents) {
        const b = { ...p.bounds, ...cardMotion.at(p.id) };
        const over = x >= b.x && y >= b.y && x <= b.x + b.width && y <= b.y + b.height;
        if (over && p.z >= (top?.z ?? p.z)) top = p;
      }
      return top?.id;
    },
    mark(id) {
      if (peekLabel.current) {
        const title = id ? cardElements.current.get(id)?.querySelector(".cv-title") : null;
        peekLabel.current.textContent =
          (title?.querySelector(".cv-heading > span") ?? title)?.textContent ?? "";
      }
      // As thick on screen however far out the canvas is.
      const width = `${3 / peeked.current.zoom}px`;
      for (const [key, { style }] of cardElements.current)
        style.outline = key === id ? `${width} solid var(--cv-accent)` : "";
    },
    end: () => stage.current?.removeAttribute("data-cv-peek"),
  });
  // Where a peek is heading.
  const peeked = useRef(camera);
  // A peek opens notes for where it stops, not for what passes on the way there and back.
  const zoomToRead = () => {
    if (motion.current?.saved) return 0;
    const peeking = stage.current?.hasAttribute("data-cv-peek");
    return peeking ? peeked.current.zoom : cameraLink.get().zoom;
  };
  const stopPeek = peek.stop;
  const land = useCallback(() => {
    stopPeek();
    cancelFrame();
    motion.current = null;
    shown.current = live.current;
    paint(draftCamera.current ?? shown.current);
  }, [cancelFrame, paint, stopPeek]);
  useLayoutEffect(() => {
    land();
    return () => {
      stopPeek();
      cancelFrame();
    };
  }, [land, cancelFrame, stopPeek]);
  useLayoutEffect(() => {
    // A camera passed back mustn't cut a motion short or undo a newer move.
    if (known.has(camera)) return;
    known.add(camera);
    live.current = camera;
    land();
  }, [camera, known, land]);
  useLayoutEffect(() => {
    if (props.visible !== false) return;
    land();
    clearMoving();
  }, [props.visible, land, clearMoving]);
  useEffect(() => clearMoving, [clearMoving]);

  // Moving a webview node within the same parent still tears down its Electron guest.
  const [order, setOrder] = useState(() => new Map(placements.map((p, i) => [p.id, i])));
  const contents = useMemo(
    () =>
      placements
        .toSorted((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size))
        .map((p) => ({
          p,
          body: (
            <SeenWidgetProvider seen={seen} id={p.seenAs ?? p.id}>
              {renderBody(p)}
            </SeenWidgetProvider>
          ),
          title: renderTitle(p),
        })),
    [placements, order, renderBody, renderTitle, seen],
  );
  const inkPlacements = useMemo(() => placements.filter((p) => !p.privateThread), [placements]);
  const shownPlacements = useRef(inkPlacements);
  useLayoutEffect(() => {
    if (order.size !== contents.length || contents.some(({ p }) => !order.has(p.id)))
      setOrder(new Map(contents.map(({ p }, i) => [p.id, i])));
  }, [contents, order]);
  useLayoutEffect(() => {
    cachedRect.current = null;
  }, [props.visible]);
  const rect = () => {
    if (cachedRect.current) return cachedRect.current;
    const measured = stage.current!.getBoundingClientRect();
    if (measured.width > 0 && measured.height > 0) cachedRect.current = measured;
    return measured;
  };
  const movable = (id: string) => !!props.onMove && (!props.canMove || props.canMove(id));
  const isSelected = (id: string) => picked.has(id) && movable(id);
  const selection = picked.size ? placements.filter((p) => isSelected(p.id)) : [];
  if (picked.size && (props.visible === false || props.ink?.active || expandedId)) setPicked(NONE);
  // A removed widget shouldn't silently rejoin a selection if it comes back.
  else if (picked.size !== selection.length) setPicked(new Set(selection.map((p) => p.id)));
  const toggle = (id: string) => {
    const next = new Set(picked);
    if (!next.delete(id)) next.add(id);
    setPicked(next);
  };
  const head = (id: string) => cardElements.current.get(id)?.querySelector(".cv-head") ?? null;
  const refuseWidgets = (ids: readonly string[]) => {
    const stageAt = rect();
    const heads = ids.flatMap((id) => {
      const at = head(id)?.getBoundingClientRect();
      const seen =
        at &&
        at.right > stageAt.left &&
        at.left < stageAt.right &&
        at.bottom > stageAt.top &&
        at.top < stageAt.bottom;
      return seen ? [head(id)] : [];
    });
    heads.forEach(refuse);
    return heads.length > 0;
  };
  const center = () => viewport(rect(), props.tabs).center;
  const local = ({ x, y }: Point) => {
    const r = rect();
    return { x: x - r.left, y: y - r.top };
  };
  const active = () =>
    stage.current && !stage.current.closest("[inert], [hidden]") && !hasBlockingModal();
  function askInRoom(references: readonly string[]) {
    if (!active() || gesture.current || peek.shown() || !props.onAskInRoom) return;
    props.onAskInRoom(references);
    setPicked(NONE);
  }

  function compareWith(from: Placement) {
    const matches = placements.filter(
      (p) => p !== from && p.source?.kind === "file" && canCompare([from, p]),
    );
    const choices: MenuItem[] = [];
    for (const p of inCanvasOrder(matches)) {
      if (p.source?.kind !== "file") continue;
      const name = fileDisplayName(p.source.path);
      const detail = props.compareDetails?.get(p.source.path);
      const title = detail ? name + " · " + detail : name;
      choices.push({
        id: "compare-" + p.id,
        label: (
          <>
            <NameLine name={name} />
            {detail && <NameLine name={detail} className="text-[12px] text-muted" />}
          </>
        ),
        ariaLabel: title,
        title,
        onSelect: () => {
          // Tied positions keep layout order, just as they do for a Shift selection.
          const pair = placements.filter((item) => item === from || item === p);
          props.onCompare?.(inCanvasOrder(pair));
        },
      });
    }
    return choices;
  }

  const cardMotion = useCardMotion({
    cards: cardElements,
    placements,
    expandedId,
    still: props.visible === false || !!props.loading,
    view: rect,
    camera: () => draftCamera.current ?? shown.current,
    onFrame() {
      markMoving();
      notifyCardDraft();
      window.dispatchEvent(new Event(CANVAS_MOVED));
    },
  });
  // Each widget is already on screen where it goes, except a thrown one, which is still at `from`.
  function move(moves: readonly Move[], input: MoveInput, from?: Bounds) {
    for (const { id, to } of moves) cardMotion.place(id, from ?? to);
    const saving = props.onMove?.(moves, input);
    const places = new Map(moves.map(({ id, to }) => [id, to]));
    const release = (anywhere: boolean) =>
      setHeld((all) => {
        const left = [...all].filter(
          ([id, at]) => !places.has(id) || (!anywhere && places.get(id) !== at),
        );
        return left.length === all.size ? all : new Map(left);
      });
    // A move saved at once takes over from one still being saved.
    if (!saving) return release(true);
    setHeld((all) => new Map([...all, ...places]));
    const settled = () => release(false);
    void saving.then(settled, settled);
  }

  const step = useCallback(
    function next(time: number) {
      frame.current = null;
      const moving = motion.current;
      if (moving) {
        moving.start ??= motionStart(time);
        const elapsed = time - moving.start;
        shown.current = cameraAt(moving.course, elapsed);
        if (elapsed >= moving.course.duration) motion.current = null;
        else frame.current = requestAnimationFrame(next);
        markMoving();
      }
      // A pan can start before this frame arrives.
      paint(draftCamera.current ?? shown.current);
    },
    [markMoving, paint],
  );
  const chosen = (c: Camera): CanvasPosition => ({ center: world(c, center()), zoom: c.zoom });
  function save(next: Camera, position: CanvasPosition | null) {
    known.add(next);
    live.current = next;
    props.onCamera(next, position);
  }
  // Without a course, the camera is there at the next frame.
  function change(
    next: Camera,
    course: CameraMotion | null = null,
    position: CanvasPosition | null = chosen(next),
  ) {
    if (gesture.current) return;
    peek.stop();
    // Save every input at once. Only the last one before a frame needs a paint.
    save(next, position);
    if (!course) shown.current = next;
    motion.current = course && { course };
    markMoving();
    frame.current ??= requestAnimationFrame(step);
  }
  useLayoutEffect(() => {
    followCamera.current = (c) => {
      if (gesture.current || expandedId || !active()) return paint(cameraLink.get());
      // The editor zooms further than the canvas does.
      change(zoomAt(c, center(), 1));
      // It has already drawn this, so the widgets move in the same frame.
      cancelFrame();
      paint(shown.current);
    };
  });
  const glideTo = (next: Camera, position?: CanvasPosition | null) =>
    change(next, glide(shown.current, next), position);
  // Moves only the picture. The saved view stays as it is.
  function show(next: Camera, saved = false) {
    const course = glide(shown.current, next);
    if (!course) shown.current = next;
    motion.current = course && { course, saved };
    markMoving();
    frame.current ??= requestAnimationFrame(step);
  }
  // Stay where the screen is now.
  function halt() {
    if (motion.current?.saved) land();
    else if (motion.current) change(shown.current);
  }
  function haltFlick() {
    if (motion.current?.saved || motion.current?.course.flick) halt();
  }
  const zoomBy = (factor: number) => glideTo(zoomAt(live.current, center(), factor));
  const reset = () =>
    glideTo({ ...zoomAt(live.current, center(), 1 / live.current.zoom), zoom: 1 });
  const drawingBounds = useRef<Bounds | undefined>(undefined);
  const allBounds = () =>
    drawingBounds.current ? [...placements, { bounds: drawingBounds.current }] : placements;
  const fit = () => glideTo(fitCamera(rect(), allBounds(), 1, props.tabs), null);
  const fitSelection = () => {
    const targets = selection.length ? selection : placements.filter((p) => p.id === activeId);
    if (!targets.length) return false;
    glideTo(fitCamera(rect(), targets, targets.length === 1 ? 3 : 1, props.tabs));
    return true;
  };
  const centerOn = (bounds: Bounds) =>
    glideTo(fitCamera(rect(), [{ bounds }], live.current.zoom, props.tabs));
  useImperativeHandle(props.ref, () => ({
    focusStage() {
      // A grip's focus handler also moves the camera. Back and Stay here
      // both have a precise view to keep, even with no header in sight.
      stage.current?.focus({ preventScroll: true });
    },
    restore(position, how) {
      const area = rect();
      if (!area.width || !area.height) return;
      // Ink can finish loading in the middle of a drag. That drag keeps the view.
      if (!position && gesture.current) return;
      const { center } = viewport(area, props.tabs);
      const next = position
        ? {
            x: center.x - position.center.x * position.zoom,
            y: center.y - position.center.y * position.zoom,
            zoom: position.zoom,
          }
        : fitCamera(area, allBounds(), 1, props.tabs);
      if (how === "glide") return glideTo(next, position);
      peek.stop();
      save(next, position);
      cancelFrame();
      motion.current = null;
      shown.current = next;
      paint(next);
    },
    refuse: refuseWidgets,
    centerOn,
    frameWith(bounds, others) {
      const together = fitCamera(rect(), [{ bounds }, ...others], 1, props.tabs);
      // Prefer readable cards to shrinking a distant or crowded canvas to an overview.
      glideTo(together.zoom >= 0.7 ? together : fitCamera(rect(), [{ bounds }], 1, props.tabs));
    },
    reveal(bounds, frame = bounds) {
      const { center: middle, width, height } = viewport(rect(), props.tabs);
      const c = live.current;
      const { zoom } = c;
      // Jumping to work from an overview should make it legible again.
      if (frame === "read") {
        if (zoom < 0.85) return glideTo(fitCamera(rect(), [{ bounds }], 1, props.tabs));
        frame = bounds;
      }
      const mid = world(c, middle);
      const halfW = width / (2 * zoom),
        halfH = height / (2 * zoom);
      if (bounds.width * zoom > width || bounds.height * zoom > height)
        return centerOn(frame === "nearest" ? bounds : frame);
      const dx =
        Math.max(0, mid.x - halfW - bounds.x) -
        Math.max(0, bounds.x + bounds.width - (mid.x + halfW));
      const dy =
        Math.max(0, mid.y - halfH - bounds.y) -
        Math.max(0, bounds.y + bounds.height - (mid.y + halfH));
      if (!dx && !dy) return;
      if (frame !== "nearest") return centerOn(frame);
      glideTo({ ...c, x: c.x + dx * zoom, y: c.y + dy * zoom });
    },
    zoomBy,
    reset,
    fit,
    center: () => world(live.current, center()),
    moving: () => !!gesture.current,
  }));

  function applyCardStyle(id: string, bounds: Bounds | null) {
    const el = cardElements.current.get(id);
    if (!el) return;
    el.style.transform = bounds ? `translate(${bounds.x}px, ${bounds.y}px)` : "";
    el.style.width = bounds ? `${bounds.width}px` : "";
    el.style.height = bounds ? `${bounds.height}px` : "";
  }
  const showCards = (cards: ReadonlyMap<string, Bounds>) => {
    for (const [id, bounds] of cards) applyCardStyle(id, bounds);
    window.dispatchEvent(new Event(CANVAS_MOVED));
  };

  function tabAt(g: Gesture, point: Point) {
    if (!props.onReuse || !g.placement || g.placement.privateThread || g.edge || g.group?.size)
      return;
    const hit = document.elementFromPoint?.(point.x, point.y);
    // The number is a separate button inside the same drop target.
    return (
      hit?.closest<HTMLElement>("[data-cv-tab]") ??
      hit?.closest("[data-cv-slot]")?.querySelector<HTMLElement>("[data-cv-tab]") ??
      undefined
    );
  }

  // The widgets on screen, which a drag can line up with. A click and the
  // modifier leave the widget exactly where the pointer puts it.
  function neighbors(g: Gesture) {
    if (!g.placement || g.free || travel.current <= CLICK_PX) return [];
    const { width, height } = rect();
    const { zoom } = g.camera;
    const view = {
      ...world(g.camera, { x: 0, y: 0 }),
      width: width / zoom,
      height: height / zoom,
    };
    return placements
      .filter((p) => p.id !== g.placement!.id && !g.group?.has(p.id) && overlaps(p.bounds, view))
      .map((p) => p.bounds);
  }

  // Where a drag puts its widgets once the grabbed one is at `next`.
  function placesOf(g: Gesture, next: Bounds) {
    const { id, bounds } = g.placement!;
    const places = new Map([[id, next]]);
    for (const [other, { shown }] of g.group ?? [])
      places.set(other, {
        ...shown,
        x: shown.x + (next.x - bounds.x),
        y: shown.y + (next.y - bounds.y),
      });
    return places;
  }

  function drawBox(g: Gesture, point: Point) {
    if (travel.current <= CLICK_PX) return;
    const a = local(g.start);
    const b = local(point);
    const box = {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      width: Math.abs(a.x - b.x),
      height: Math.abs(a.y - b.y),
    };
    const element = boxElement.current;
    if (element) {
      element.hidden = false;
      element.style.transform = `translate(${box.x}px, ${box.y}px)`;
      element.style.width = `${box.width}px`;
      element.style.height = `${box.height}px`;
    }
    const { zoom } = g.camera;
    const area = { ...world(g.camera, box), width: box.width / zoom, height: box.height / zoom };
    const next = new Set(g.box);
    for (const { id, bounds } of placements)
      if (movable(id) && overlaps(bounds, area)) next.add(id);
    // Only a widget the box reaches or leaves needs a render.
    setPicked((now) =>
      now.size === next.size && [...next].every((id) => now.has(id)) ? now : next,
    );
  }

  function showGuides(camera: Camera, guides: readonly Guide[], b?: Bounds) {
    for (const axis of ["x", "y"] as const) {
      const guide = guides.find((item) => item.axis === axis);
      // Only a new place ticks.
      const middle = guide && b && b[axis] + b[axis === "x" ? "width" : "height"] / 2;
      const before = snappedAt.current[axis];
      snappedAt.current[axis] = middle;
      if (middle !== undefined && (before === undefined || Math.abs(middle - before) > 0.5))
        playSound("snap");
      const line = guideElements.current[axis];
      if (!line) continue;
      line.hidden = !guide;
      if (!guide) continue;
      const at = Math.round(guide.at * camera.zoom + camera[axis]);
      const from = guide.from * camera.zoom + camera[axis === "x" ? "y" : "x"];
      const length = (guide.to - guide.from) * camera.zoom;
      line.style.transform =
        axis === "x"
          ? `translate(${at}px, ${from}px) scaleY(${length})`
          : `translate(${from}px, ${at}px) scaleX(${length})`;
    }
  }

  // The scale adds to the inline translate, so every pointer move still writes
  // only where the widget is. Dropping starts from the scale on screen.
  function lift(element: HTMLElement | null, by = LIFT) {
    const before = lifted.current;
    if (before?.element === element) return;
    if (before) {
      const progress = before.motion.effect?.getComputedTiming().progress ?? 0;
      before.motion.cancel();
      lifted.current = null;
      scale(before.element, 1 + before.by * progress, 1);
    }
    const motion = element && scale(element, 1, 1 + by);
    if (motion) lifted.current = { element, by, motion };
  }
  function scale(element: HTMLElement, from: number, to: number) {
    const frames = [{ transform: `scale(${from})` }, { transform: `scale(${to})` }];
    return animate(element, frames, "quick", {
      composite: "add",
      fill: to === 1 ? "none" : "forwards",
    });
  }

  function stray(g: Gesture, { x, y }: Point) {
    travel.current = Math.max(travel.current, Math.hypot(x - g.start.x, y - g.start.y));
  }

  function applyPreview(g: Gesture, point: Point) {
    g.at = point;
    stray(g, point);
    if (g.box) return drawBox(g, point);
    const tab = tabAt(g, point);
    const crossed = !g.tab !== !tab;
    if (g.tab !== tab) {
      g.tab?.removeAttribute("data-cv-reuse");
      g.tab = tab;
      if (
        g.placement?.source &&
        g.placement.source.kind !== "room" &&
        !tab?.hasAttribute("aria-current")
      )
        tab?.setAttribute("data-cv-reuse", "");
    }
    // A tab adds another placement. Show where the original will stay.
    const next = tab
      ? { id: g.placement!.id, bounds: g.saved!, guides: [] }
      : preview(g, point, neighbors(g));
    if (next.camera) {
      draftCamera.current = next.camera;
      markMoving();
      paint(next.camera);
    } else if (next.id && next.bounds) {
      const was = draftCards.current?.get(next.id);
      draftCards.current = placesOf(g, next.bounds);
      showCards(draftCards.current);
      // It goes home over a tab, and back to the pointer when it leaves.
      if (crossed && was) cardMotion.jump(next.id, was, next.bounds);
      showGuides(g.camera, next.guides, next.bounds);
      if (!g.edge && travel.current > CLICK_PX) {
        const longest = Math.max(next.bounds.width, next.bounds.height) * g.camera.zoom;
        lift(cardElements.current.get(next.id) ?? null, Math.min(LIFT, LIFT_PX / longest));
      }
      notifyCardDraft();
    }
  }

  function begin(g: Gesture) {
    gesture.current = g;
    travel.current = 0;
    if (g.placement) {
      draftCamera.current = null;
      draftCards.current = placesOf(g, g.placement.bounds);
      for (const id of draftCards.current.keys()) cardMotion.stop(id);
      notifyCardDraft();
      setGestureKind({ kind: "card", ids: new Set(draftCards.current.keys()) });
    } else if (g.box) setGestureKind({ kind: "box" });
    else {
      const hadCardDraft = draftCards.current !== null;
      draftCards.current = null;
      if (hadCardDraft) notifyCardDraft();
      draftCamera.current = g.camera;
      setGestureKind({ kind: "pan", origin: g.panOrigin });
    }
  }

  function finish(at?: Point, releasedAt = performance.now()) {
    const g = gesture.current;
    if (!g) return;
    gesture.current = null;
    if (at) stray(g, at);
    if (g.placement && (!at || !active())) cardMotion.stop(g.placement.id);
    showGuides(g.camera, []);
    lift(null);
    g.tab?.removeAttribute("data-cv-reuse");
    if (g.pointerId !== undefined && g.handle?.hasPointerCapture?.(g.pointerId))
      g.handle.releasePointerCapture(g.pointerId);
    const hadPanDraft = draftCamera.current !== null;
    const dragged = draftCards.current;
    draftCamera.current = null;
    draftCards.current = null;
    if (dragged) notifyCardDraft();
    for (const [id, at] of dragged ?? []) {
      const saved = byId.get(id);
      applyCardStyle(id, expandedId === id ? null : (saved?.bounds ?? at));
    }
    if (dragged) window.dispatchEvent(new Event(CANVAS_MOVED));
    if (boxElement.current) boxElement.current.hidden = true;
    setGestureKind(null);
    if (!at || !active()) {
      if (hadPanDraft) paint(shown.current);
      if (g.box) setPicked(g.box);
      return;
    }
    if (g.box) return;
    if (g.click && travel.current <= CLICK_PX) {
      if (g.click === "toggle") return toggle(g.placement!.id);
      if (!g.placement && !g.panOrigin)
        paperClick.current = { point: world(shown.current, local(at)), camera: shown.current };
      setPicked(NONE);
      // A click that slips moves none of them.
      if (g.placement) return;
    }
    const tab = tabAt(g, at);
    if (g.placement && tab) {
      const { id } = g.placement;
      void props.onReuse?.(id, tab.dataset.cvTab!).then((added) => {
        const element = cardElements.current.get(id);
        const expanded = stage.current?.hasAttribute("data-cv-has-expanded");
        if (added && element && active() && !expanded) flyToTab(element, tab);
      });
      return;
    }
    const near = neighbors(g);
    const next = preview(g, at, near);
    if (next.camera) {
      if (at.x !== g.start.x || at.y !== g.start.y) {
        shown.current = next.camera;
        // A click that slips a little is still a click.
        const course = travel.current > CLICK_PX ? flick(next.camera, g.samples, releasedAt) : null;
        change(course?.to ?? next.camera, course);
      } else if (hadPanDraft) paint(shown.current);
    }
    // Letting go of a dragged widget always sounds, even back where it was.
    if (g.placement && !g.edge && travel.current > CLICK_PX) playSound("drop");
    if (!g.placement || !next.bounds) return;
    const landing = landingOf(g, at, next.bounds, near, releasedAt);
    const to = landing ?? next.bounds;
    if (same(g.placement.bounds, to) || (g.saved && same(g.saved, to))) {
      // Thrown back to where it's saved, it still slides there.
      if (landing) cardMotion.place(g.placement.id, next.bounds);
      return;
    }
    // A click that slips on a sliding widget leaves it where it was heading.
    if (g.saved && travel.current <= CLICK_PX && !same(g.saved, g.placement.bounds)) return;
    const moves = [...placesOf(g, to)].map(([id, to]) => ({
      id,
      from: g.group?.get(id)?.saved ?? g.saved!,
      to,
    }));
    move(moves, g.edge ? "resize" : "drag", landing ? next.bounds : undefined);
  }

  // Where a widget let go on the move ends up: where dragging it on that way would have put it, in view.
  // It never lands on another widget.
  function landingOf(g: Gesture, at: Point, from: Bounds, near: readonly Bounds[], when: number) {
    if (g.edge || g.free || g.group?.size || travel.current <= CLICK_PX) return null;
    const by = thrown(g.samples, when);
    const to = by && preview(g, { x: at.x + by.x, y: at.y + by.y }, near).bounds;
    if (!to) return null;
    const { center, width, height } = viewport(rect(), props.tabs);
    const { zoom } = g.camera;
    const corner = world(g.camera, { x: center.x - width / 2, y: center.y - height / 2 });
    const landing = landIn({ ...corner, width: width / zoom, height: height / zoom }, from, to);
    if (!landing) return null;
    const { id } = g.placement!;
    return placements.some((p) => p.id !== id && overlaps(p.bounds, landing)) ? null : landing;
  }

  useLayoutEffect(() => {
    shownPlacements.current = inkPlacements;
    const g = gesture.current;
    const p = g?.placement;
    const saved = p && byId.get(p.id);
    // A widget moved, disappeared or became read-only. The drag goes on without it.
    for (const [id, was] of g?.group ?? []) {
      const now = byId.get(id);
      if (now && movable(id) && same(was.saved, now.bounds)) continue;
      g!.group!.delete(id);
      g!.outline = undefined;
      const at = draftCards.current?.get(id);
      if (!now || !at) continue;
      applyCardStyle(id, now.bounds);
      cardMotion.place(id, at);
    }
    const lostGrip = p && (!saved || !movable(p.id) || !same(g.saved!, saved.bounds));
    if (g && (!active() || expandedId || lostGrip)) {
      // Another edit moved it. It goes there from where it is on screen, and the others go back.
      for (const [id, bounds] of draftCards.current ?? []) cardMotion.place(id, bounds);
      finish();
    }
    // A neighbor may have moved, so show where the widget would land now.
    else if (g && p) applyPreview(g, g.at);
    cardMotion.arrive();
  });

  function escape() {
    if (gesture.current) finish();
    else if (expandedId) props.onExpand(expandedId);
    else if (selection.length) setPicked(NONE);
    else if (fileAtHand) releaseFile();
    else return false;
    return true;
  }

  function press(event: PointerEvent<HTMLDivElement>) {
    paperClick.current = null;
    const target = event.target as Element;
    if (!event.currentTarget.contains(target) || gesture.current || !active()) return;
    if (target.closest(".cv-selection, .cv-question-edges, .cv-held-file, .cv-pick-file")) return;
    if (!target.closest('.cv-ink-tools, [role="menu"]')) halt();
    if (target.closest(".cv-ink-tools") || (!hand && target.closest(".cv-draw"))) return;
    const card = target.closest<HTMLElement>(".cv-card");
    const p = card && placements.find((item) => item.id === card.dataset.cvId);
    if (target.closest('[role="menu"]')) return;
    const primary = !hand && event.button === 0;
    if (primary && p && target !== card && p.id !== activeId) props.onFocus(p.id);
    const adding = primary && event.shiftKey && !!props.onMove && !props.ink?.active;
    // A selected widget's title bar and menu keep the selection, and so does adding another's.
    const kept = !!p && (adding || isSelected(p.id)) && !!target.closest(".cv-head");
    if (primary && p && target !== card && !kept) setPicked(NONE);
    if (primary && p && (expandedId || !movable(p.id)) && target.closest(".cv-grip"))
      refuseDrag(event, head(p.id));
    if (expandedId || (event.button !== 0 && event.button !== 1)) return;
    const grip = p && movable(p.id) ? target.closest<HTMLElement>(".cv-grip") : null;
    const edge = target.closest<HTMLElement>("[data-cv-edge]")?.dataset.cvEdge as Edge | undefined;
    // The paper showing between a card's header and body pans like the canvas around it.
    const pan = hand || event.button === 1 || !p || target === card;
    if (!pan && !grip && !edge) return;
    event.preventDefault();
    if (pan) event.stopPropagation();
    const handle = pan ? event.currentTarget : (grip ?? card!);
    const shownAt = ({ id, bounds }: Placement) => ({ ...bounds, ...cardMotion.at(id) });
    const others =
      grip && !pan && isSelected(p!.id) ? selection.filter((other) => other.id !== p!.id) : [];
    // Catching a flick is not a click.
    const clears = primary && !adding && (pan ? !caught.current[1] : kept);
    begin({
      start: client(event),
      at: client(event),
      free: snapsFreely(event),
      camera: shown.current,
      samples: [],
      pointerId: event.pointerId,
      handle,
      panOrigin: pan ? p?.id : undefined,
      placement: pan || !p ? undefined : { ...p, bounds: shownAt(p) },
      saved: p?.bounds,
      edge,
      group: new Map(others.map((o) => [o.id, { shown: shownAt(o), saved: o.bounds }])),
      box: pan && adding ? picked : undefined,
      click: clears ? "clear" : grip && !pan && adding ? "toggle" : undefined,
    });
    handle.focus({ preventScroll: true });
    handle.setPointerCapture?.(event.pointerId);
  }

  function track(event: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || (g.pointerId !== undefined && event.pointerId !== g.pointerId)) return;
    const pt = client(event);
    if (event.type === "pointerup" || event.type === "pointermove") g.free = snapsFreely(event);
    if (event.type === "pointerup") finish(pt, event.timeStamp);
    else if (event.type !== "pointermove") finish();
    else {
      if (g.viewId && !(event.buttons & 4)) return finish();
      if (g.pointerId === undefined) {
        event.currentTarget.setPointerCapture?.(event.pointerId);
        g.handle = event.currentTarget;
        g.pointerId = event.pointerId;
      }
      addSample(g.samples, { ...pt, at: event.timeStamp });
      applyPreview(g, pt);
    }
  }

  function zoomWheel(delta: number, point: Point) {
    change(
      zoomAt(shown.current, local(point), Math.exp(-Math.max(-250, Math.min(delta, 250)) * 0.0018)),
    );
  }

  const wheel = useEffectEvent((event: WheelEvent) => {
    if (expandedId || !active() || event.defaultPrevented || !(event.target instanceof Element))
      return;
    if (peek.shown()) return event.preventDefault();
    if (event.target.closest(".cv-draw") && !onDrawing(event.target)) return;
    const modified = event.ctrlKey || event.metaKey;
    if (event.target.closest('[role="menu"]') || (!modified && event.target.closest(".cv-body")))
      return;
    // A pinch zooms. A wheel zooms when Scroll wheel zoom is on. A swipe pans,
    // and so does the rest of a gesture once it looks like a swipe, so a
    // swipe that wanders off vertical never switches between the two.
    let zoom = modified;
    if (!modified && !event.shiftKey) {
      const last = wheelGesture.current;
      const continues = last !== null && event.timeStamp - last.at < WHEEL_GESTURE_GAP_MS;
      zoom = (continues ? last.zoom : props.wheelZoom !== false) && notched(event);
      wheelGesture.current = { at: event.timeStamp, zoom };
    }
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect().height : 1;
    const dy = event.deltaY * unit;
    if (zoom) return zoomWheel(dy, client(event));
    const horizontal = event.shiftKey && !event.deltaX;
    const c = shown.current;
    change({
      ...c,
      x: c.x - (horizontal ? dy : event.deltaX * unit),
      y: c.y - (horizontal ? 0 : dy),
    });
  });

  const guest = useEffectEvent((event: AppViewEvent | BrowserViewEvent) => {
    if (event.kind !== "canvas-input" || !active()) return;
    const { viewId, placementId, phase } = event;
    const card = stage.current
      ?.querySelector(`webview[data-cv-view="${viewId}"]`)
      ?.closest<HTMLElement>(".cv-card");
    if (card?.dataset.cvId !== placementId || card.inert || peek.shown()) return;
    // Scrolling or typing in a page never leaves a glide halfway, such as one showing an agent's new widget.
    if (phase === "stop") return haltFlick();
    if (motion.current?.saved || (phase !== "move" && phase !== "end" && phase !== "zoom")) halt();
    if (phase === "focus") {
      setPicked(NONE);
      if (placementId !== activeId) props.onFocus(placementId);
    } else if (phase === "heading")
      card.querySelector<HTMLElement>(".cv-grip")?.focus({ preventScroll: true });
    else if (phase === "cancel") {
      if (!escape()) props.onExitFocus?.();
    } else if (!expandedId) {
      const g = gesture.current;
      if (!g && phase === "zoom") zoomWheel(event.delta, event);
      if (!g && phase === "start") {
        stage.current?.focus({ preventScroll: true });
        begin({
          start: event,
          at: event,
          free: false,
          camera: shown.current,
          samples: [],
          viewId,
          panOrigin: placementId,
        });
      }
      if (g?.viewId === viewId && phase === "move") {
        addSample(g.samples, { x: event.x, y: event.y, at: performance.now() });
        applyPreview(g, event);
      }
      if (g?.viewId === viewId && phase === "end") finish(event);
    }
  });
  const interruptFlick = useEffectEvent((event: Event) => {
    // Holding Space for the hand repeats its key.
    if (event instanceof globalThis.KeyboardEvent && event.repeat && !motion.current?.saved) return;
    if (event.type === "pointerdown")
      caught.current = [caught.current[1], !!motion.current?.course.flick];
    haltFlick();
  });
  const cancel = useEffectEvent((event: Event) => {
    interruptFlick(event);
    finish();
    setHand(false);
    passage.current = null;
    setDrop(null);
  });

  const onPaper = (target: EventTarget | null) =>
    (target === stage.current ||
      target === plane.current ||
      target === document.body ||
      target === document.documentElement ||
      target === window) &&
    !expandedId &&
    !gesture.current &&
    !peek.shown() &&
    !hand &&
    !props.ink?.active &&
    active();

  const paste = useEffectEvent((event: ClipboardEvent) => {
    if (!props.onPaste || !event.clipboardData || event.defaultPrevented || !onPaper(event.target))
      return;
    const files = Array.from(event.clipboardData.files);
    const text = event.clipboardData.getData("text/plain");
    if (!files.length && !text.trim()) return;
    event.preventDefault();
    // Only use the HTML flavor as a source hint. Never load its markup or formulas.
    const spreadsheet =
      /data-sheets-|google-sheets-html-origin|urn:schemas-microsoft-com:office:excel|mso-number-format/i.test(
        event.clipboardData.getData("text/html"),
      );
    const click = paperClick.current;
    props.onPaste(
      text,
      files,
      spreadsheet,
      click?.camera === shown.current ? click.point : undefined,
    );
  });

  const shortcut = useEffectEvent((event: globalThis.KeyboardEvent) => {
    const g = gesture.current;
    const free = snapsFreely(event);
    if (g?.placement && g.free !== free) {
      g.free = free;
      applyPreview(g, g.at);
    }
    if (event.type === "keyup") {
      if (event.code === "Space") setHand(false);
      return;
    }
    if (
      event.defaultPrevented ||
      event.isComposing ||
      !active() ||
      isTypingAhead() ||
      event.altKey ||
      gesture.current
    )
      return;
    const target = event.target;
    const grip = target instanceof HTMLElement && target.matches(".cv-grip");
    const paper = target === document.body || target === window || target === stage.current;
    if (!paper && !grip && !canvasHears(target)) return;
    // An empty desk has no widgets to peek at. Give even "z" to the new note.
    // Buttons, editors, drawing mode and commands keep their keyboard behavior.
    if (
      props.onFirstLetter &&
      paper &&
      !event.ctrlKey &&
      !event.metaKey &&
      !document.hidden &&
      !isComposingKey(event) &&
      !placements.length &&
      !hand &&
      !props.ink?.active &&
      !event.repeat &&
      event.key.trim() &&
      [...event.key].length === 1 &&
      !(event.shiftKey && (event.code === "Digit1" || event.code === "Digit2"))
    ) {
      event.preventDefault();
      props.onFirstLetter(event.key);
      return;
    }
    if (expandedId) return;
    const selects = !!props.onMove && !props.ink?.active;
    if (snapsFreely(event) && !event.shiftKey && event.key.toLowerCase() === "a" && selects) {
      setPicked(new Set(placements.filter((p) => movable(p.id)).map((p) => p.id)));
      if (!grip) stage.current?.focus({ preventScroll: true });
      return event.preventDefault();
    }
    if (event.ctrlKey || event.metaKey) return;
    if (event.key === "Delete" || event.key === "Backspace") {
      const ids = selection.map((p) => p.id);
      if (!ids.length || !props.onRemove) {
        const on = grip && target.closest<HTMLElement>(".cv-card")?.dataset.cvId;
        if (!event.repeat) refuseWidgets(ids.length ? ids : on ? [on] : []);
        return;
      }
      props.onRemove(ids, "key");
      // The widget that had focus may be gone.
      stage.current?.focus({ preventScroll: true });
    } else if (!paper && !grip) return;
    else if (event.key.toLowerCase() === "z" && !event.shiftKey) {
      if (event.repeat || hand || props.ink?.active) return;
      peek.press(event);
    } else if (event.code === "Space") setHand(true);
    else if (event.shiftKey && event.code === "Digit1") fit();
    else if (event.shiftKey && event.code === "Digit2") {
      if (!fitSelection()) return;
    } else return;
    event.preventDefault();
  });

  // With nothing focused, the shell would hear Escape first and leave Focus mode.
  const deselect = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      !canvasHears(event.target) ||
      (event.target as Element).matches("[aria-expanded=true]") ||
      (!selection.length && !fileAtHand) ||
      !active()
    )
      return;
    // Leaving a peek keeps the selection.
    if (gesture.current || expandedId || peek.shown()) return;
    escape();
    event.preventDefault();
  });

  useEffect(() => {
    const root = stage.current!;
    const invalidateRect = () => {
      cachedRect.current = null;
    };
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(invalidateRect) : null;
    observer?.observe(root);
    const inputs = ["pointerdown", "wheel", "keydown"] as const;
    for (const type of inputs)
      window.addEventListener(type, interruptFlick, { capture: true, passive: true });
    window.addEventListener("resize", invalidateRect);
    window.addEventListener("keydown", deselect, true);
    window.addEventListener("keydown", shortcut);
    window.addEventListener("keyup", shortcut);
    window.addEventListener("paste", paste);
    // Over the drawing, the stage takes the wheel before the editor does.
    const drawingWheel = (event: WheelEvent) => {
      if (!onDrawing(event.target)) return;
      wheel(event);
      event.stopPropagation();
    };
    root.addEventListener("wheel", drawingWheel, { passive: false, capture: true });
    root.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("blur", cancel);
    const unsubscribe = window.dohcDesktop?.onAppViewEvent?.(guest);
    const unsubscribePages = window.dohcDesktop?.onBrowserViewEvent?.(guest);
    return () => {
      observer?.disconnect();
      for (const type of inputs) window.removeEventListener(type, interruptFlick, true);
      window.removeEventListener("resize", invalidateRect);
      window.removeEventListener("keydown", deselect, true);
      window.removeEventListener("keydown", shortcut);
      window.removeEventListener("keyup", shortcut);
      window.removeEventListener("paste", paste);
      root.removeEventListener("wheel", drawingWheel, true);
      root.removeEventListener("wheel", wheel);
      window.removeEventListener("blur", cancel);
      unsubscribe?.();
      unsubscribePages?.();
    };
  }, []);

  function focusCard(id: string, target: HTMLElement) {
    if (gesture.current || !target.matches(".cv-grip, :focus-visible") || !active()) return;
    if (activeId !== id) props.onFocus(id);
    if (expandedId || !target.matches(".cv-grip, .cv-head > button, .cv-settings")) return;
    // Measure where the camera and the widget are going. The pending frame puts back what's on screen
    // before anyone sees it.
    if (frame.current !== null) paint(live.current);
    const area = rect();
    const ahead = cardMotion.ahead(id);
    const b = target.getBoundingClientRect();
    if (!b.width || !b.height) return;
    b.x += ahead.x * live.current.zoom;
    b.y += ahead.y * live.current.zoom;
    const dx = Math.max(area.left + 16 - b.left, Math.min(0, area.right - 16 - b.right));
    const floor = area.bottom - footerRoom(area.width, props.tabs) - 8;
    const dy = Math.max(area.top + 64 - b.top, Math.min(0, floor - b.bottom));
    const c = live.current;
    if (dx || dy) glideTo({ ...c, x: c.x + dx, y: c.y + dy });
  }

  function key(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      !active() ||
      !event.currentTarget.contains(event.target as Node)
    )
      return;
    const target = event.target as HTMLElement;
    if (ctx && !copy && event.shiftKey && onPaper(stage.current)) {
      const selected = keyboardPassage(event.nativeEvent, placements);
      if (selected) {
        event.preventDefault();
        event.stopPropagation();
        const { x, y, width } = selected.note.bounds;
        stage.current?.focus({ preventScroll: true });
        setCopy({ ...selected, at: { x: x + width + 20, y }, epoch: ctx.versionEpoch });
        return;
      }
    }
    if (event.key === "Escape") {
      if (target.closest(".cv-held-file")) {
        releaseFile();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (target.closest(".cv-selection")) stage.current?.focus({ preventScroll: true });
      if (escape()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    const action = event.shiftKey ? askAction.current : newCanvasAction.current;
    if (
      event.key === "Enter" &&
      snapsFreely(event) &&
      !event.altKey &&
      (target === stage.current || target.matches(".cv-grip[aria-current=true]")) &&
      action &&
      !peek.shown() &&
      !isTypingAhead()
    ) {
      event.preventDefault();
      if (!event.repeat) action.click();
      return;
    }
    if (
      event.key === "Enter" &&
      !event.repeat &&
      !event.ctrlKey &&
      !event.metaKey &&
      !gesture.current &&
      target.matches(".cv-grip")
    ) {
      const id = target.closest<HTMLElement>(".cv-card")?.dataset.cvId;
      if (id && event.shiftKey && props.onMove && !expandedId && !movable(id)) refuseWidgets([id]);
      else if (id && event.shiftKey && !expandedId && movable(id)) toggle(id);
      else if (id) props.onExpand(id);
      event.preventDefault();
      return;
    }
    const dir = directions[event.key];
    const id = target.closest<HTMLElement>(".cv-card")?.dataset.cvId;
    // A widget that fills the canvas stays where it is.
    if (
      expandedId &&
      id === expandedId &&
      (dir || event.key === "Delete" || event.key === "Backspace") &&
      !event.repeat &&
      !event.ctrlKey &&
      !event.metaKey &&
      !gesture.current &&
      !isTypingAhead() &&
      target.matches(".cv-grip")
    )
      refuseWidgets([expandedId]);
    if (
      expandedId ||
      gesture.current ||
      isTypingAhead() ||
      event.ctrlKey ||
      event.metaKey ||
      (target !== stage.current && !target.matches(".cv-grip"))
    )
      return;
    const p = placements.find((item) => item.id === id);
    if (dir) {
      const [x, y] = dir;
      const step = event.shiftKey ? 1 : 8;
      const edge = event.altKey ? "se" : undefined;
      // The selection moves together, whichever title bar has focus. Only one widget resizes at a time.
      const together = edge ? [] : selection;
      const cards = together.length ? together : p && movable(p.id) ? [p] : [];
      if (cards.length)
        move(
          cards.map(({ id, bounds }) => ({
            id,
            from: bounds,
            to: adjust(bounds, edge, x * step, y * step),
          })),
          "key",
        );
      else if (!p) {
        const c = shown.current;
        change({ ...c, x: c.x - x * 48, y: c.y - y * 48 });
      } else if (!event.repeat) refuseWidgets([p.id]);
    } else if (event.key === "+" || event.key === "=") zoomBy(1.2);
    else if (event.key === "-") zoomBy(1 / 1.2);
    else if (event.key === "0") reset();
    else if (event.key === "1") fit();
    else return;
    event.preventDefault();
  }

  function files(event: DragEvent<HTMLDivElement>) {
    if (event.type === "drop") setDrop(null);
    const onDropFiles = props.onDropFiles;
    if (
      !onDropFiles ||
      expandedId ||
      gesture.current ||
      event.defaultPrevented ||
      !active() ||
      !event.currentTarget.contains(event.target as Node) ||
      (event.target as Element).closest(
        "[data-canvas-room], webview, [data-cv-kind=app] .cv-body, [data-cv-kind=browser] .cv-body",
      ) ||
      !event.dataTransfer.types.includes("Files")
    ) {
      setDrop(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    const at = local(client(event));
    if (event.type !== "drop") return setDrop(at);
    const list = Array.from(event.dataTransfer.files);
    if (list.length) onDropFiles(list, world(shown.current, at));
  }

  // While someone draws, a picture dropped on the drawing joins it. Any other
  // file lands on the canvas, as it does at any other time.
  function drawingFiles(event: DragEvent<HTMLDivElement>) {
    const draw = (event.target as Element).closest(".cv-draw");
    if (!draw || !event.dataTransfer.types.includes("Files")) return;
    const dropped = Array.from(event.dataTransfer.items).filter((item) => item.kind === "file");
    const pictures = dropped.length > 0 && dropped.every((item) => item.type.startsWith("image/"));
    if (!draw.matches("[data-on]") || !pictures) {
      files(event);
      event.stopPropagation();
    } else if (event.type === "drop" && !event.shiftKey) {
      // Excalidraw opens a picture that carries its own drawing in place of this
      // one. With Shift it adds those marks here instead.
      event.preventDefault();
      event.stopPropagation();
      const { clientX, clientY, dataTransfer } = event;
      event.target.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          shiftKey: true,
          clientX,
          clientY,
          dataTransfer,
        }),
      );
    }
  }
  function paperFiles(event: DragEvent<HTMLDivElement>) {
    const drag = passage.current;
    if (
      ctx &&
      !copy &&
      drag &&
      event.nativeEvent.isTrusted &&
      !event.defaultPrevented &&
      (event.target === stage.current || event.target === plane.current) &&
      onPaper(event.target) &&
      !drag.view.isDestroyed &&
      drag.view.editable &&
      drag.view.state.doc === drag.selection.$from.doc &&
      stillHere(drag.note, placements) &&
      event.dataTransfer.types.includes(drag.marker) &&
      !event.dataTransfer.types.includes("Files")
    ) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      const at = local(client(event));
      if (event.type !== "drop") return setDrop({ ...at, passage: true });
      passage.current = null;
      setDrop(null);
      stage.current?.focus({ preventScroll: true });
      const { note, selection } = drag;
      setCopy({ note, selection, at: world(shown.current, at), epoch: ctx.versionEpoch });
      return;
    }
    if (!(event.target as Element).closest(".cv-draw")) files(event);
  }

  const { placedFiles, pickLabels, hasList } = useMemo(() => {
    const placedFiles = props.onUseFiles ? placements.filter(isPlacedFile) : [];
    const pickLabels = new Map<string, string>();
    for (const { id, source } of placedFiles) {
      const detail = props.compareDetails?.get(source.path);
      pickLabels.set(id, [fileDisplayName(source.path), detail].filter(Boolean).join(" · "));
    }
    return { placedFiles, pickLabels, hasList: placements.some((p) => p.source?.kind === "table") };
  }, [placements, props.onUseFiles, props.compareDetails]);
  const boardFiles = picked.size ? placedFiles.filter((p) => isSelected(p.id)) : placedFiles;
  const chooseFiles = (action: "board" | "copy") => {
    if (!active() || gesture.current || peek.shown()) return;
    props.onUseFiles?.(action, inCanvasOrder(boardFiles));
    setPicked(NONE);
  };
  const surface = (
    <div
      className="cv-stage"
      ref={stage}
      role="region"
      aria-label="Canvas"
      tabIndex={0}
      data-cv-hand={hand ? "" : undefined}
      data-cv-panning={gestureKind?.kind === "pan" ? "" : undefined}
      data-cv-dragging={gestureKind ? "" : undefined}
      data-cv-has-expanded={expandedId ? "" : undefined}
      data-cv-ink-active={props.ink?.active ? "" : undefined}
      onPointerDownCapture={press}
      onPointerMoveCapture={track}
      onPointerUpCapture={track}
      onPointerCancel={track}
      onLostPointerCapture={track}
      onKeyDown={key}
      onDoubleClick={(event) => {
        if (
          event.button !== 0 ||
          event.shiftKey ||
          event.defaultPrevented ||
          travel.current > CLICK_PX ||
          caught.current.includes(true) ||
          !onPaper(event.target)
        )
          return;
        props.onNewNote?.(world(shown.current, local(client(event))));
      }}
      onDragStartCapture={(event) => {
        passage.current = null;
        if (
          ctx &&
          !copy &&
          onPaper(stage.current) &&
          event.currentTarget.contains(event.target as Node)
        )
          startPassage(event.nativeEvent, placements, (drag) => {
            passage.current = drag;
          });
      }}
      onDragEndCapture={() => {
        passage.current = null;
        setDrop(null);
      }}
      onDragOverCapture={drawingFiles}
      onDropCapture={drawingFiles}
      onDragOver={paperFiles}
      onDrop={paperFiles}
      onDragLeave={(event) => {
        if (
          !(
            event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
          )
        )
          setDrop(null);
      }}
    >
      {props.background}
      {copy && ctx && (
        <Suspense fallback={null}>
          <CopyPassage ctx={ctx} copy={copy} done={() => setCopy(undefined)} />
        </Suspense>
      )}
      <div className="cv-peek-label cv-glass" ref={peekLabel} aria-hidden />
      {fileAtHand && heldCard && ctx && (
        <DragFileCopy
          ctx={ctx}
          input={fileAtHand.input}
          onRelease={releaseFile}
          onClick={() => {
            setFileAtHand(undefined);
            head(heldCard.id)
              ?.querySelector<HTMLElement>(".cv-grip")
              ?.focus({ preventScroll: true });
            glideTo(fitCamera(rect(), [heldCard], 1, props.tabs));
          }}
        />
      )}
      {(props.onTidy || props.onNewCanvas || (props.onAskInRoom && selection.some(roomLink))) &&
        selection.length > 0 &&
        !gestureKind && (
          <SelectionCanvas
            key={selection.map((p) => p.id).join(",")}
            onFit={() => {
              stage.current?.focus({ preventScroll: true });
              fitSelection();
            }}
            onTidy={
              props.onTidy &&
              ((ids) => {
                stage.current?.focus({ preventScroll: true });
                props.onTidy?.(ids);
              })
            }
            action={newCanvasAction}
            askAction={askAction}
            onAsk={props.onAskInRoom && askInRoom}
            selected={selection}
            onCopy={
              props.onUseFiles && selection.every(canPack) ? () => chooseFiles("copy") : undefined
            }
            onCompare={
              props.onCompare && canCompare(selection)
                ? () => props.onCompare?.(selection)
                : undefined
            }
            camera={cameraLink}
            ink={!!props.ink}
            onCreate={
              props.onNewCanvas &&
              ((ids) => {
                if (active() && !gesture.current && !peek.shown()) props.onNewCanvas?.(ids);
              })
            }
          />
        )}
      <div className="cv-plane" ref={plane}>
        {contents.map(({ p, body, title }) => {
          const expanded = expandedId === p.id;
          const dragFile = fileDragTarget(ctx, p);
          const b = p.bounds;
          const actions: MenuEntry[] = [];
          if (props.onTryNote && canTakeNotes([p]))
            actions.push({
              id: "try-note",
              label: "Try another version",
              icon: <CopyPlus size={15} />,
              onSelect: () => props.onTryNote?.(p),
            });
          const link = roomLink(p);
          if (link && props.onAskInRoom)
            actions.push({
              id: "ask-in-room",
              label: "Ask in Room",
              icon: <MessageCirclePlus size={15} />,
              onSelect: () => askInRoom([link]),
            });
          if (p.source?.kind === "app" && props.onAppAccess) {
            const { path: appRoot, versionId } = p.source;
            actions.push({
              id: "access",
              label: "App access",
              icon: <ShieldCheck size={15} />,
              onSelect: () => props.onAppAccess?.(appRoot, versionId),
            });
          }
          if (p.source?.kind === "app" && isMain(p.source.versionId) && props.onPublish) {
            const appRoot = p.source.path;
            actions.push({
              id: "publish",
              label: "Publish app",
              icon: <Globe size={15} />,
              onSelect: () => props.onPublish?.(appRoot),
            });
          }
          if (p.source?.kind === "app" && props.onShowRecords)
            actions.push({
              id: "tables",
              label: "Connected lists",
              icon: <Table2 size={15} />,
              onSelect: () => props.onShowRecords?.(p.id),
            });
          if (p.source?.kind === "room" && props.onRoomSettings)
            actions.push({
              id: "agents",
              label: "Agent settings",
              icon: <Bot size={15} />,
              onSelect: props.onRoomSettings,
            });
          const source = p.source;
          // An unavailable widget has no kind to size to until its source opens again.
          const { onRemove } = props;
          const onMove = movable(p.id) ? props.onMove : undefined;
          const size = source && widgetSize(source);
          if (!expanded && size && onMove && (b.width !== size.width || b.height !== size.height))
            actions.push({
              id: "reset",
              label: "Reset size",
              icon: <RotateCcw size={15} />,
              onSelect: () => void onMove([{ id: p.id, from: b, to: { ...b, ...size } }], "resize"),
            });
          if (onRemove && actions.length) actions.push("separator");
          if (onRemove)
            actions.push({
              id: "remove",
              label: "Remove from canvas",
              icon: <X size={15} />,
              onSelect: () => onRemove([p.id]),
            });
          return (
            <article
              key={p.id}
              ref={(el) => {
                if (el) cardElements.current.set(p.id, el);
                else cardElements.current.delete(p.id);
              }}
              className="cv-card"
              data-cv-id={p.id}
              data-cv-kind={
                p.privateThread
                  ? "thread"
                  : p.decision
                    ? "decision"
                    : (p.source?.kind ?? "unavailable")
              }
              aria-labelledby={`cv-title-${p.id}`}
              aria-description={
                ctx && canTakeNotes([p])
                  ? `Drag text or a block onto the canvas to copy it to a new note. For selected text, press ${window.dohcDesktop?.platform === "darwin" ? "Command" : "Control"} plus Shift plus C.`
                  : undefined
              }
              tabIndex={-1}
              inert={!!expandedId && !expanded}
              data-cv-expanded={expanded ? "" : undefined}
              data-cv-active={activeId === p.id ? "" : undefined}
              data-cv-selected={isSelected(p.id) ? "" : undefined}
              data-cv-pan-origin={
                gestureKind?.kind === "pan" && gestureKind.origin === p.id ? "" : undefined
              }
              data-cv-lift={
                gestureKind?.kind === "card" && gestureKind.ids.has(p.id) ? "" : undefined
              }
              onFocusCapture={(event) => focusCard(p.id, event.target)}
              style={
                expanded
                  ? {}
                  : {
                      transform: `translate(${b.x}px, ${b.y}px)`,
                      width: b.width,
                      height: b.height,
                      zIndex: p.z,
                    }
              }
            >
              <WidgetFrame
                actions={actions}
                alsoOn={props.alsoOn && (() => props.alsoOn!(p.id))}
                compareWith={
                  props.onCompare && p.source?.kind === "file" ? () => compareWith(p) : undefined
                }
                title={
                  <>
                    {(p.privateThread || p.decision || p.source?.kind === "room") && (
                      <QuestionPin id={p.id} />
                    )}
                    <div
                      className="cv-grip"
                      tabIndex={0}
                      role="group"
                      aria-labelledby={`cv-title-${p.id}`}
                      aria-current={isSelected(p.id) || undefined}
                      title={
                        expanded
                          ? "Double-click to restore"
                          : onMove && (props.onNewCanvas || props.onAskInRoom)
                            ? "Shift-click to select · Double-click to expand"
                            : "Double-click to expand"
                      }
                      aria-description={
                        expanded
                          ? "Double-click or press Enter to restore"
                          : onMove
                            ? "Drag or use arrow keys to move. Alt plus arrow keys to resize. Shift plus Enter to select. Double-click or press Enter to expand."
                            : "Double-click or press Enter to expand"
                      }
                      onDoubleClick={(event) => {
                        // Shift and a click selects.
                        if (event.shiftKey && onMove && !expanded) return;
                        // Without moving, a grip press starts no gesture, so travel is the last pan's.
                        if (expanded || !onMove || travel.current <= CLICK_PX) props.onExpand(p.id);
                      }}
                    >
                      <div className="cv-title" id={`cv-title-${p.id}`}>
                        {title}
                      </div>
                    </div>
                    {!expanded && movable(p.id) && pickLabels.has(p.id) && (
                      <button
                        type="button"
                        className="cv-pick-file"
                        aria-label={"Select " + pickLabels.get(p.id)}
                        aria-pressed={isSelected(p.id)}
                        title={isSelected(p.id) ? "Deselect file" : "Select files to use together"}
                        onClick={() => toggle(p.id)}
                      >
                        {isSelected(p.id) ? <CircleCheck size={17} /> : <Circle size={16} />}
                      </button>
                    )}
                    {ctx && dragFile && (
                      <DragFileCopy
                        ctx={ctx}
                        input={dragFile}
                        held={heldCard === p}
                        onClick={() => {
                          setFileAtHand(
                            heldCard === p
                              ? undefined
                              : { input: dragFile, epoch: ctx.versionEpoch },
                          );
                        }}
                      />
                    )}
                  </>
                }
                onRestore={expanded ? () => props.onExpand(p.id) : undefined}
              >
                <ToastClearanceEnabled value={expanded}>
                  <ErrorBoundary
                    scope="widget"
                    resetKeys={[p.source?.kind, p.source && "path" in p.source && p.source.path]}
                    recoveryMessage="The rest of the canvas keeps working."
                  >
                    {body}
                  </ErrorBoundary>
                </ToastClearanceEnabled>
              </WidgetFrame>
              <AgentLight
                id={p.id}
                source={p.source}
                privateThread={p.privateThread}
                zoom={expanded ? 1 : camera.zoom}
              />
              {seen && (
                <ChangeGlow
                  seen={seen}
                  id={p.seenAs ?? p.id}
                  source={p.source}
                  open={props.visible !== false && (!expandedId || expanded)}
                />
              )}
              {!expanded &&
                onMove &&
                edges.map((edge) => (
                  <div
                    key={edge}
                    className="cv-edge"
                    data-cv-edge={edge}
                    aria-hidden
                    style={{ cursor: edge + "-resize" }}
                  />
                ))}
            </article>
          );
        })}
      </div>
      {props.ink && (
        // Leaving Draw shows the marks again when only its editor failed.
        <ErrorBoundary
          scope="drawing"
          resetKeys={[props.ink.ctx.versionEpoch, props.ink.active]}
          fallback={(_card, retry) => <InkFailed {...props.ink!} retry={retry} />}
        >
          <InkOverlay
            ink={props.ink}
            boundsRef={drawingBounds}
            camera={cameraLink}
            placements={inkPlacements}
            subscribeDraft={subscribeCardDraft}
            getDrafts={getDrafts}
          />
        </ErrorBoundary>
      )}
      {!expandedId && !props.ink?.active && <QuestionEdges camera={cameraLink} tabs={props.tabs} />}
      {props.onMove &&
        (["x", "y"] as const).map((axis) => (
          <div
            key={axis}
            ref={(el) => {
              guideElements.current[axis] = el;
            }}
            className="cv-guide"
            data-cv-guide={axis}
            aria-hidden
            hidden
          />
        ))}
      {props.onMove && <div ref={boxElement} className="cv-box" aria-hidden hidden />}
      {drop && (
        <div className="cv-drop" style={{ left: drop.x, top: drop.y }}>
          <span
            style={{
              left: drop.x > rect().width / 2 ? "auto" : 14,
              right: drop.x > rect().width / 2 ? 14 : "auto",
              top: drop.y > rect().height / 2 ? -52 : 14,
            }}
          >
            <FilePlus2 size={16} />
            {drop.passage ? (
              <>
                Copy text to new note
                <kbd>{window.dohcDesktop?.platform === "darwin" ? "⇧⌘C" : "Ctrl+Shift+C"}</kbd>
              </>
            ) : (
              (props.dropLabel ?? "Add to canvas")
            )}
          </span>
        </div>
      )}
    </div>
  );
  return (
    <PortalOverlays.Provider value>
      <CanvasVisible.Provider value={props.visible !== false}>
        <CanvasReadableProvider camera={cameraLink} zoom={zoomToRead} cards={placements.length}>
          {surface}
          {props.boardSlot &&
            props.onUseFiles &&
            boardFiles.length > 0 &&
            createPortal(
              <button
                type="button"
                className="cv-btn cv-board-start"
                data-quiet={hasList && !picked.size ? "" : undefined}
                aria-label="Make a board"
                title={`Make a board from ${boardFiles.length} ${picked.size ? "selected " : ""}${boardFiles.length === 1 ? "file" : "files"} or their checklists`}
                onPointerEnter={() => void LazyCanvasMakeBoard.preload()}
                onFocus={() => void LazyCanvasMakeBoard.preload()}
                onClick={() => chooseFiles("board")}
              >
                <Columns3 size={16} />
                <span>Make a board</span>
                <small>{boardFiles.length}</small>
              </button>,
              props.boardSlot,
            )}
        </CanvasReadableProvider>
      </CanvasVisible.Provider>
    </PortalOverlays.Provider>
  );
}

// Wrap as a memoized shell around the FunctionComponent inner body:
// React 19's SimpleMemoComponent fiber does not refresh useEffectEvent
// payloads on update, whereas a FunctionComponent child does.
export const CanvasStage = memo(function CanvasStage(props: Props) {
  return <CanvasStageInner {...props} />;
});
