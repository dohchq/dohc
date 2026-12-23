import {
  ArrowUpRight,
  Check,
  Circle,
  Eraser,
  MessageCircle,
  PenLine,
  Redo2,
  Scan,
  Square,
  Type,
  Undo2,
  X,
} from "lucide-react";
import {
  memo,
  useId,
  useEffectEvent,
  useRef,
  useMemo,
  useLayoutEffect,
  useSyncExternalStore,
  useState,
  type PointerEvent,
  type RefObject,
} from "react";
import { isWorkCard, type Layout } from "../../canvasLayout";
import * as Y from "yjs";
import { exportPortableScene } from "@dohc/excalidraw-scene";
import { inkPath } from "../../canvasFolder";
import { addChatFiles } from "../workbench/chatAttachments";
import { useRequestSequence } from "../useRequestSequence";
import { drawingPalette } from "../tokens";
import { registerCanvasHand } from "../excalidrawFonts";
import { bridge } from "../bridge";
import { useEngineDoc } from "../collab/useEngineDoc";
import { appendDrawingDraft } from "./CanvasRoom";
import type { Bounds, CanvasContext, Placement, Point } from "./types";
import {
  bounds,
  createMark,
  inkScene,
  intersects,
  liveInk,
  snap,
  type InkTool,
  type Mark,
} from "./canvasInk";
import { inkBounds, inkPathData, selectionImage } from "./inkGeometry";
import "./ink.css";

export type InkProps = {
  ctx: CanvasContext;
  active: boolean;
  exists: boolean;
  canAsk: boolean;
  onReady: () => void;
  close: () => void;
  cards: Layout["cards"];
};
type Props = InkProps & {
  placements: readonly Placement[];
  boundsRef: RefObject<Bounds | undefined>;
  // Placements are on their way to where they were already drawn once.
  sliding?: boolean;
};
const tools = {
  Pen: PenLine,
  Arrow: ArrowUpRight,
  Rectangle: Square,
  Ellipse: Circle,
  Text: Type,
  Erase: Eraser,
  Select: Scan,
};
const { inks, fills } = drawingPalette;
const colors = Object.entries(inks);
const empty = () => () => {};
const safe = (color: string | undefined) =>
  color && /^#[a-f0-9]{6}$/i.test(color) ? color : undefined;

// One hatch tile per fill color, shared by every filled mark on this drawing.
// It uses userSpaceOnUse, so each mark still tiles it in its own coordinates.
const hatchId = (prefix: string, fill: string) => prefix + "h" + fill.slice(1);
function Hatches({ prefix, marks }: { prefix: string; marks: readonly Mark[] }) {
  const used = new Set<string>();
  for (const m of marks) {
    const fill = m.type === "text" ? undefined : safe(m.backgroundColor);
    if (fill) used.add(fill.toLowerCase());
  }
  if (!used.size) return null;
  return (
    <defs>
      {[...used].map((fill) => (
        <pattern
          key={fill}
          id={hatchId(prefix, fill)}
          width="5"
          height="5"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(34)"
        >
          <rect width="2.6" height="5" fill={fill} />
        </pattern>
      ))}
    </defs>
  );
}

const Shape = memo(function Shape({ m, hatch, hit }: { m: Mark; hatch: string; hit: boolean }) {
  const uid = useId();
  const { x, y, width, height } = m.localBox;
  const d = inkPathData(m.type, m.localBox, m.points);
  const fill = safe(m.backgroundColor);
  const color = safe(m.strokeColor) ?? inks.Graphite;
  const radius = Math.min(height / 4, width / 4, 15);
  return (
    <g
      data-suggestion={m.proposal || undefined}
      data-mark={m.id}
      data-ink={color}
      color={color}
      transform={
        m.angle
          ? `rotate(${(m.angle * 180) / Math.PI} ${x + width / 2} ${y + height / 2})`
          : undefined
      }
      strokeDasharray={m.proposal || m.detached ? "6 6" : undefined}
    >
      {m.type === "text" ? (
        <text x={x} y={y + 20} fill="currentColor" stroke="none" className="cv-ink-label">
          {m.text?.split("\n").map((line, i) => (
            <tspan x={x} dy={i ? 25 : 0} key={i}>
              {line}
            </tspan>
          ))}
        </text>
      ) : (
        <>
          {fill && (
            <>
              <defs>
                <clipPath id={uid}>
                  <path d={d} />
                </clipPath>
              </defs>
              <path d={d} stroke="none" fill={fill} opacity={0.31} />
              <g clipPath={`url(#${uid})`}>
                <path
                  d={
                    d +
                    " " +
                    inkPathData(
                      m.type,
                      { x: x - radius * 0.55, y: y - radius * 0.55, width, height },
                      m.points,
                    )
                  }
                  fill={`url(#${hatchId(hatch, fill.toLowerCase())})`}
                  stroke="none"
                  fillRule="evenodd"
                />
              </g>
            </>
          )}
          <path d={d} stroke="currentColor" />
          {/* Only Draw mode hits marks. Without it the surface ignores the pointer. */}
          {hit && (
            <path
              d={d}
              stroke="transparent"
              strokeWidth="14"
              className="cv-ink-hit"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {m.type === "arrow" && m.bind?.start && m.points[0] && (
            <circle cx={m.points[0].x} cy={m.points[0].y} r={5} fill="currentColor" />
          )}
        </>
      )}
    </g>
  );
});
// The committed marks. A stroke being drawn, a marquee or a tool change
// renders the layer around them without rendering them.
const InkMarks = memo(function InkMarks(props: {
  marks: readonly Mark[];
  batch: Mark["proposal"] | undefined;
  hatch: string;
  hit: boolean;
}) {
  const { marks, batch, hatch, hit } = props;
  return (
    <>
      <Hatches prefix={hatch} marks={marks} />
      {marks
        .filter((m) => !m.proposal || m.proposal === batch)
        .map((m) => (
          <Shape key={m.id} m={m} hatch={hatch} hit={hit} />
        ))}
    </>
  );
});
const noScene = () => undefined;

// The drawing reads only each widget's id, frame and whether its source opens.
function sameInkCards(a: readonly Placement[], b: readonly Placement[]) {
  return (
    a.length === b.length &&
    a.every((p, i) => {
      const q = b[i]!;
      return (
        p.id === q.id &&
        p.bounds.x === q.bounds.x &&
        p.bounds.y === q.bounds.y &&
        p.bounds.width === q.bounds.width &&
        p.bounds.height === q.bounds.height &&
        !p.source === !q.source
      );
    })
  );
}
// Retains the previous placements array while every widget's id, bounds and
// source presence are unchanged, so a canvas re-render doesn't rebuild every mark.
function useStableInkPlacements(placements: readonly Placement[]) {
  const stable = useRef(placements);
  if (stable.current !== placements && !sameInkCards(stable.current, placements))
    stable.current = placements;
  return stable.current;
}

export function CanvasInk(props: Props) {
  const { ctx, active, close, boundsRef, placements, cards, sliding } = props;
  const { folder, workspaceId } = ctx;
  useLayoutEffect(registerCanvasHand, []);
  const path = inkPath(folder);
  const [retryKey, retry] = useState(0);
  const [initial, setInitial] = useState<ReturnType<typeof liveInk>["undo"][number]>();
  const [creating, setCreating] = useState(false);
  const exists = props.exists || !!initial;
  const engine = useEngineDoc({
    workspaceId,
    path,
    kind: "scene",
    enabled: exists,
    retryKey,
    reopenKey: ctx.versionEpoch,
  });
  // Keep the first mark visible while History records the new file.
  const session = useMemo(
    () => engine.doc && liveInk(engine.doc, folder, initial),
    [engine.doc, folder, initial],
  );
  const scene = useSyncExternalStore(session?.subscribe ?? empty, session?.current ?? noScene);
  const inkCards = useStableInkPlacements(placements);
  const marks = useMemo(
    () => inkScene(scene ?? initial?.after ?? [], inkCards, folder),
    [scene, inkCards, folder, initial],
  );
  const writable =
    !creating &&
    !engine.changedOutside &&
    (!exists || (engine.engineMayEdit && !!session && engine.available));
  const unavailable = exists && !engine.opening && !engine.available && !engine.readOnlyReason;
  useLayoutEffect(() => {
    if (!initial || !unavailable || retryKey >= 4) return;
    const timer = window.setTimeout(() => retry((k) => k + 1), 250 * 2 ** retryKey);
    return () => window.clearTimeout(timer);
  }, [initial, unavailable, retryKey]);
  const creation = useRequestSequence([workspaceId, path, ctx.versionEpoch]);
  async function firstMark(mark: ReturnType<typeof createMark>) {
    const token = creation.next();
    setCreating(true);
    const doc = new Y.Doc();
    try {
      const draft = liveInk(doc, folder);
      draft.add(mark);
      await bridge().createWorkspaceFile({
        workspaceId,
        relativePath: path,
        initialText: exportPortableScene(doc),
        exclusive: true,
      });
      if (creation.isCurrent(token)) setInitial(draft.undo[0]);
    } catch (error) {
      if (creation.isCurrent(token)) ctx.report("Couldn’t save the first mark. Try again.", error);
    } finally {
      doc.destroy();
      if (creation.isCurrent(token)) {
        setCreating(false);
        ctx.refresh();
      }
    }
  }
  function add(mark: ReturnType<typeof createMark>) {
    if (session) session.add(mark);
    else if (!exists && !creating) void firstMark(mark);
  }
  const [tool, setTool] = useState<InkTool>("Pen");
  const [color, setColor] = useState<string>(inks.Graphite);
  const [fill, setFill] = useState(0);
  const labelEdit = useRef(0);
  const [label, setLabel] = useState<Point & { edit: number; containerId?: string; mark?: Mark }>();
  const [selected, setSelected] = useState<Bounds>();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Point[]>([]);
  const gesture = useRef<{ id: number; points: Point[] } | null>(null);
  const surface = useRef<SVGSVGElement>(null);
  const group = useRef<SVGGElement>(null);
  // The Pen stroke being drawn. Each move writes its path here and renders
  // nothing: only the stroke changes until the pointer lifts.
  const stroke = useRef<SVGPathElement>(null);
  function drawStroke(points: Point[] | null) {
    if (!points) stroke.current?.removeAttribute("d");
    else
      stroke.current?.setAttribute(
        "d",
        inkPathData("pen", bounds(points[0]!, points.at(-1)!), points),
      );
  }
  // Ink that mounts after a pan or zoom starts where the widgets already are.
  // The stage moves it from then on.
  useLayoutEffect(() => {
    const plane = surface.current
      ?.closest(".cv-stage")
      ?.querySelector<HTMLElement>(":scope > .cv-plane");
    if (plane && group.current) group.current.style.transform = plane.style.transform;
  }, []);
  const request = useRequestSequence([session, active, props.canAsk, ctx.channel.id]);
  const ready = useEffectEvent(props.onReady);
  useLayoutEffect(() => {
    // Fit to canvas frames where the drawing ends up, not where a slide has it.
    if (!sliding) boundsRef.current = inkBounds(marks.map((m) => m.box));
  }, [boundsRef, marks, sliding]);
  useLayoutEffect(
    () => () => {
      boundsRef.current = undefined;
    },
    [boundsRef],
  );
  useLayoutEffect(() => {
    if (session && !initial && session.current().length) ready();
  }, [session, initial]);
  useLayoutEffect(() => {
    gesture.current = null;
    drawStroke(null);
    setPreview([]);
    setSelected(undefined);
    setLabel(undefined);
    setBusy(false);
    if (active) surface.current?.closest<HTMLElement>(".cv-stage")?.focus({ preventScroll: true });
  }, [session, active]);
  const chosen = selected
    ? marks.filter(
        (m) =>
          !m.proposal &&
          m.box.x >= selected.x &&
          m.box.y >= selected.y &&
          m.box.x + m.box.width <= selected.x + selected.width &&
          m.box.y + m.box.height <= selected.y + selected.height,
      )
    : [];
  // Without a marquee, Ask in Room sends every non-proposal mark on the canvas.
  const sending = selected ? chosen : marks.filter((m) => !m.proposal);
  const batch = marks.find((m) => m.proposal)?.proposal;
  const proposals = batch ? marks.filter((m) => m.proposal === batch) : [];
  const reviewToken = useRequestSequence([session, writable]);
  function review(keep: boolean) {
    if (!session || !writable) return;
    attempt(() => {
      session.review(proposals, placements, keep);
      const step = session.undo.at(-1);
      const token = reviewToken.next();
      ctx.notice(keep ? "Kept the suggested marks." : "Dismissed the suggested marks.", () => {
        if (!reviewToken.isCurrent(token) || step !== session.undo.at(-1)) {
          ctx.report("The drawing changed. Open Draw to review its undo history.");
          return;
        }
        undo();
      });
    });
  }
  const zoom = () => Math.abs(group.current?.getScreenCTM()?.a ?? 1);
  function attempt(action: () => void) {
    try {
      action();
    } catch (error) {
      ctx.report("Couldn’t change the drawing.", error);
    }
  }
  function undo(redo = false) {
    if (writable && session)
      attempt(() =>
        redo
          ? session.reverse(session.redo, session.undo)
          : session.reverse(session.undo, session.redo),
      );
  }
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      document.querySelector('[aria-modal="true"]')
    )
      return;
    const target = event.target;
    if (
      !(target instanceof Element) ||
      !surface.current?.parentElement?.contains(target) ||
      target.closest("input,textarea,[contenteditable]")
    )
      return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (gesture.current) cancel();
      else if (selected) setSelected(undefined);
      else close();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      undo(event.shiftKey);
    }
  });
  useLayoutEffect(() => {
    if (!active) return;
    const key = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [active]);
  function point(e: PointerEvent<SVGSVGElement>) {
    const matrix = group.current?.getScreenCTM();
    if (!matrix) return;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
    return { x: p.x, y: p.y };
  }
  function finishLabel() {
    setLabel(undefined);
    surface.current?.closest<HTMLElement>(".cv-stage")?.focus({ preventScroll: true });
  }
  function down(e: PointerEvent<SVGSVGElement>) {
    if (
      !active ||
      !writable ||
      e.button !== 0 ||
      gesture.current ||
      busy ||
      e.target instanceof HTMLInputElement
    )
      return;
    e.preventDefault();
    const at = point(e);
    if (!at) return;
    setSelected(undefined);
    const id = (e.target as Element).closest("[data-mark]")?.getAttribute("data-mark");
    const mark = marks.find((m) => m.id === id);
    if (tool === "Text") {
      const edit = ++labelEdit.current;
      if (mark?.type === "text" && !mark.proposal) {
        setLabel({ ...at, edit, mark });
        return;
      }
      const bind =
        mark &&
        !mark.proposal &&
        ["rectangle", "ellipse", "arrow"].includes(mark.type) &&
        !marks.some((m) => m.containerId === id);
      setLabel({ ...at, edit, containerId: bind ? mark.id : undefined });
      return;
    }
    finishLabel();
    if (tool === "Erase") {
      if (mark && !mark.proposal && session) attempt(() => session.erase([mark]));
      return;
    }
    gesture.current = { id: e.pointerId, points: [at] };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function track(e: PointerEvent<SVGSVGElement>) {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId || !writable) return;
    const at = point(e);
    if (!at) return cancel();
    const last = g.points.at(-1)!;
    if (
      tool === "Pen" &&
      Math.hypot(at.x - last.x, at.y - last.y) * zoom() < 1.5 &&
      e.type === "pointermove"
    )
      return;
    if (tool === "Pen") g.points.push(at);
    else g.points = [g.points[0]!, at];
    const { points } = g;
    if (e.type === "pointermove") {
      if (tool === "Pen") drawStroke(points);
      else setPreview(points);
      return;
    }
    cancel();
    const b = bounds(points[0]!, at);
    if (tool === "Select") {
      setSelected(b);
      return;
    }
    if (tool !== "Pen" && Math.hypot(b.width, b.height) * zoom() < 3) return;
    if (tool === "Pen" && points.length === 2 && b.width + b.height === 0) at.x += 0.1;
    attempt(() =>
      add(createMark(tool, points, color, placements, folder, 14 / zoom(), undefined, fills[fill])),
    );
  }
  function cancel() {
    gesture.current = null;
    drawStroke(null);
    // A Pen stroke leaves no preview, so lifting the pointer renders nothing for it.
    setPreview((points) => (points.length ? [] : points));
  }
  async function ask() {
    if (!props.canAsk || !sending.length || label || busy || !session) return;
    const token = request.next();
    setBusy(true);
    try {
      const nearby = cards.filter(
        (c) =>
          isWorkCard(c) &&
          c.reference !== "room" &&
          placements.some((p) => p.id === c.id && p.source) &&
          sending.some(
            (m) =>
              intersects(selected ?? m.box, c.bounds) ||
              m.bind?.start?.id === c.id ||
              m.bind?.end?.id === c.id,
          ),
      );
      await engine.flushPendingLocalUpdates();
      if (!request.isCurrent(token)) return;
      const bytes = await selectionImage(sending, nearby);
      if (!request.isCurrent(token)) return;
      const attachment = await addChatFiles(bridge(), workspaceId, folder, [
        new File([bytes], "Selection.png", { type: "image/png" }),
      ]);
      if (!request.isCurrent(token)) return;
      const relativePath = attachment.paths[0];
      if (!relativePath) throw Error("The picture could not be attached.");
      const widgets = nearby.map(({ id, bounds, reference }, i) => ({
        number: i + 1,
        id,
        bounds,
        reference,
      }));
      const selection = sending.map((m) => ({
        id: m.id,
        version: m.version,
        type: m.type,
        bounds: m.box,
        ...(m.type === "arrow" ? { points: m.points } : {}),
        from: m.bind?.start?.id,
        to: m.bind?.end?.id,
      }));
      const details = folder + "/Selection-" + crypto.randomUUID().slice(0, 12) + ".json";
      await bridge().createWorkspaceFile({
        workspaceId,
        relativePath: details,
        exclusive: true,
        initialText: JSON.stringify({ drawing: path, widgets, selection }, null, 2),
      });
      if (!request.isCurrent(token)) return;
      ctx.refresh();
      if (appendDrawingDraft(ctx, [relativePath, details])) close();
    } catch (error) {
      if (request.isCurrent(token)) ctx.report("Couldn’t prepare the drawing for Room.", error);
    } finally {
      if (request.isCurrent(token)) setBusy(false);
    }
  }
  const box = preview.length ? bounds(preview[0]!, preview.at(-1)!) : undefined;
  const highlight = tool === "Select" && box ? box : selected;
  const near =
    tool === "Arrow" && preview.length ? snap(preview.at(-1)!, placements, 14 / zoom()) : undefined;
  const hatch = useId();
  const hit = active && writable;
  const message = engine.changedOutside
    ? "The Sketch changed outside dohc. Reopen it to see the saved file."
    : creating || (initial && unavailable && retryKey < 4)
      ? "Saving the first mark…"
      : engine.opening
        ? "Opening drawing…"
        : !writable
          ? (engine.saveError ??
            engine.openRefusal ??
            (engine.deletedWhileEditing
              ? "The Sketch was moved or deleted."
              : "The Sketch couldn’t open for editing."))
          : (engine.saveError ?? ("reason" in engine.saveState ? engine.saveState.reason : null));
  return (
    <>
      <svg
        className="cv-ink-surface"
        ref={surface}
        data-tool={active && writable ? tool : undefined}
        aria-label="Canvas drawing"
        onPointerDown={down}
        onPointerMove={track}
        onPointerUp={track}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
      >
        <g
          ref={group}
          className="cv-ink-world"
          fill="none"
          strokeWidth={2.7}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <InkMarks marks={marks} batch={batch} hatch={hatch} hit={hit} />
          {near &&
            placements
              .filter((p) => p.id === near.id)
              .map((p) => <rect key={p.id} {...p.bounds} rx={18} stroke="var(--cv-accent)" />)}
          {tool === "Pen"
            ? active && <path ref={stroke} stroke="currentColor" data-ink={color} color={color} />
            : box &&
              tool !== "Select" && (
                <path
                  stroke="currentColor"
                  data-ink={color}
                  color={color}
                  d={inkPathData(tool.toLowerCase(), box, preview)}
                />
              )}
          {chosen.map((m) => (
            <rect
              key={"chosen-" + m.id}
              {...m.box}
              rx={5}
              className="cv-ink-selection"
              stroke="var(--cv-accent)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {highlight && (
            <rect
              {...highlight}
              stroke="var(--cv-accent)"
              fill="var(--cv-accent)"
              fillOpacity={0.07}
              strokeWidth={1.4}
              strokeDasharray="5 4"
            />
          )}
          {active && label && (
            <foreignObject key={label.edit} x={label.x} y={label.y} width={310} height={48}>
              <input
                className="cv-ink-input"
                aria-label="Drawing text"
                defaultValue={label.mark?.originalText}
                autoFocus
                placeholder="Write a label"
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape") {
                    e.preventDefault();
                    finishLabel();
                  }
                  if (e.key === "Enter" && writable) {
                    const text = e.currentTarget.value.trim();
                    if (text)
                      attempt(() =>
                        label.mark && session
                          ? session.relabel(label.mark, text)
                          : add(
                              createMark(
                                "Text",
                                [label],
                                color,
                                placements,
                                folder,
                                0,
                                text,
                                undefined,
                                label.containerId,
                              ),
                            ),
                      );
                    finishLabel();
                  }
                }}
              />
            </foreignObject>
          )}
        </g>
      </svg>
      {(active || (!engine.opening && message) || proposals.length > 0) && (
        <div className="cv-ink-tools cv-glass" role="group" aria-label="Drawing tools">
          {message && <span role="status">{message}</span>}
          {message && !engine.opening && !creating && !(initial && unavailable && retryKey < 4) && (
            <button
              className="cv-btn"
              onClick={() =>
                engine.retryReplacement ? engine.retryReplacement() : retry((k) => k + 1)
              }
            >
              Try again
            </button>
          )}
          {active && writable && (
            <>
              {(Object.keys(tools) as InkTool[]).map((name) => {
                const Icon = tools[name];
                return (
                  <button
                    key={name}
                    className="cv-icon"
                    title={name}
                    aria-label={name}
                    aria-pressed={tool === name}
                    onClick={() => {
                      cancel();
                      setLabel(undefined);
                      setSelected(undefined);
                      setTool(name);
                      surface.current
                        ?.closest<HTMLElement>(".cv-stage")
                        ?.focus({ preventScroll: true });
                    }}
                  >
                    <Icon size={17} />
                  </button>
                );
              })}
              <span className="cv-ink-rule" />
              {colors.map(([name, value]) => (
                <button
                  key={name}
                  className="cv-icon cv-ink-color"
                  aria-label={name}
                  title={name}
                  aria-pressed={color === value}
                  onClick={() => setColor(value)}
                >
                  <i data-ink={value} style={{ "--mark": value } as React.CSSProperties} />
                </button>
              ))}
              {(tool === "Rectangle" || tool === "Ellipse") && (
                <button className="cv-btn" onClick={() => setFill((fill + 1) % fills.length)}>
                  {["No fill", "Mint fill", "Gold fill"][fill]}
                </button>
              )}
              <span className="cv-ink-rule" />
              <button
                className="cv-icon"
                title="Undo drawing"
                aria-label="Undo drawing"
                disabled={!session?.undo.length}
                onClick={() => undo()}
              >
                <Undo2 size={17} />
              </button>
              <button
                className="cv-icon"
                title="Redo drawing"
                aria-label="Redo drawing"
                disabled={!session?.redo.length}
                onClick={() => undo(true)}
              >
                <Redo2 size={17} />
              </button>
              {props.canAsk && (
                <button
                  className="cv-btn"
                  disabled={!sending.length || !!label || busy || !!message}
                  title="Add a picture of the selected marks, or your marks on the canvas, and widget outlines to a Room draft"
                  onClick={() => void ask()}
                >
                  <MessageCircle size={15} />
                  {busy ? "Preparing…" : "Ask in Room"}
                </button>
              )}
            </>
          )}
          {writable && session && proposals.length > 0 && (
            <>
              <span>Suggested marks · {proposals.length}</span>
              <button className="cv-btn" onClick={() => review(true)}>
                Keep
              </button>
              <button className="cv-btn" onClick={() => review(false)}>
                Dismiss
              </button>
            </>
          )}
          {active && (
            <button
              className="cv-icon"
              title="Done drawing"
              aria-label="Done drawing"
              onClick={close}
            >
              {writable ? <Check size={18} /> : <X size={17} />}
            </button>
          )}
        </div>
      )}
    </>
  );
}
